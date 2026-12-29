/**
 * The wait of a refused service start (#9230), see start-refusal-backoff.ts for why it exists. Plain ESM without
 * Bun APIs: the Node launcher refuses a start itself while a state restore is unfinished, and a service can run it.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SERVICE_REFUSAL_BACKOFF = Object.freeze({
  /** The first refused attempt waits this long; each consecutive one waits twice the previous. */
  firstMs: 5_000,
  /** At most one refused attempt per this long, about 96 a day. */
  maxMs: 15 * 60_000,
  /** A refusal this long after the previous one starts the series again. */
  resetAfterMs: 60 * 60_000,
});

/** Where the count of consecutive refusals is kept, beside the service log. */
export const serviceRefusalStateFile = home => join(home, "service-start-refusals.json");

function readState(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return Number.isSafeInteger(value.count) && value.count >= 0 && Number.isFinite(value.lastAt)
      ? { count: value.count, lastAt: value.lastAt } : null;
  } catch {
    return null;
  }
}

function writeState(path, text) {
  const temporary = path + ".tmp-" + randomBytes(6).toString("hex");
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** How long the next refused attempt waits, given the previous consecutive refusals. */
export function serviceRefusalDelayMs(previous, now) {
  const consecutive = previous && now - previous.lastAt >= 0 && now - previous.lastAt < SERVICE_REFUSAL_BACKOFF.resetAfterMs
    ? previous.count : 0;
  const delayMs = Math.min(SERVICE_REFUSAL_BACKOFF.maxMs, SERVICE_REFUSAL_BACKOFF.firstMs * 2 ** Math.min(consecutive, 20));
  return { delayMs, next: { count: consecutive + 1, lastAt: now } };
}

/**
 * Wait before a refused service start exits. A count that cannot be written waits the longest step: without a
 * record the next start could not slow down, and the loop this exists to stop would return.
 */
export async function waitBeforeRefusedServiceExit({ path, write = writeState, now = Date.now, log = line => console.error(line),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const paced = serviceRefusalDelayMs(readState(path), now());
  let delayMs = paced.delayMs;
  try { write(path, JSON.stringify(paced.next) + "\n"); } catch { delayMs = SERVICE_REFUSAL_BACKOFF.maxMs; }
  log("Service start refused; waiting " + Math.round(delayMs / 1000) + "s before exiting so the service manager retries at that pace (attempt " + paced.next.count + ").");
  await sleep(delayMs);
  return delayMs;
}
