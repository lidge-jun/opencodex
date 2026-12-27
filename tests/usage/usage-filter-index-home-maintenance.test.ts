/**
 * L1 (2026-12-22): a stale-schema, missing or far-behind filter index must not turn keyed passive
 * usage reads into one full-ledger scan each. A Remote Link Home relays every Child's usage read
 * through `runPassiveRead`, which cannot rebuild the index (#6959), so after an upgrade that
 * bumped the schema each distinct child key streamed the whole ledger until something active
 * rebuilt it. These cases pin the three defenses: the Home's own maintenance rebuilds the index,
 * passive reads wait for Home work already in flight, and the streaming fallbacks that remain share
 * one ledger pass.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isPassiveRead, runPassiveRead } from "../../src/lib/passive-read";
import { acquireServerBackgroundLifecycle } from "../../src/server/background-lifecycle";
import {
  getFilteredUsageAggregate,
  resetUsageAggregateCacheForTests,
  type UsageAggregateResult,
} from "../../src/server/management/usage-aggregate-cache";
import * as ledgerScannerModule from "../../src/usage/ledger-scanner";
import { scanUsageLedgerCooperatively } from "../../src/usage/ledger-scanner";
import { USAGE_FILTER_INDEX_SCHEMA_VERSION, usageFilterIndexPath } from "../../src/usage/filter-index";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { currentUsageLogRevision, resetUsageReadCacheForTests, setPersistedLedgerIdentityPlatformForTests } from "../../src/usage/log";
import { createUsageSummaryAccumulator, type UsageSummaryFilterInput } from "../../src/usage/summary";
import { linkStorePath } from "../../src/link/paths";
import { writeLinkStore } from "../../src/link/store";
import { homeServesKeyedPassiveUsage, startUsageIndexMaintenance } from "../../src/server/usage-index-maintenance";
import { inspectUsageFilterIndexHealth, refreshUsageFilterIndexForHome, setUsageFilterIndexTestHooksForTests } from "../../src/usage/filter-index";
import { awaitHomeUsageFilterIndexWork, homeUsageFilterIndexWorkPending } from "../../src/usage/filter-index-home-work";
import { scanUsageLedgerShared } from "../../src/usage/shared-ledger-scan";
import { refreshUserCostOverlays } from "../../src/usage/user-cost-overlays";
import type { OcxConfig } from "../../src/types/config";

const NOW = Date.parse("2026-09-01T10:00:00.000Z");
const KEYS = ["k-0", "k-1", "k-2", "k-3"] as const;

let testDir = "";
let previousHome: string | undefined;

function syntheticRow(index: number): PersistedUsageEntry {
  return {
    requestId: `req-${index}`,
    timestamp: NOW - (index % 8) * 60_000,
    provider: index % 2 === 0 ? "openai" : "anthropic",
    model: `m-${index % 3}`,
    status: 200,
    durationMs: 1,
    usageStatus: "reported",
    usage: { inputTokens: 1, outputTokens: 1 },
    totalTokens: 2,
    apiKeyId: KEYS[index % KEYS.length]!,
    admissionKind: "configured",
  };
}

function writeLedger(count: number): void {
  const rows = Array.from({ length: count }, (_, index) => syntheticRow(index));
  writeFileSync(join(testDir, "usage.jsonl"), rows.map(row => `${JSON.stringify(row)}\n`).join(""));
}

function indexPath(): string {
  return usageFilterIndexPath(testDir);
}

function indexSchemaVersion(): number | null {
  if (!existsSync(indexPath())) return null;
  const db = new Database(indexPath(), { readonly: true });
  try {
    const row = db.query("SELECT value FROM usage_filter_index_meta WHERE key = 'schema_version'").get() as
      { value: string } | undefined;
    return row ? Number(row.value) : null;
  } finally {
    db.close();
  }
}

function indexedOffset(): number {
  const db = new Database(indexPath(), { readonly: true });
  try {
    const row = db.query("SELECT value FROM usage_filter_index_meta WHERE key = 'indexed_offset'").get() as
      { value: string } | undefined;
    return Number(row?.value ?? -1);
  } finally {
    db.close();
  }
}

/** Build a current index with an active read, then mark it as written by the previous schema. */
async function buildStaleSchemaIndex(): Promise<void> {
  await getFilteredUsageAggregate({ apiKeyId: "warm" });
  const db = new Database(indexPath());
  try {
    db.query("UPDATE usage_filter_index_meta SET value = ? WHERE key = 'schema_version'")
      .run(String(USAGE_FILTER_INDEX_SCHEMA_VERSION - 1));
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  // A restart: no retained aggregates, no in-process index state.
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  expect(indexSchemaVersion()).toBe(USAGE_FILTER_INDEX_SCHEMA_VERSION - 1);
}

function indexFingerprint() {
  const path = indexPath();
  const file = (name: string) => existsSync(name)
    ? { size: statSync(name).size, mtimeMs: statSync(name).mtimeMs }
    : null;
  return {
    index: file(path),
    hash: existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null,
    wal: file(`${path}-wal`),
  };
}

type ScanRecord = { passive: boolean; start: number };

async function withScanProbe<T>(run: () => Promise<T>): Promise<{ value: T; scans: ScanRecord[] }> {
  const original = ledgerScannerModule.scanUsageLedgerCooperatively;
  const scans: ScanRecord[] = [];
  const spy = spyOn(ledgerScannerModule, "scanUsageLedgerCooperatively").mockImplementation(async options => {
    scans.push({ passive: isPassiveRead(), start: options.startAtBytes ?? 0 });
    return original(options);
  });
  try {
    return { value: await run(), scans };
  } finally {
    spy.mockRestore();
  }
}

async function expectOracle(result: UsageAggregateResult, filter: UsageSummaryFilterInput): Promise<void> {
  const oracle = createUsageSummaryAccumulator({ filter, mode: "row-unique" });
  await scanUsageLedgerCooperatively({ onEntry: entry => oracle.add(entry) });
  expect(result.accumulator.summarize("all", NOW)).toEqual(oracle.summarize("all", NOW));
}

function passiveKeyedReads(): Promise<UsageAggregateResult[]> {
  return Promise.all(KEYS.map(key => runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId: key }))));
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-index-home-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
});

