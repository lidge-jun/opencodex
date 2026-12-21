import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPassiveRead } from "../../src/lib/passive-read";
import { clearApiKeyUsageCacheForTests, readApiKeyUsageRollup, rollupApiKeyUsage } from "../../src/server/management/api-key-usage";
import { usageFilterIndexPath } from "../../src/usage/filter-index";
import * as scanner from "../../src/usage/ledger-scanner";
import { usageLogPath, type PersistedUsageEntry } from "../../src/usage/log";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
let home: string;
let now: number;
const row = (over: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry => ({ requestId: "r", timestamp: now, provider: "p", model: "m", status: 200, durationMs: 1, usageStatus: "exact", admissionKind: "configured", apiKeyId: "k", ...over }) as PersistedUsageEntry;
const write = (rows: PersistedUsageEntry[]) => writeFileSync(usageLogPath(), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ocx-key-projection-")); process.env.OPENCODEX_HOME = home; now = Date.parse("2026-07-31T00:00:00Z"); spyOn(Date, "now").mockImplementation(() => now); clearApiKeyUsageCacheForTests(); });
afterEach(() => { Date.now.mockRestore(); if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome; clearApiKeyUsageCacheForTests(); removeTreeWithRetry(home); });

test("append refresh reads only the new ledger bytes", async () => {
  const rows = [row()]; write(rows);
  const original = scanner.scanUsageLedgerCooperatively;
  const scans: { start: number; bytes: number }[] = [];
  const spy = spyOn(scanner, "scanUsageLedgerCooperatively").mockImplementation(async options => { const result = await original(options); scans.push({ start: options.startAtBytes ?? 0, bytes: result.bytesRead }); return result; });
  try {
    await readApiKeyUsageRollup(["k"]);
    scans.length = 0;
    rows.push(row({ requestId: "second" })); appendFileSync(usageLogPath(), JSON.stringify(rows[1]) + "\n"); now += 61_000;
    expect(await readApiKeyUsageRollup(["k"])).toEqual(rollupApiKeyUsage(rows, ["k"], now));
    expect(scans.some(scan => scan.start === 0 && scan.bytes > 0)).toBe(false);
  } finally { spy.mockRestore(); }
});

test("projection matches oracle for unusual timestamps and attribution", async () => {
  const rows = [row({ timestamp: now + 86400000 }), row({ timestamp: 1e20 }), row({ admissionKind: undefined }), row({ apiKeyId: "other" }), row({ admissionKind: "environment", apiKeyId: undefined, timestamp: now - 1000 })];
  const ids = ["k", "duplicate", "duplicate", "missing"]; write(rows);
  expect(await readApiKeyUsageRollup(ids)).toEqual(rollupApiKeyUsage(rows, ids, now));
});

test("foreign projection falls back and cache expires after a long scan", async () => {
  const rows = [row()]; write(rows); writeFileSync(usageFilterIndexPath(home), "foreign");
  const original = scanner.scanUsageLedgerCooperatively; let scans = 0;
  const spy = spyOn(scanner, "scanUsageLedgerCooperatively").mockImplementation(async options => { scans++; const result = await original(options); now += 90_000; return result; });
  try {
    const expected = rollupApiKeyUsage(rows, ["k"], now);
    expect(await readApiKeyUsageRollup(["k"])).toEqual(expected);
    expect(await readApiKeyUsageRollup(["k"])).toEqual(expected);
    expect(scans).toBe(1);
  } finally { spy.mockRestore(); }
});

test("passive read scans without creating the projection", async () => {
  const rows = [row()]; write(rows);
  const original = scanner.scanUsageLedgerCooperatively; let scans = 0;
  const spy = spyOn(scanner, "scanUsageLedgerCooperatively").mockImplementation(async options => { scans++; return original(options); });
  try { expect(await runPassiveRead(() => readApiKeyUsageRollup(["k"]))).toEqual(rollupApiKeyUsage(rows, ["k"], now)); expect(scans).toBe(1); expect(existsSync(usageFilterIndexPath(home))).toBe(false); } finally { spy.mockRestore(); }
});
