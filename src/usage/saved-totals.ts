/**
 * The folded usage totals, kept on disk so the first read after a restart folds only new rows.
 *
 * The usage ledger stays the only authority. The file is derived: anything unexpected about it reads as
 * absent, and the caller scans the ledger as it did before the file existed. It is replaced by a
 * private temporary file and a rename, so a crash leaves the previous one, and of two proxies on
 * one home the last writer wins with a file that is complete on its own.
 *
 * The reader here answers for the file itself (intact, written by this code). Whether it still
 * describes the ledger, the time zone and the prices is decided by `usage-aggregate-cache.ts`, with
 * the rules it applies to totals held in memory.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { lstat, opendir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { atomicTempScope, atomicWriteFileAsync } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { holderPidMayBeAlive } from "../lib/process-holder.mjs";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { packageVersion } from "../lib/package-version";
import type { UsageLogRevision } from "./log";
import { restoreUsageSummaryAccumulator, USAGE_SUMMARY_SHAPE_VERSION, type UsageSummaryAccumulator } from "./summary";

export const SAVED_USAGE_TOTALS_FILENAME = "usage-totals-cache.json";
const FORMAT_VERSION = 1;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SAVE_SLICE_MS = 8;

/** Counts in configured order. The digest binds them to the exact list without saving the IDs. */
export interface SavedKeyUsage {
  config: string;
  countedAt: number;
  oldestRecent: number | null;
  attributionSince?: string;
  counts: Array<{ ambiguous: true } | { requests7d: number; totalRequests: number; lastUsedAt?: string }>;
}

export interface SavedUsageTotals {
  keyUsage?: SavedKeyUsage;
  accumulator: UsageSummaryAccumulator;
  usageIncomplete: boolean;
  usageInvalidRows: boolean;
  revision: UsageLogRevision | null;
  processedThroughBytes: number;
  processedThroughDigest: string;
  timeZone: string;
  priceConfig: string;
}

let code: string | undefined;
/**
 * What folds a row besides the row itself. A source checkout changes without a new version, so the
 * files beside this one count too; a compiled build has none and is identified by its version.
 */
function codeIdentity(): string {
  if (code !== undefined) return code;
  const hash = createHash("sha256").update(JSON.stringify([FORMAT_VERSION, USAGE_SUMMARY_SHAPE_VERSION, packageVersion(), Bun.version]));
  try {
    for (const name of readdirSync(import.meta.dir).sort()) hash.update(name).update(readFileSync(join(import.meta.dir, name)));
  } catch { /* compiled build */ }
  return code = hash.digest("hex");
}

const checksum = (body: string): string => createHash("sha256").update(body).digest("hex");

/** Write the totals. The accumulator must be a published one: those are never added to again. */
export async function saveUsageTotals({ accumulator, ...facts }: SavedUsageTotals): Promise<void> {
  const dir = getConfigDir();
  const lines = [JSON.stringify({ code: codeIdentity(), ...facts })];
  let sliceStart = performance.now();
  for (const line of accumulator.saveLines()) {
    lines.push(line);
    if (performance.now() - sliceStart < MAX_SAVE_SLICE_MS) continue;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    sliceStart = performance.now();
  }
  const body = lines.join("\n");
  if (body.length > MAX_FILE_BYTES) return;
  const content = `${checksum(body)}\n${body}`;
  if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) return;
  const path = join(dir, SAVED_USAGE_TOTALS_FILENAME);
  recordOwnedConfigPath(dir, path);
  await atomicWriteFileAsync(path, content, undefined, { scopedTemp: true });
}

const TEMP_NAME = /^usage-totals-cache\.json\.ocx\.([1-9]\d{0,9})\.([1-9]\d*)\.([a-f0-9]{32})\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/;

/** No age proves a writer has stopped. Only reclaim its private sibling on a confirmed local exit. */
export async function reclaimUsageTemps(dir: string): Promise<void> {
  const scope = atomicTempScope();
  if (!scope) return;
  assertNotRealHomeUnderTest(dir);
  let remaining = 4096;
  for await (const entry of await opendir(dir)) {
    if (--remaining < 0) break;
    const match = TEMP_NAME.exec(entry.name);
    if (!match || match[3] !== scope || !Number.isSafeInteger(Number(match[2]))) continue;
    const pid = Number(match[1]);
    if (pid > 0x7fffffff || pid === process.pid || holderPidMayBeAlive(pid)) continue;
    const path = join(dir, entry.name);
    try {
      const file = await lstat(path);
      if (file.isFile() && file.nlink === 1) await unlink(path);
    } catch { /* another reader may have removed it */ }
  }
}

export function readSavedUsageTotals(): SavedUsageTotals | null {
  try {
    const path = join(getConfigDir(), SAVED_USAGE_TOTALS_FILENAME);
    if (statSync(path).size > MAX_FILE_BYTES) return null;
    const text = readFileSync(path, "utf8");
    const split = text.indexOf("\n");
    const body = text.slice(split + 1);
    if (text.slice(0, split) !== checksum(body)) return null;
    const [head, ...lines] = body.split("\n");
    const { code: writtenBy, ...facts } = JSON.parse(head!);
    return writtenBy === codeIdentity() ? { ...facts, accumulator: restoreUsageSummaryAccumulator(lines) } : null;
  } catch {
    return null;
  }
}