afterEach(() => {
  setPersistedLedgerIdentityPlatformForTests(undefined);
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

describe("stale filter index under keyed passive reads", () => {
  test("(a) concurrent keyed passive reads over a stale-schema index share one ledger pass and write nothing", async () => {
    writeLedger(48);
    await buildStaleSchemaIndex();
    const before = indexFingerprint();

    const { value: results, scans } = await withScanProbe(passiveKeyedReads);

    expect(scans.filter(scan => scan.start === 0)).toHaveLength(1);
    for (const [index, key] of KEYS.entries()) await expectOracle(results[index]!, { apiKeyId: key });
    // Passive: the stale projection is neither rebuilt nor touched.
    expect(indexFingerprint()).toEqual(before);
    expect(indexSchemaVersion()).toBe(USAGE_FILTER_INDEX_SCHEMA_VERSION - 1);
  });

  test("(a2) keyed passive reads wait for a rebuild the Home already started instead of streaming", async () => {
    writeLedger(48);
    await buildStaleSchemaIndex();

    const { value, scans } = await withScanProbe(async () => {
      // The Home's own dashboard read (the live reproduction used provider=__probe__) starts the rebuild.
      const active = getFilteredUsageAggregate({ provider: "__probe__" });
      const passive = passiveKeyedReads();
      return { active: await active, passive: await passive };
    });

    expect(scans.filter(scan => scan.passive)).toEqual([]);
    expect(scans.filter(scan => !scan.passive && scan.start === 0)).toHaveLength(1);
    expect(value.active.update).toBe("rebuild");
    for (const [index, key] of KEYS.entries()) {
      expect(value.passive[index]!.filterIndex).toBeDefined();
      await expectOracle(value.passive[index]!, { apiKeyId: key });
    }
    expect(indexSchemaVersion()).toBe(USAGE_FILTER_INDEX_SCHEMA_VERSION);
  });

  test("(b) server start rebuilds a stale-schema index once and later passive reads use it", async () => {
    writeLedger(48);
    await buildStaleSchemaIndex();

    const { value: results, scans } = await withScanProbe(async () => {
      const lease = acquireServerBackgroundLifecycle(() => {}, { providers: {} } as unknown as OcxConfig);
      try {
        return await passiveKeyedReads();
      } finally {
        await lease.release();
      }
    });

    expect(scans.filter(scan => scan.passive)).toEqual([]);
    expect(scans.filter(scan => !scan.passive && scan.start === 0)).toHaveLength(1);
    expect(indexSchemaVersion()).toBe(USAGE_FILTER_INDEX_SCHEMA_VERSION);
    for (const [index, key] of KEYS.entries()) {
      expect(results[index]!.filterIndex).toBeDefined();
      await expectOracle(results[index]!, { apiKeyId: key });
    }
  });
});

describe("Home filter index maintenance", () => {
  const notAHome = () => false;

  test("(c) a missing index is created only on a Home that serves keyed passive usage", async () => {
    writeLedger(24);
    const standalone = startUsageIndexMaintenance({ servesKeyedPassiveUsage: notAHome });
    try {
      expect(await standalone.firstRun).toBe("skipped");
    } finally {
      standalone.stop();
    }
    expect(existsSync(indexPath())).toBe(false);

    // Below the passive suffix bound a missing index is not worth a build, even on a Home.
    const smallLedger = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => true });
    try {
      expect(await smallLedger.firstRun).toBe("skipped");
    } finally {
      smallLedger.stop();
    }
    expect(existsSync(indexPath())).toBe(false);

    const home = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => true, maxLagBytes: 0 });
    try {
      expect(await home.firstRun).toBe("refreshed");
    } finally {
      home.stop();
    }
    expect(indexSchemaVersion()).toBe(USAGE_FILTER_INDEX_SCHEMA_VERSION);
    const { value, scans } = await withScanProbe(() =>
      runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId: "k-1" })));
    expect(scans).toEqual([]);
    expect(value.filterIndex).toBeDefined();
    await expectOracle(value, { apiKeyId: "k-1" });
  });

  test("a hub, or a Home with any Remote Link, serves keyed passive usage", async () => {
    const standalone = { providers: {} } as unknown as OcxConfig;
    expect(await homeServesKeyedPassiveUsage(standalone, testDir)).toBe(false);
    expect(await homeServesKeyedPassiveUsage({ ...standalone, runtimeRole: "hub" } as OcxConfig, testDir)).toBe(true);
    writeLinkStore(linkStorePath(testDir), {
      version: 1, listenerPort: null,
      links: [{ id: "lnk_0123456789abcdef", alias: "child", direction: "client-initiated",
        hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2222, apiKeyId: "k-0",
        createdAt: "2026-09-26T00:00:00.000Z" }],
    });
    expect(await homeServesKeyedPassiveUsage(standalone, testDir)).toBe(true);
  });

  test("(d) a lagging index is appended only beyond the passive suffix bound", async () => {
    writeLedger(24);
    await getFilteredUsageAggregate({ apiKeyId: "warm" });
    resetUsageAggregateCacheForTests();
    const appended = Array.from({ length: 8 }, (_, index) => syntheticRow(100 + index));
    appendFileSync(join(testDir, "usage.jsonl"), appended.map(row => `${JSON.stringify(row)}\n`).join(""));
    const lagBytes = statSync(join(testDir, "usage.jsonl")).size - indexedOffset();
    expect(lagBytes).toBeGreaterThan(0);

    const within = startUsageIndexMaintenance({ servesKeyedPassiveUsage: notAHome, maxLagBytes: lagBytes });
    try {
      expect(await within.firstRun).toBe("skipped");
    } finally {
      within.stop();
    }
    expect(statSync(join(testDir, "usage.jsonl")).size - indexedOffset()).toBe(lagBytes);

    const beyond = startUsageIndexMaintenance({ servesKeyedPassiveUsage: notAHome, maxLagBytes: lagBytes - 1 });
    try {
      expect(await beyond.firstRun).toBe("refreshed");
    } finally {
      beyond.stop();
    }
    expect(indexedOffset()).toBe(statSync(join(testDir, "usage.jsonl")).size);
  });

  test("a foreign file at the index path is left untouched", async () => {
    writeLedger(8);
    const foreign = new Database(indexPath());
    foreign.exec("CREATE TABLE notes (body TEXT)");
    foreign.close();
    const before = indexFingerprint();
    const maintenance = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => true });
    try {
      expect(await maintenance.firstRun).toBe("skipped");
    } finally {
      maintenance.stop();
    }
    expect(indexFingerprint()).toEqual(before);
  });

  test("stopping before the first inspection releases waiting passive reads", async () => {
    writeLedger(8);
    const maintenance = startUsageIndexMaintenance({ servesKeyedPassiveUsage: notAHome, startupDelayMs: 60_000 });
    const read = runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId: "k-0" }));
    maintenance.stop();
    expect(await maintenance.firstRun).toBe("stopped");
    await expectOracle(await read, { apiKeyId: "k-0" });
    expect(existsSync(indexPath())).toBe(false);
  });

  test("a maintenance refresh refuses to run inside a passive read", async () => {
    writeLedger(8);
    await expect(runPassiveRead(() => refreshUsageFilterIndexForHome())).rejects.toThrow("passive read");
    expect(existsSync(indexPath())).toBe(false);
  });
});

