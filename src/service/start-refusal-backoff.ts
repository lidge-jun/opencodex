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
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { serviceRefusalStateFile, waitBeforeRefusedServiceExit } from "./start-refusal-pacing.mjs";

export { SERVICE_REFUSAL_BACKOFF, serviceRefusalDelayMs } from "./start-refusal-pacing.mjs";

/**
 * Start refusals that only a person or a changed condition clears: every ownership refusal (the start
 * fences in src/cli/start-owner-fence.ts and src/cli/client-start-fence.ts, read by the service health
 * report too, src/service/health.ts) and every client-state refusal (clientStartupRefusalMessage in
 * src/client/state.ts: an interrupted disconnect, an unsafe rotation, invalid or mismatched state).
 */
const PACED_REFUSAL = /^(?:Proxy ownership is unverified; (?:client )?startup refused|client startup refused: )/;

export function isPacedStartRefusal(error: unknown): error is Error {
  return error instanceof Error && PACED_REFUSAL.test(error.message);
}

export interface ServiceRefusalBackoffIo {
  path?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export function serviceRefusalStatePath(): string {
  return serviceRefusalStateFile(getConfigDir());
}

/** Wait before a refused service start exits. */
export async function waitBeforeServiceRefusalExit(io: ServiceRefusalBackoffIo = {}): Promise<number> {
  return waitBeforeRefusedServiceExit({ write: atomicWriteFile, ...io, path: io.path ?? serviceRefusalStatePath() });
}
