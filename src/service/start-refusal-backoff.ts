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
 * already installed by older versions get it too.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";

export const SERVICE_REFUSAL_BACKOFF = {
  /** The first refused attempt waits this long; each consecutive one waits twice the previous. */
  firstMs: 5_000,
  /** At most one refused attempt per this long, about 96 a day. */
  maxMs: 15 * 60_000,
  /** A refusal this long after the previous one starts the series again. */
  resetAfterMs: 60 * 60_000,
} as const;

/**
 * Every startup ownership refusal (src/cli/start-owner-fence.ts, src/cli/client-start-fence.ts) starts with
 * this text; the service health report reads the same line from the log (src/service/health.ts).
 */
const OWNERSHIP_REFUSAL = /^Proxy ownership is unverified; (?:client )?startup refused/;

export function isStartupOwnershipRefusal(error: unknown): error is Error {
  return error instanceof Error && OWNERSHIP_REFUSAL.test(error.message);
}

interface RefusalState { count: number; lastAt: number }

export interface ServiceRefusalBackoffIo {
  path?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export function serviceRefusalStatePath(): string {
  return join(getConfigDir(), "service-start-refusals.json");
}

function readState(path: string): RefusalState | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<RefusalState>;
    return Number.isSafeInteger(value.count) && (value.count ?? -1) >= 0 && Number.isFinite(value.lastAt)
      ? { count: value.count!, lastAt: value.lastAt! } : null;
  } catch {
    return null;
  }
}

/** How long the next refused attempt waits, given the previous consecutive refusals. */
export function serviceRefusalDelayMs(previous: RefusalState | null, now: number): { delayMs: number; next: RefusalState } {
  const consecutive = previous && now - previous.lastAt >= 0 && now - previous.lastAt < SERVICE_REFUSAL_BACKOFF.resetAfterMs
    ? previous.count : 0;
  const delayMs = Math.min(SERVICE_REFUSAL_BACKOFF.maxMs, SERVICE_REFUSAL_BACKOFF.firstMs * 2 ** Math.min(consecutive, 20));
  return { delayMs, next: { count: consecutive + 1, lastAt: now } };
}

/**
 * Wait before a refused service start exits. The count is kept beside the service log; an unreadable or
 * unwritable count waits as for a first refusal, so pacing never stops a start from being re-checked.
 */
export async function waitBeforeServiceRefusalExit(io: ServiceRefusalBackoffIo = {}): Promise<number> {
  const path = io.path ?? serviceRefusalStatePath();
  const now = (io.now ?? Date.now)();
  const { delayMs, next } = serviceRefusalDelayMs(readState(path), now);
  try { atomicWriteFile(path, `${JSON.stringify(next)}\n`); } catch { /* paced as a first refusal next time */ }
  (io.log ?? (line => console.error(line)))(
    `Service start refused; waiting ${Math.round(delayMs / 1000)}s before exiting so the service manager retries at that pace (attempt ${next.count}).`,
  );
  await (io.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms))))(delayMs);
  return delayMs;
}