describe("shared streaming pass", () => {
  test("a caller arriving after a pass started joins the next pass and both stay exact", async () => {
    writeLedger(24);
    const { value, scans } = await withScanProbe(async () => {
      const first = createUsageSummaryAccumulator({ filter: { apiKeyId: "k-0" }, mode: "row-unique" });
      const second = createUsageSummaryAccumulator({ filter: { apiKeyId: "k-1" }, mode: "row-unique" });
      const third = createUsageSummaryAccumulator({ filter: { apiKeyId: "k-2" }, mode: "row-unique" });
      let seenByFirst = 0;
      let lateJoin: Promise<unknown> | null = null;
      const early = scanUsageLedgerShared(entry => {
        first.add(entry);
        seenByFirst += 1;
        // Join mid-pass: this caller must not inherit a partial pass.
        if (seenByFirst === 1) lateJoin = scanUsageLedgerShared(row => third.add(row));
      });
      const sameTurn = scanUsageLedgerShared(entry => second.add(entry));
      await Promise.all([early, sameTurn]);
      await lateJoin;
      return { first, second, third };
    });
    expect(scans.map(scan => scan.start)).toEqual([0, 0]);
    for (const [key, accumulator] of [["k-0", value.first], ["k-1", value.second], ["k-2", value.third]] as const) {
      const oracle = createUsageSummaryAccumulator({ filter: { apiKeyId: key }, mode: "row-unique" });
      await scanUsageLedgerCooperatively({ onEntry: entry => oracle.add(entry) });
      expect(accumulator.summarize("all", NOW)).toEqual(oracle.summarize("all", NOW));
    }
  });

  test("one joiner's failure rejects only that joiner", async () => {
    writeLedger(8);
    const healthy = createUsageSummaryAccumulator({ filter: { apiKeyId: "k-0" }, mode: "row-unique" });
    const failing = scanUsageLedgerShared(() => { throw new Error("joiner failed"); });
    const ok = scanUsageLedgerShared(entry => healthy.add(entry));
    await expect(failing).rejects.toThrow("joiner failed");
    expect((await ok).parsedRows).toBe(8);
  });
});

