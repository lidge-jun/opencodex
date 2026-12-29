/**
 * A stamp that changes with every write of a file, also with one that restores the old content.
 *
 * Two writes within one step of the filesystem's clock can leave the same times. That step is two seconds on some
 * filesystems. A stamp is therefore only good once that clock has passed the times in it, because every later
 * write then gets another time.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { CredentialLeaseBusyError } from "./credential-protocol/lease";

/** More than the two seconds of the coarsest filesystems. */
const COARSEST_STEP_MS = 2_500;
const SETTLE_WAIT_MS = 8_000;
const RETRY_MS = 10;
/** A time that lies further ahead is not reached while the stamp is in use. */
const FAR_AHEAD_NS = 120_000_000_000n;

/** Tests only: a filesystem with coarser times. */
type Round = (ns: bigint) => bigint;
const exact: Round = ns => ns;

/** The path itself and what it leads to, because either can be replaced. */
function statsOf(path: string): BigIntStats[] | undefined {
  try { return [lstatSync(path, { bigint: true }), statSync(path, { bigint: true })]; } catch { return undefined; }
}
const stampOf = (stats: BigIntStats[], round: Round): string =>
  stats.map(stat => [stat.dev, stat.ino, stat.size, round(stat.mtimeNs), round(stat.ctimeNs)].join(":")).join("/");

/** Undefined for a file that does not exist. */
export function fileStamp(path: string, round: Round = exact): string | undefined {
  const stats = statsOf(path);
  return stats && stampOf(stats, round);
}

/** What a file that is written now gets as its time. Undefined if this directory cannot show it. */
function clockOf(directory: string, device: bigint): bigint | undefined {
  const probe = join(directory, ".opencodex-clock-" + randomUUID());
  try {
    writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
    try {
      const stat = statSync(probe, { bigint: true });
      // A single mounted file has another clock than the directory around it.
      return stat.dev === device ? stat.mtimeNs : undefined;
    } finally { unlinkSync(probe); }
  } catch { return undefined; }
}

/** False if the clock of the filesystem has not passed the times yet, undefined if that clock cannot be read. */
function clockPassed(path: string, stats: BigIntStats[], round: Round): boolean | undefined {
  let directories: string[];
  try { directories = [dirname(path), dirname(realpathSync(path))]; } catch { return false; }
  let known = true;
  for (const [index, stat] of stats.entries()) {
    const clock = clockOf(directories[index]!, stat.dev);
    if (clock === undefined) { known = false; continue; }
    const now = round(clock);
    if ([stat.mtimeNs, stat.ctimeNs].some(time => round(time) >= now && round(time) <= now + FAR_AHEAD_NS)) return false;
  }
  return known ? true : undefined;
}

/**
 * Wait until no later write can leave the stamp unchanged, and return it. Without a readable clock the same stamp
 * has to stand for longer than the coarsest step, which no clock has to confirm. Throws a retryable error if the
 * file does not come to rest.
 */
export async function settledFileStamp(path: string, options: { signal?: AbortSignal; round?: Round } = {}): Promise<string | undefined> {
  const round = options.round ?? exact;
  const until = performance.now() + SETTLE_WAIT_MS;
  for (let seen: { stamp: string; since: number } | undefined; ;) {
    options.signal?.throwIfAborted();
    // First, because a write after this line changes the stamp once the clock below has passed it.
    const stats = statsOf(path), now = performance.now();
    if (!stats) return undefined;
    const stamp = stampOf(stats, round);
    if (seen?.stamp !== stamp) seen = { stamp, since: now };
    const passed = clockPassed(path, stats, round);
    if (passed || (passed === undefined && now - seen.since >= COARSEST_STEP_MS)) return stamp;
    if (now >= until) throw new CredentialLeaseBusyError("the Codex login file is still being written, try again");
    await new Promise(resolve => setTimeout(resolve, passed === undefined ? 100 : RETRY_MS));
  }
}
