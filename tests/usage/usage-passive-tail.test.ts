import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isPassiveRead, runPassiveRead } from "../../src/lib/passive-read";
import {
  getFilteredUsageAggregate,
  resetUsageAggregateCacheForTests,
  type UsageAggregateResult,
} from "../../src/server/management/usage-aggregate-cache";
import * as ledgerScannerModule from "../../src/usage/ledger-scanner";
import { scanUsageLedgerCooperatively } from "../../src/usage/ledger-scanner";
import { usageFilterIndexPath } from "../../src/usage/filter-index";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { resetUsageReadCacheForTests } from "../../src/usage/log";
import {
  createUsageSummaryAccumulator,
  type UsageSummaryFilterInput,
} from "../../src/usage/summary";
import type { UsageTimeWindow } from "../../src/usage/time-range";
import { refreshUserCostOverlays } from "../../src/usage/user-cost-overlays";
import type { OcxConfig } from "../../src/types/config";
import { rewriteInPlace } from "../helpers/rewrite-in-place";

const NOW = Date.parse("2026-09-01T10:00:00.000Z");
const PROVIDERS = ["openai", "anthropic", "google", "kimi"] as const;
const MODELS = ["m-0", "m-1", "m-2"] as const;

let testDir = "";
let previousHome: string | undefined;

function ledgerPath(): string {
  return join(testDir, "usage.jsonl");
}

function syntheticRow(index: number, apiKeyId?: string): PersistedUsageEntry {
  return {
    requestId: `req-${index}`,
    timestamp: NOW - (index % 8) * 60_000,
    provider: PROVIDERS[index % PROVIDERS.length]!,
    model: MODELS[Math.floor(index / PROVIDERS.length) % MODELS.length]!,
    status: 200,
    durationMs: 1,
    usageStatus: "reported",
    usage: { inputTokens: 1, outputTokens: 1 },
    totalTokens: 2,
    ...(apiKeyId ? { apiKeyId, admissionKind: "configured" as const } : {}),
  };
}

function writeRows(rows: readonly PersistedUsageEntry[]): void {
  writeFileSync(ledgerPath(), rows.map(row => `${JSON.stringify(row)}\n`).join(""));
}

function appendRows(rows: readonly PersistedUsageEntry[]): number {
  const encoded = rows.map(row => `${JSON.stringify(row)}\n`).join("");
  appendFileSync(ledgerPath(), encoded);
  return Buffer.byteLength(encoded);
}

async function fullScan(
  filter: UsageSummaryFilterInput,
  window?: UsageTimeWindow,
) {
  const accumulator = createUsageSummaryAccumulator({
    filter,
    mode: "row-unique",
    ...(window ? { window } : {}),
  });
  await scanUsageLedgerCooperatively({ onEntry: entry => accumulator.add(entry) });
  return accumulator;
}

function summary(result: UsageAggregateResult) {
  return result.accumulator.summarize("all", NOW);
}

async function expectOracle(
  result: UsageAggregateResult,
  filter: UsageSummaryFilterInput,
  window?: UsageTimeWindow,
): Promise<void> {
  const oracle = await fullScan(filter, window);
  expect(summary(result)).toEqual(oracle.summarize("all", NOW));
  expect(result.accumulator.snapshotWindow).toEqual(oracle.snapshotWindow);
}

async function passiveWithProbe(run: () => Promise<UsageAggregateResult>): Promise<{
  result: UsageAggregateResult;
  scans: Array<{ start: number; bytes: number }>;
}> {
  const original = ledgerScannerModule.scanUsageLedgerCooperatively;
  const scans: Array<{ start: number; bytes: number }> = [];
  const scanSpy = spyOn(ledgerScannerModule, "scanUsageLedgerCooperatively").mockImplementation(async options => {
    const result = await original(options);
    if (isPassiveRead()) scans.push({ start: options.startAtBytes ?? 0, bytes: result.bytesRead });
    return result;
  });
  try {
    return { result: await runPassiveRead(run), scans };
  } finally {
    scanSpy.mockRestore();
  }
}

type FileSignature = { exists: boolean; size: number | null; mtimeMs: number | null };

function fileSignature(path: string): FileSignature {
  if (!existsSync(path)) return { exists: false, size: null, mtimeMs: null };
  const stat = statSync(path);
  return { exists: true, size: stat.size, mtimeMs: stat.mtimeMs };
}

function indexSignatures() {
  const path = usageFilterIndexPath(testDir);
  return {
    index: fileSignature(path),
    indexHash: existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null,
    wal: fileSignature(`${path}-wal`),
  };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-passive-tail-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
});