describe("Home filter index maintenance lifecycle (review round 1)", () => {
  test("the startup gate covers the home that is current when the first inspection runs", async () => {
    const startupHome = testDir;
    const laterHome = mkdtempSync(join(tmpdir(), "ocx-usage-index-home-later-"));
    try {
      const maintenance = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => false });
      // The home moves before the first tick; that tick inspects and rebuilds the later home.
      testDir = laterHome;
      process.env.OPENCODEX_HOME = laterHome;
      writeLedger(48);
      await buildStaleSchemaIndex();
      try {
        const { value: results, scans } = await withScanProbe(passiveKeyedReads);
        expect(scans.filter(scan => scan.passive)).toEqual([]);
        expect(await maintenance.firstRun).toBe("refreshed");
        for (const [index, key] of KEYS.entries()) {
          expect(results[index]!.filterIndex).toBeDefined();
          await expectOracle(results[index]!, { apiKeyId: key });
        }
      } finally {
        maintenance.stop();
      }
    } finally {
      testDir = startupHome;
      process.env.OPENCODEX_HOME = startupHome;
      rmSync(laterHome, { recursive: true, force: true });
    }
  });

  test("stop aborts a rebuild the loop started before it publishes", async () => {
    writeLedger(48);
    await buildStaleSchemaIndex();
    let reachedStaging!: () => void;
    const staging = new Promise<void>(resolve => { reachedStaging = resolve; });
    let resumeStaging!: () => void;
    const resume = new Promise<void>(resolve => { resumeStaging = resolve; });
    setUsageFilterIndexTestHooksForTests({
      afterStagingRegistered: async () => {
        reachedStaging();
        await resume;
      },
    });
    const maintenance = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => false });
    await staging;
    maintenance.stop();
    resumeStaging();
    expect(await maintenance.firstRun).toBe("stopped");
    // The aborted flight is still tracked until it unwinds; wait for it, then check nothing published.
    // (Opening a stale schema for write already recreated it empty, so the offset is the evidence.)
    await awaitHomeUsageFilterIndexWork();
    expect(indexedOffset()).toBe(0);

    // An empty or far-behind projection makes every keyed passive read fold the same suffix; they
    // share one pass instead of one each.
    const { value: results, scans } = await withScanProbe(passiveKeyedReads);
    expect(scans).toHaveLength(1);
    for (const [index, key] of KEYS.entries()) await expectOracle(results[index]!, { apiKeyId: key });
  });

  test("keyed passive reads over a far-behind projection share one suffix pass", async () => {
    writeLedger(24);
    await getFilteredUsageAggregate({ apiKeyId: "warm" });
    resetUsageAggregateCacheForTests();
    const boundary = indexedOffset();
    const appended = Array.from({ length: 24 }, (_, index) => syntheticRow(200 + index));
    appendFileSync(join(testDir, "usage.jsonl"), appended.map(row => `${JSON.stringify(row)}\n`).join(""));

    const { value: results, scans } = await withScanProbe(passiveKeyedReads);
    expect(scans).toEqual([{ passive: true, start: boundary }]);
    for (const [index, key] of KEYS.entries()) await expectOracle(results[index]!, { apiKeyId: key });
  });
});

