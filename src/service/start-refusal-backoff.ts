/**
 * Service restart pacing for a refused start (#9230).
 *
 * A service start refused because proxy ownership cannot be verified exits, and every service manager
 * starts it again a few seconds later: systemd (Restart=on-failure, RestartSec=5), launchd (KeepAlive on a
 * failed exit) and the Windows task wrapper (respawns any child exit). A refusal that does not clear by
 * itself then repeats every few seconds forever and fills the service log. The refused process instead
 * waits before it exits, doubling the wait for each consecutive refusal up to a cap, so the loop slows to
 * a few attempts an hour while each attempt still re-checks ownership and starts once it can.
 *
 * The pacing lives in the process rather than in the service definitions, so units, plists and tasks
 * already installed by older versions get it too. The wait itself is in start-refusal-pacing.mjs, which the Node
 * launcher shares.
 */
import { readConfigDiagnostics } from "../config";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { readRuntimePort } from "../config/process-state";
import { interfaceAddresses } from "../server/interface-addresses";
import { isMissingInterfaceAddress } from "../server/proxy-liveness";
import { SERVICE_REFUSAL_BACKOFF, serviceRefusalStateFile, waitBeforeRefusedServiceExit } from "./start-refusal-pacing.mjs";

export { SERVICE_REFUSAL_BACKOFF, serviceRefusalDelayMs } from "./start-refusal-pacing.mjs";

const PACED_REFUSAL = /^(?:Proxy ownership is unverified; (?:client )?startup refused|client startup refused: )/;

export function isPacedStartRefusal(error: unknown): error is Error {
  return error instanceof Error && PACED_REFUSAL.test(error.message);
}

/** The end of startupOwnershipRefusal("address-unavailable"). */
const ADDRESS_REFUSAL = /\(Check: address-unavailable\)$/;

interface ServiceRefusalBackoffIo {
  /** The refusal's message; a missing address ends the wait early once it is there. */
  refusal?: string;
  /** Test seam for {@link readStartAddresses}. */
  startAddressesFn?: typeof readStartAddresses;
  interfaceAddressesFn?: () => string[];
  path?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

function serviceRefusalStatePath(): string {
  return serviceRefusalStateFile(getConfigDir());
}

/** The configured and the recorded address, the two a start checks; null when they cannot be read. */
function readStartAddresses(): (string | undefined)[] | null {
  const { config, source } = readConfigDiagnostics({ passive: true });
  return source === "fallback" ? null : [config.hostname, readRuntimePort()?.hostname];
}

/**
 * A missing address comes back by itself once the VPN or the network is up. Sleep `delayMs`, but look
 * at every first step whether the proxy's address is there and end once it is.
 */
async function sleepUntilAddressIsThere(delayMs: number, io: ServiceRefusalBackoffIo): Promise<void> {
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let addresses: (string | undefined)[] | null = null;
  try { addresses = (io.startAddressesFn ?? readStartAddresses)(); } catch { /* keep the whole wait */ }
  if (!addresses) return sleep(delayMs);
  for (let leftMs = delayMs; leftMs > 0; leftMs -= SERVICE_REFUSAL_BACKOFF.firstMs) {
    await sleep(Math.min(SERVICE_REFUSAL_BACKOFF.firstMs, leftMs));
    // Both addresses have to be there: the next start is refused for either, and ending early for one would loop.
    const present = (io.interfaceAddressesFn ?? interfaceAddresses)();
    if (present.length > 0 && !addresses.some(address => isMissingInterfaceAddress(address, present))) {
      (io.log ?? console.error)("The proxy's address is on this computer now; exiting so the service manager starts again.");
      return;
    }
  }
}

export async function waitBeforeServiceRefusalExit(io: ServiceRefusalBackoffIo = {}): Promise<number> {
  return waitBeforeRefusedServiceExit({
    write: atomicWriteFile, ...io, path: io.path ?? serviceRefusalStatePath(),
    ...(ADDRESS_REFUSAL.test(io.refusal ?? "") ? { sleep: (ms: number) => sleepUntilAddressIsThere(ms, io) } : {}),
  });
}