afterEach(() => {
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

describe("passive usage tail retention", () => {
  test("active warm then append then passive folds the suffix", async () => {
    const filter = { apiKeyId: "key-a" };
    writeRows([syntheticRow(0, "key-a")]);
    await getFilteredUsageAggregate(filter);
    const boundary = statSync(ledgerPath()).size;
    const suffix = `invalid json\n${"x".repeat(ledgerScannerModule.USAGE_LEDGER_MAX_LINE_BYTES + 1)}\n${JSON.stringify(syntheticRow(1, "key-a"))}\n`;
    appendFileSync(ledgerPath(), suffix);

    const { result, scans } = await passiveWithProbe(() => getFilteredUsageAggregate(filter));
    await expectOracle(result, filter);
    expect(summary(result).summary.requests).toBe(2);
    expect(result.usageInvalidRows).toBe(true);
    expect(result.usageIncomplete).toBe(true);
    expect(scans).toEqual([{ start: boundary, bytes: Buffer.byteLength(suffix) }]);
  });

  test("(a), (b): passive reads scan only each appended suffix and preserve the index", async () => {
    const initialRows = Array.from({ length: 12 }, (_, index) => syntheticRow(index));
    writeRows(initialRows);
    await getFilteredUsageAggregate({ apiKeyId: "key-a" });
    resetUsageAggregateCacheForTests();
    const beforeAppend = statSync(ledgerPath()).size;
    const beforeIndex = indexSignatures();
    const beforeFiles = readdirSync(testDir).sort();
    const shmPath = `${usageFilterIndexPath(testDir)}-shm`;
    const hadShm = existsSync(shmPath);

    const firstAppended = [syntheticRow(100, "key-a"), syntheticRow(101, "key-a")];
    const firstBytes = appendRows(firstAppended);
    const first = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: "key-a" }));
    expect(first.scans).toEqual([{ start: beforeAppend, bytes: firstBytes }]);
    await expectOracle(first.result, { apiKeyId: "key-a" });
    expect(indexSignatures()).toEqual(beforeIndex);
    // SQLite coordinates its WAL index through the shared-memory file, changing its mtime on reads.
    if (!hadShm) expect(existsSync(shmPath)).toBe(false);
    expect(readdirSync(testDir).sort()).toEqual(beforeFiles);

    const beforeSecondAppend = statSync(ledgerPath()).size;
    const secondAppended = [syntheticRow(102, "key-a")];
    const secondBytes = appendRows(secondAppended);
    const second = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: "key-a" }));
    expect(second.scans).toEqual([{ start: beforeSecondAppend, bytes: secondBytes }]);
    await expectOracle(second.result, { apiKeyId: "key-a" });
    expect(indexSignatures()).toEqual(beforeIndex);
    if (!hadShm) expect(existsSync(shmPath)).toBe(false);
    expect(readdirSync(testDir).sort()).toEqual(beforeFiles);
  });

  test("(b2): passive streaming state extends from its retained boundary without an index", async () => {
    writeRows(Array.from({ length: 8 }, (_, index) => syntheticRow(index, "key-a")));
    const first = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: "key-a" }));
    expect(first.scans).toHaveLength(1);
    await expectOracle(first.result, { apiKeyId: "key-a" });
    expect(indexSignatures().index.exists).toBe(false);

    const beforeAppend = statSync(ledgerPath()).size;
    const bytes = appendRows([syntheticRow(100, "key-a"), syntheticRow(101, "key-a")]);
    const second = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: "key-a" }));
    expect(second.scans).toEqual([{ start: beforeAppend, bytes }]);
    await expectOracle(second.result, { apiKeyId: "key-a" });
    expect(indexSignatures().index.exists).toBe(false);
  });

  test("A1: a same-size rewrite rebuilds a retained passive result", async () => {
    writeRows(Array.from({ length: 8 }, (_, index) => syntheticRow(index, "key-a")));
    await getFilteredUsageAggregate({ apiKeyId: "key-a" });
    resetUsageAggregateCacheForTests();
    const warm = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: "key-a" }));
    expect(warm.scans).toEqual([]);

    const original = readFileSync(ledgerPath(), "utf8");
    const rewritten = original.replace('"inputTokens":1', '"inputTokens":2');
    expect(rewritten).not.toBe(original);
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original));
    rewriteInPlace(ledgerPath(), rewritten);
    const changed = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: "key-a" }));
    expect(changed.scans).toHaveLength(1);
    expect(changed.scans[0]!.start).toBe(0);
    await expectOracle(changed.result, { apiKeyId: "key-a" });
  });

  test("R2-4: replacing the ledger with a new inode rebuilds from byte zero", async () => {
    const rows = Array.from({ length: 8 }, (_, index) => syntheticRow(index, "key-a"));
    writeRows(rows);
    await getFilteredUsageAggregate({ apiKeyId: "key-a" });
    resetUsageAggregateCacheForTests();
    const warm = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: "key-a" }));
    expect(warm.scans).toEqual([]);

    const old = readFileSync(ledgerPath(), "utf8");
    unlinkSync(ledgerPath());
    writeFileSync(ledgerPath(), `${old}${JSON.stringify(syntheticRow(100, "key-a"))}\n`);
    const replaced = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: "key-a" }));
    expect(replaced.scans).toHaveLength(1);
    expect(replaced.scans[0]!.start).toBe(0);
    await expectOracle(replaced.result, { apiKeyId: "key-a" });
  });

  test("A5: 22 passive filters remain retained for an unchanged ledger", async () => {
    const rows = Array.from({ length: 44 }, (_, index) => syntheticRow(index, `k-${index % 22}`));
    writeRows(rows);
    for (let index = 0; index < 22; index += 1) {
      const first = await passiveWithProbe(() => getFilteredUsageAggregate({ apiKeyId: `k-${index}` }));
      expect(first.scans.length).toBeGreaterThan(0);
      await expectOracle(first.result, { apiKeyId: `k-${index}` });
    }

    const scans: Array<{ start: number; bytes: number }> = [];
    const original = ledgerScannerModule.scanUsageLedgerCooperatively;
    const scanSpy = spyOn(ledgerScannerModule, "scanUsageLedgerCooperatively").mockImplementation(async options => {
      const result = await original(options);
      scans.push({ start: options.startAtBytes ?? 0, bytes: result.bytesRead });
      return result;
    });
    const results: UsageAggregateResult[] = [];
    try {
      for (let index = 0; index < 22; index += 1) {
        const result = await runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId: `k-${index}` }));
        results.push(result);
      }
    } finally {
      scanSpy.mockRestore();
    }
    for (let index = 0; index < results.length; index += 1) {
      await expectOracle(results[index]!, { apiKeyId: `k-${index}` });
    }
    expect(scans).toEqual([]);
  });
});