describe("Home filter index maintenance (PR review findings)", () => {
  function pauseAtStaging() {
    let reached!: () => void;
    const staging = new Promise<void>(resolve => { reached = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    setUsageFilterIndexTestHooksForTests({
      afterStagingRegistered: async () => {
        reached();
        await resumed;
      },
    });
    return { staging, resume };
  }

  test("an active read that joined a stopped maintenance rebuild falls back to the ledger", async () => {
    writeLedger(48);
    await buildStaleSchemaIndex();
    const pause = pauseAtStaging();
    const maintenance = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => false });
    await pause.staging;
    const active = getFilteredUsageAggregate({ apiKeyId: "k-2" });
    maintenance.stop();
    pause.resume();
    const result = await active;
    expect(result.filterIndex).toBeUndefined();
    await expectOracle(result, { apiKeyId: "k-2" });
    await maintenance.drain();
    expect(indexedOffset()).toBe(0);
  });

  test("the drain waits for the upkeep after an inspection, which is told that the proxy stops", async () => {
    const begun = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const seen: boolean[] = [];
    const maintenance = startUsageIndexMaintenance({
      servesKeyedPassiveUsage: () => false,
      afterInspection: async stopped => { seen.push(stopped()); begun.resolve(); await gate.promise; seen.push(stopped()); },
    });
    await begun.promise;
    maintenance.stop();
    const drained = maintenance.drain().then(() => { seen.push(true); });
    // Everything that could settle without the upkeep has done so.
    await new Promise<void>(resolve => { setTimeout(resolve, 0); });
    expect(seen).toEqual([false]);
    gate.resolve();
    await drained;
    expect(seen).toEqual([false, true, true]);
  });

  test("the final lifecycle release waits for an aborted rebuild to unwind", async () => {
    writeLedger(48);
    await buildStaleSchemaIndex();
    const pause = pauseAtStaging();
    const lease = acquireServerBackgroundLifecycle(() => {}, { providers: {} } as unknown as OcxConfig);
    await pause.staging;
    let released = false;
    const release = lease.release().then(() => { released = true; });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(released).toBe(false);
    pause.resume();
    await release;
    expect(homeUsageFilterIndexWorkPending()).toBe(false);
    expect(indexedOffset()).toBe(0);
  });

  async function expectRepairedByMaintenance(reason: string): Promise<void> {
    expect(inspectUsageFilterIndexHealth()).toMatchObject({ state: "stale", reason });
    const maintenance = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => false });
    try {
      expect(await maintenance.firstRun).toBe("refreshed");
    } finally {
      maintenance.stop();
    }
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: 0 });
    const { value, scans } = await withScanProbe(() =>
      runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId: "k-3" })));
    expect(scans).toEqual([]);
    expect(value.filterIndex).toBeDefined();
    await expectOracle(value, { apiKeyId: "k-3" });
  }

  async function buildCurrentIndex(): Promise<void> {
    writeLedger(48);
    await getFilteredUsageAggregate({ apiKeyId: "warm" });
    resetUsageAggregateCacheForTests();
    resetUsageReadCacheForTests();
  }

  test("a published generation that lost its rows is stale and rebuilt", async () => {
    await buildCurrentIndex();
    const db = new Database(indexPath());
    db.exec("DELETE FROM usage_attributions; DELETE FROM usage_rows; PRAGMA wal_checkpoint(TRUNCATE);");
    db.close();
    await expectRepairedByMaintenance("rows_missing");
  });

  test("a same-size rewrite of the ledger is stale and rebuilt", async () => {
    await buildCurrentIndex();
    const ledger = join(testDir, "usage.jsonl");
    const original = readFileSync(ledger, "utf8");
    const rewritten = original.replace('"inputTokens":1', '"inputTokens":2');
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original));
    writeFileSync(ledger, rewritten);
    // Same inode and size; only the revision (mtime/ctime) moves.
    const later = new Date(statSync(ledger).mtimeMs + 2_000);
    utimesSync(ledger, later, later);
    resetUsageReadCacheForTests();
    await expectRepairedByMaintenance("ledger_replaced");
  });

  test("a projection missing one of its tables is stale and repaired", async () => {
    await buildCurrentIndex();
    const db = new Database(indexPath());
    db.exec("DROP TABLE usage_attributions; PRAGMA wal_checkpoint(TRUNCATE);");
    db.close();
    await expectRepairedByMaintenance("schema");
  });
});

describe("Home filter index health inspection (PR review round 2)", () => {
  test("a sibling publishing during the inspection does not make a healthy index look rowless", async () => {
    writeLedger(48);
    await getFilteredUsageAggregate({ apiKeyId: "warm" });
    setUsageFilterIndexTestHooksForTests({
      afterHealthMetaRead: ({ dbPath, generation }) => {
        // What publish does from another connection: switch the generation and retire the old rows.
        const sibling = new Database(dbPath);
        try {
          sibling.query("UPDATE usage_filter_index_meta SET value = 'sibling-generation' WHERE key = 'generation'").run();
          sibling.query("DELETE FROM usage_attributions WHERE generation = ?").run(generation);
          sibling.query("DELETE FROM usage_rows WHERE generation = ?").run(generation);
        } finally {
          sibling.close();
        }
      },
    });
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: 0 });
  });

  test("an index of a ledger that disappeared is stale and republished", async () => {
    writeLedger(24);
    await getFilteredUsageAggregate({ apiKeyId: "warm" });
    rmSync(join(testDir, "usage.jsonl"));
    resetUsageReadCacheForTests();
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "stale", reason: "ledger_replaced" });
    const maintenance = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => false });
    try {
      expect(await maintenance.firstRun).toBe("refreshed");
    } finally {
      maintenance.stop();
    }
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: 0 });
  });
});

describe("Home filter index APFS reboot device drift", () => {
  function readFilterMeta(key: string): string | null {
    const db = new Database(indexPath(), { readonly: true });
    try {
      const row = db.query("SELECT value FROM usage_filter_index_meta WHERE key = ?").get(key) as
        { value: string } | undefined;
      return row?.value ?? null;
    } finally {
      db.close();
    }
  }

  function driftPersistedDev(delta = 5n): string {
    const live = currentUsageLogRevision()!;
    const drifted = String(BigInt(live.dev) + delta);
    const db = new Database(indexPath());
    try {
      db.query("UPDATE usage_filter_index_meta SET value = ? WHERE key = 'source_dev'").run(drifted);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    resetUsageAggregateCacheForTests();
    resetUsageReadCacheForTests();
    return live.dev;
  }

  test("reuses and reconciles usage-filter-index.sqlite across macOS/APFS device drift without rebuilding", async () => {
    writeLedger(48);
    await getFilteredUsageAggregate({ apiKeyId: "k-0" });
    const generationBefore = readFilterMeta("generation");
    const liveDev = driftPersistedDev();

    setPersistedLedgerIdentityPlatformForTests("darwin");
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: 0 });

    const maintenance = startUsageIndexMaintenance({ servesKeyedPassiveUsage: () => true });
    try {
      expect(await maintenance.firstRun).toBe("skipped");
    } finally {
      maintenance.stop();
    }

    // Passive read reuses the persisted projection without scanning the full ledger.
    const passive = await withScanProbe(() => runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId: "k-1" })));
    expect(passive.scans).toEqual([]);
    await expectOracle(passive.value, { apiKeyId: "k-1" });

    // Active read reuses the same generation without rebuilding and updates source_dev to live.dev.
    resetUsageAggregateCacheForTests();
    const active = await withScanProbe(() => getFilteredUsageAggregate({ apiKeyId: "k-2" }));
    expect(active.scans).toEqual([]);
    await expectOracle(active.value, { apiKeyId: "k-2" });
    expect(readFilterMeta("generation")).toBe(generationBefore);
    expect(readFilterMeta("source_dev")).toBe(liveDev);
  });

  test("appends only new tail rows after macOS/APFS device drift", async () => {
    writeLedger(40);
    await getFilteredUsageAggregate({ apiKeyId: "k-0" });
    const generationBefore = readFilterMeta("generation");
    const offsetBefore = indexedOffset();
    const liveDev = driftPersistedDev(13n);

    const extra = Array.from({ length: 8 }, (_, i) => `${JSON.stringify(syntheticRow(40 + i))}\n`).join("");
    appendFileSync(join(testDir, "usage.jsonl"), extra);

    setPersistedLedgerIdentityPlatformForTests("darwin");
    const health = inspectUsageFilterIndexHealth();
    expect(health).toEqual({ state: "current", lagBytes: Buffer.byteLength(extra) });

    // Passive read reuses the persisted prefix across drift and streams only the appended tail.
    const passive = await withScanProbe(() => runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId: "k-1" })));
    expect(passive.scans).toEqual([{ passive: true, start: offsetBefore }]);
    await expectOracle(passive.value, { apiKeyId: "k-1" });

    resetUsageAggregateCacheForTests();
    const active = await withScanProbe(() => getFilteredUsageAggregate({ apiKeyId: "k-0" }));
    expect(active.scans).toEqual([{ passive: false, start: offsetBefore }]);
    await expectOracle(active.value, { apiKeyId: "k-0" });
    expect(readFilterMeta("generation")).toBe(generationBefore);
    expect(readFilterMeta("source_dev")).toBe(liveDev);
  });

  test("rebuilds on macOS/APFS device drift if the boundary digest does not match", async () => {
    writeLedger(32);
    await getFilteredUsageAggregate({ apiKeyId: "k-0" });
    const generationBefore = readFilterMeta("generation");
    driftPersistedDev(17n);

    const db = new Database(indexPath());
    try {
      db.query("UPDATE usage_filter_index_meta SET value = ? WHERE key = 'boundary_digest'").run("0".repeat(64));
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }

    setPersistedLedgerIdentityPlatformForTests("darwin");
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "stale", reason: "ledger_replaced" });

    // Passive read rejects the tampered boundary and falls back to full streaming scan.
    const passive = await withScanProbe(() => runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId: "k-1" })));
    expect(passive.scans).toEqual([{ passive: true, start: 0 }]);
    await expectOracle(passive.value, { apiKeyId: "k-1" });

    // Active read rebuilds from offset 0 into a fresh generation.
    resetUsageAggregateCacheForTests();
    const active = await withScanProbe(() => getFilteredUsageAggregate({ apiKeyId: "k-1" }));
    expect(active.scans).toEqual([{ passive: false, start: 0 }]);
    await expectOracle(active.value, { apiKeyId: "k-1" });
    expect(readFilterMeta("generation")).not.toBe(generationBefore);
  });

  test("still marks persisted device drift stale on non-darwin platforms", async () => {
    writeLedger(32);
    await getFilteredUsageAggregate({ apiKeyId: "k-0" });
    const generationBefore = readFilterMeta("generation");
    const liveDev = driftPersistedDev(19n);

    setPersistedLedgerIdentityPlatformForTests("linux");
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "stale", reason: "ledger_replaced" });

    const active = await withScanProbe(() => getFilteredUsageAggregate({ apiKeyId: "k-0" }));
    expect(active.scans).toEqual([{ passive: false, start: 0 }]);
    await expectOracle(active.value, { apiKeyId: "k-0" });
    expect(readFilterMeta("generation")).not.toBe(generationBefore);
    expect(readFilterMeta("source_dev")).toBe(liveDev);
  });

  test("rejects drifted reconciliation and health when usage.jsonl is replaced during boundary verification", async () => {
    const replaceLedger = (rows: number, offset = 100) => {
      const next = `${join(testDir, "usage.jsonl")}.next`;
      const content = Array.from({ length: rows }, (_, i) => `${JSON.stringify(syntheticRow(offset + i))}\n`).join("");
      writeFileSync(next, content);
      // The hook runs while the reader holds the ledger. Windows refuses to rename over an open file,
      // but it lets that file move aside first, which is how a replacement happens there.
      if (process.platform === "win32") renameSync(join(testDir, "usage.jsonl"), `${next}.replaced`);
      renameSync(next, join(testDir, "usage.jsonl"));
      resetUsageReadCacheForTests();
    };

    // 1. Health inspection must report stale if usage.jsonl is atomically replaced during boundary read.
    writeLedger(32);
    await getFilteredUsageAggregate({ apiKeyId: "k-0" });
    driftPersistedDev(21n);
    setPersistedLedgerIdentityPlatformForTests("darwin");
    setUsageFilterIndexTestHooksForTests({
      afterDriftedBoundaryRead: () => {
        setUsageFilterIndexTestHooksForTests(null);
        replaceLedger(20, 200);
      },
    });
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "stale", reason: "ledger_replaced" });

    // 2. Exact-revision reconciliation in refreshOnce must reject publication and rebuild on replacement.
    rmSync(indexPath(), { force: true });
    rmSync(`${indexPath()}-wal`, { force: true });
    rmSync(`${indexPath()}-shm`, { force: true });
    writeLedger(32);
    resetUsageAggregateCacheForTests();
    resetUsageReadCacheForTests();
    await getFilteredUsageAggregate({ apiKeyId: "k-0" });
    const generationBefore = readFilterMeta("generation");
    driftPersistedDev(23n);
    setUsageFilterIndexTestHooksForTests({
      afterDriftedBoundaryRead: () => {
        setUsageFilterIndexTestHooksForTests(null);
        replaceLedger(24, 300);
      },
    });
    const rebuilt = await withScanProbe(() => getFilteredUsageAggregate({ apiKeyId: "k-0" }));
    expect(rebuilt.scans).toEqual([{ passive: false, start: 0 }]);
    await expectOracle(rebuilt.value, { apiKeyId: "k-0" });
    expect(readFilterMeta("generation")).not.toBe(generationBefore);
    expect(readFilterMeta("source_ino")).toBe(currentUsageLogRevision()!.ino);

    // 3. Same-ledger append during drifted boundary read retries onto the append path without rebuilding.
    const generationBeforeAppend = readFilterMeta("generation");
    const offsetBeforeAppend = indexedOffset();
    const liveDev = driftPersistedDev(29n);
    setUsageFilterIndexTestHooksForTests({
      afterDriftedBoundaryRead: () => {
        setUsageFilterIndexTestHooksForTests(null);
        const extra = Array.from({ length: 4 }, (_, i) => `${JSON.stringify(syntheticRow(400 + i))}\n`).join("");
        appendFileSync(join(testDir, "usage.jsonl"), extra);
        resetUsageReadCacheForTests();
      },
    });
    const appended = await withScanProbe(() => getFilteredUsageAggregate({ apiKeyId: "k-0" }));
    expect(appended.scans).toEqual([{ passive: false, start: offsetBeforeAppend }]);
    await expectOracle(appended.value, { apiKeyId: "k-0" });
    expect(readFilterMeta("generation")).toBe(generationBeforeAppend);
    expect(readFilterMeta("source_dev")).toBe(liveDev);

    // 4. Health inspection stays current on a pure append during drifted boundary verification.
    driftPersistedDev(31n);
    const pureExtra = `${JSON.stringify(syntheticRow(450))}\n`;
    setUsageFilterIndexTestHooksForTests({
      afterDriftedBoundaryRead: () => {
        setUsageFilterIndexTestHooksForTests(null);
        appendFileSync(join(testDir, "usage.jsonl"), pureExtra);
        resetUsageReadCacheForTests();
      },
    });
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "current", lagBytes: Buffer.byteLength(pureExtra) });

    // 5. Health inspection reports stale if the indexed prefix is rewritten and rows are appended during verification.
    setUsageFilterIndexTestHooksForTests({
      afterDriftedBoundaryRead: () => {
        setUsageFilterIndexTestHooksForTests(null);
        const ledgerFile = join(testDir, "usage.jsonl");
        const currentText = readFileSync(ledgerFile, "utf8");
        const firstLineEnd = currentText.indexOf("\n");
        const firstLine = currentText.slice(0, firstLineEnd);
        const mutatedFirstLine = firstLine.replace('"provider":"openai"', '"provider":"claude"');
        expect(mutatedFirstLine.length).toBe(firstLine.length);
        const fd = openSync(ledgerFile, "r+");
        try { writeSync(fd, mutatedFirstLine, 0); } finally { closeSync(fd); }
        appendFileSync(ledgerFile, `${JSON.stringify(syntheticRow(460))}\n`);
        resetUsageReadCacheForTests();
      },
    });
    expect(inspectUsageFilterIndexHealth()).toEqual({ state: "stale", reason: "ledger_replaced" });
  });
});
