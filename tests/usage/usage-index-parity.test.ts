import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { UnsafeSqlitePathError } from "../../src/lib/private-sqlite-path";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { computeRoutingAnalytics } from "../../src/routing/analytics";
import { healthEvidenceForCandidate, clearHealthHistoryCacheForTests } from "../../src/routing/health";
import { decodeHistoryCursor, encodeHistoryCursor } from "../../src/routing/history/cursor";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  requestHistoryDb,
  requestHistoryRowById,
} from "../../src/routing/history/indexer";
import { selectHistoryPage, type RequestHistoryFilters } from "../../src/routing/history/query-sql";
import {
  inspectUsageFilterIndexHealth,
  readUsageApiKeyRollupGroups,
  readUsageFilterCandidates,
  readUsageSourceGroups,
  resetUsageFilterIndexForTests,
  type UsageFilterIndexQuery,
} from "../../src/usage/filter-index";
import {
  inspectUsageIndexHealth,
  listUsageIndexIndexes,
  verifyUsageIndexIntegrity,
} from "../../src/usage/index/health";
import { USAGE_INDEX_INSERT_BATCH } from "../../src/usage/index/ingest";
import {
  loadUsageIndexMigration,
  openUsageIndexForRead,
  readUsageIndexMeta,
  UsageIndexForeignError,
  usageIndexPath,
} from "../../src/usage/index/open";
import {
  collectUsageFilterCandidateOffsets,
  queryUsageAnalyticsRows,
  queryUsageApiKeyRollups,
  queryUsageHealthSamples,
  queryUsageHistoryPage,
  queryUsageHistoryRowById,
  queryUsageSourceGroups,
} from "../../src/usage/index/query";
import {
  rebuildUsageIndex,
  refreshUsageIndex,
  usageIndexBuildFilePath,
  type UsageIndexRebuildStage,
} from "../../src/usage/index/rebuild";
import { compactUsageLedger } from "../../src/usage/ledger-compaction";
import { USAGE_LEDGER_MAX_ROW_BYTES, usageSegmentsDir } from "../../src/usage/ledger-layout";
import { UsageLedgerRebuildRequiredError } from "../../src/usage/ledger-scanner";
import { resetUsageReadCacheForTests, type PersistedUsageEntry } from "../../src/usage/log";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const BASE_TIME = Date.parse("2026-10-01T12:00:00.000Z");
const PROVIDERS = ["openai", "anthropic", "google", "deepseek"] as const;
const MODELS = ["gpt-5", "claude-sonnet-4-5", "gemini-2.5-pro", "deepseek-r1"] as const;
const CLIENTS = ["codex_cli", "codex_desktop", "claude_code", "unknown", undefined] as const;
const SURFACES = ["codex", "claude", "claude-desktop", "grok", undefined] as const;
const CONVERSATIONS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
] as const;

let testDir = "";
let previousHome: string | undefined;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ledgerFile(): string {
  return join(testDir, "usage.jsonl");
}

function makeEntry(
  rand: () => number,
  index: number,
  overrides: Partial<PersistedUsageEntry> = {},
): PersistedUsageEntry {
  const provider = PROVIDERS[Math.floor(rand() * PROVIDERS.length)]!;
  const model = MODELS[Math.floor(rand() * MODELS.length)]!;
  const client = CLIENTS[Math.floor(rand() * CLIENTS.length)];
  const surface = SURFACES[Math.floor(rand() * SURFACES.length)];
  const keyRoll = rand();
  const apiKeyId = keyRoll < 0.3 ? "key-a" : keyRoll < 0.55 ? "key-b" : keyRoll < 0.7 ? "key-unconfigured" : undefined;
  const statusRoll = rand();
  const status = statusRoll < 0.75 ? 200 : statusRoll < 0.85 ? 429 : statusRoll < 0.93 ? 500 : 499;
  const multiAttempt = rand() < 0.2;
  const altProvider = PROVIDERS[(PROVIDERS.indexOf(provider) + 1) % PROVIDERS.length]!;
  const altModel = MODELS[(MODELS.indexOf(model) + 1) % MODELS.length]!;
  const base: PersistedUsageEntry = {
    requestId: `req-${String(index).padStart(4, "0")}-${Math.floor(rand() * 1000)}`,
    timestamp: BASE_TIME + Math.floor(index / 3) * 1_000 + Math.floor(rand() * 5) * 100,
    provider,
    model,
    requestedModel: rand() < 0.4 ? `alias/${model}` : model,
    status,
    durationMs: 50 + Math.floor(rand() * 4_000),
    ...(rand() < 0.6 ? { firstOutputMs: 20 + Math.floor(rand() * 500) } : {}),
    usageStatus: status === 200 ? "reported" : "unreported",
    ...(status === 200 ? { usage: { inputTokens: 100, outputTokens: 50 }, totalTokens: 150 } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(surface !== undefined ? { surface } : {}),
    ...(apiKeyId ? { apiKeyId, admissionKind: "configured" as const } : {}),
    ...(rand() < 0.5 ? { conversationId: CONVERSATIONS[Math.floor(rand() * CONVERSATIONS.length)]! } : {}),
    ...(rand() < 0.35 ? { inboundProtocol: rand() < 0.5 ? "responses" : "messages" } : {}),
    ...(rand() < 0.3 ? { classifierStage: rand() < 0.5 ? "stage1" as const : "stage2" as const } : {}),
    ...(rand() < 0.35
      ? { routeDecision: { profile: { id: rand() < 0.5 ? "prof-fast" : "prof-safe", revision: "rev-1" } } as PersistedUsageEntry["routeDecision"] }
      : {}),
    ...(status === 499 ? { closeReason: "client_cancel" } : {}),
    ...(status === 500 ? { terminalStatus: "incomplete" } : { terminalStatus: "completed" }),
    ...(multiAttempt
      ? {
          attempts: [
            {
              provider: altProvider,
              model: altModel,
              status: 429,
              durationMs: 120,
              usageStatus: "unreported",
            },
            {
              provider,
              model,
              status,
              durationMs: 240,
              usageStatus: status === 200 ? "reported" : "unreported",
              ...(status === 200 ? { usage: { inputTokens: 100, outputTokens: 50 }, totalTokens: 150 } : {}),
            },
          ],
        }
      : {}),
    ...overrides,
  };
  return base;
}

async function legacyFilterOffsets(query: UsageFilterIndexQuery): Promise<{
  offsets: number[];
  snapshot: NonNullable<Awaited<ReturnType<typeof readUsageFilterCandidates>>>["snapshot"];
}> {
  const reader = await readUsageFilterCandidates(query);
  expect(reader).not.toBeNull();
  try {
    const offsets: number[] = [];
    for (;;) {
      const page = reader!.nextPage();
      if (page.length === 0) break;
      offsets.push(...page);
    }
    return { offsets, snapshot: reader!.snapshot };
  } finally {
    reader!.close();
  }
}

function sortGroups<T extends { client: string | null; surface: string | null; apiKeyId: string | null; admissionKind: string | null; requests: number }>(
  groups: readonly T[],
): T[] {
  return [...groups].sort((a, b) => JSON.stringify([a.client, a.surface, a.apiKeyId, a.admissionKind])
    .localeCompare(JSON.stringify([b.client, b.surface, b.apiKeyId, b.admissionKind])));
}

function sortRollups<T extends { apiKeyId: string }>(groups: readonly T[]): T[] {
  return [...groups].sort((a, b) => a.apiKeyId.localeCompare(b.apiKeyId));
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-unified-index-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  resetUsageFilterIndexForTests();
  clearHealthHistoryCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(async () => {
  closeRequestHistoryIndex();
  resetUsageFilterIndexForTests();
  resetUsageReadCacheForTests();
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(testDir);
});

describe("unified usage-index schema, rebuild, and dual-index parity", () => {
  test("verifies LF-normalized migration manifest and creates only usage_row_request before bulk insert", async () => {
    const migration = loadUsageIndexMigration();
    const manifest = JSON.parse(
      readFileSync(repoPath("native/ocx-store/migrations/usage-index/manifest.json"), "utf8"),
    ) as { schema: number; normalization: string; migrations: Array<{ version: number; file: string; sha256: string }> };
    const rawSql = readFileSync(repoPath("native/ocx-store/migrations/usage-index/0001_init.sql"), "utf8");
    const crlfDigest = createHash("sha256")
      .update(rawSql.replace(/\r?\n/g, "\r\n").replace(/\r\n/g, "\n"), "utf8")
      .digest("hex");
    expect(manifest.schema).toBe(1);
    expect(manifest.normalization).toBe("lf");
    expect(migration.sha256).toBe(manifest.migrations[0]!.sha256);
    expect(crlfDigest).toBe(migration.sha256);

    const rand = mulberry32(7);
    const lines: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      lines.push(JSON.stringify(makeEntry(rand, i, {
        provider: PROVIDERS[i % 2]!,
        model: MODELS[i % 2]!,
        conversationId: CONVERSATIONS[i % 2]!,
      })));
    }
    writeFileSync(ledgerFile(), `${lines.join("\n")}\n`, "utf8");

    const indexesByStage: Record<string, string[]> = {};
    const meta = await rebuildUsageIndex({
      configDir: testDir,
      onStage(stage, { db }) {
        if (db) indexesByStage[stage] = listUsageIndexIndexes(db);
      },
    });
    expect(meta.filterIndexedRows).toBe(40);
    expect(meta.historyIndexedRows).toBe(40);
    expect(indexesByStage["after-prebulk-schema"]).toEqual(["usage_row_request"]);
    expect(indexesByStage["after-bulk-ingest"]).toEqual(["usage_row_request"]);
    expect(indexesByStage["after-secondary-indexes"]!.length).toBeGreaterThan(15);
    expect(indexesByStage["after-secondary-indexes"]).toContain("idx_usage_rows_filter_window");
    expect(indexesByStage["after-secondary-indexes"]).toContain("idx_usage_history_ts");
    expect(verifyUsageIndexIntegrity(usageIndexPath(testDir))).toEqual({ ok: true, detail: "ok" });

    const db = openUsageIndexForRead(usageIndexPath(testDir));
    try {
      const providerRows = (db.query("SELECT COUNT(*) AS n FROM usage_providers").get() as { n: number }).n;
      const modelRows = (db.query("SELECT COUNT(*) AS n FROM usage_models").get() as { n: number }).n;
      const convRows = (db.query("SELECT COUNT(*) AS n FROM usage_strings WHERE value LIKE '11111111-%' OR value LIKE '22222222-%'").get() as { n: number }).n;
      expect(providerRows).toBeLessThanOrEqual(4);
      expect(modelRows).toBeLessThanOrEqual(10);
      expect(convRows).toBe(2);
    } finally {
      db.close();
    }
  });

  test("matches legacy filter-index and routing-history identically across randomized logs with duplicates, missing fields, >1 MiB lines, and torn tails", async () => {
    const rand = mulberry32(20270102);
    const lines: string[] = [];
    const seenIds: string[] = [];
    const partialThenFullId = "req-partial-then-full";
    let dupCount = 0;

    for (let i = 0; i < 1_150; i += 1) {
      if (i === 50) {
        lines.push(JSON.stringify({ requestId: partialThenFullId, provider: "openai", client: "codex_cli" }));
        continue;
      }
      if (i === 620) {
        lines.push(JSON.stringify(makeEntry(rand, i, { requestId: partialThenFullId, provider: "openai", model: "gpt-5" })));
        continue;
      }
      if (i === 180 || i === 740) {
        lines.push("{not-valid-json");
        continue;
      }
      if (i === 240) {
        lines.push(JSON.stringify({ provider: "openai", model: "gpt-5", status: 200 }));
        continue;
      }
      if (i === 310) {
        lines.push("   \t  ");
        continue;
      }
      if (i === 505) {
        const pad = "x".repeat(USAGE_LEDGER_MAX_ROW_BYTES + 256);
        lines.push(JSON.stringify({ requestId: "req-oversized", timestamp: BASE_TIME, provider: "openai", model: "gpt-5", status: 200, durationMs: 10, note: pad }));
        continue;
      }
      if (seenIds.length > 10 && i % 47 === 0) {
        const priorId = seenIds[Math.floor(rand() * seenIds.length)]!;
        lines.push(JSON.stringify(makeEntry(rand, i, { requestId: priorId })));
        dupCount += 1;
        continue;
      }
      const row = makeEntry(rand, i);
      seenIds.push(row.requestId);
      lines.push(JSON.stringify(row));
    }
    const tornSuffix = '{"requestId":"req-torn","timestamp":1700000000000,"provider":"openai"';
    writeFileSync(ledgerFile(), `${lines.join("\n")}\n${tornSuffix}`, "utf8");
    expect(dupCount).toBeGreaterThan(10);

    const unifiedMeta = await refreshUsageIndex({ configDir: testDir });
    const legacyHistoryMeta = await openRequestHistoryIndex();
    const legacyWindow = { since: BASE_TIME, until: BASE_TIME + 2_000_000 };
    const configuredKeys = ["key-a", "key-b"];

    const filterQueries: UsageFilterIndexQuery[] = [
      { provider: null, model: null, apiKeyId: null },
      { provider: "openai", model: null, apiKeyId: null },
      { provider: null, model: "gpt-5", apiKeyId: null },
      { provider: "anthropic", model: "claude-sonnet-4-5", apiKeyId: null },
      { provider: null, model: null, apiKeyId: "key-a" },
      { provider: null, model: null, apiKeyId: null, sourceFilter: { client: "codex", device: { kind: "all" } } },
      { provider: null, model: null, apiKeyId: null, sourceFilter: { client: "unknown", device: { kind: "all" } } },
      { provider: null, model: null, apiKeyId: null, sourceFilter: { client: "claude_code", device: { kind: "no-key" } } },
      { provider: null, model: null, apiKeyId: null, sourceFilter: { client: "all", device: { kind: "key", id: "key-b" } } },
      { provider: null, model: null, apiKeyId: null, sourceFilter: { client: "all", device: { kind: "unconfigured" } }, configuredApiKeyIds: configuredKeys },
      { provider: "openai", model: null, apiKeyId: null, sourceFilter: { client: "codex", device: { kind: "unconfigured" } }, configuredApiKeyIds: ["key-a", "key-nonexistent"], window: legacyWindow },
      { provider: null, model: null, apiKeyId: null, window: { since: BASE_TIME + 100_000, until: BASE_TIME + 250_000 } },
      { provider: "google", model: null, apiKeyId: null, afterOffset: 50_000 },
    ];

    const unifiedDb = openUsageIndexForRead(usageIndexPath(testDir));
    try {
      const legacyFirst = await legacyFilterOffsets(filterQueries[0]!);
      expect(unifiedMeta.filterIndexedRows).toBe(legacyFirst.snapshot.indexedRows);
      expect(unifiedMeta.historyIndexedRows).toBe(legacyHistoryMeta.indexedRows);
      expect(unifiedMeta.filterIndexedRows).toBeGreaterThan(unifiedMeta.historyIndexedRows);
      expect(unifiedMeta.invalidRows).toBe(legacyFirst.snapshot.invalidRows);
      expect(unifiedMeta.oversizedRows).toBe(legacyFirst.snapshot.oversizedRows);
      expect(unifiedMeta.tornSuffix).toBe(legacyFirst.snapshot.tornSuffix);
      expect(unifiedMeta.indexedOffset).toBe(legacyFirst.snapshot.indexedOffset);
      expect(unifiedMeta.minTimestamp).toBe(legacyFirst.snapshot.minTimestamp);
      expect(unifiedMeta.maxTimestamp).toBe(legacyFirst.snapshot.maxTimestamp);

      for (const query of filterQueries) {
        const legacy = await legacyFilterOffsets(query);
        const unified = collectUsageFilterCandidateOffsets(unifiedDb, query);
        expect(unified).toEqual(legacy.offsets);
      }

      const legacyGroups = await readUsageSourceGroups(legacyWindow);
      const unifiedGroups = queryUsageSourceGroups(unifiedDb, legacyWindow);
      expect(sortGroups(unifiedGroups!)).toEqual(sortGroups(legacyGroups!.groups));

      const cutoff = BASE_TIME + 150_000;
      const legacyRollups = await readUsageApiKeyRollupGroups(configuredKeys, cutoff);
      const unifiedRollups = queryUsageApiKeyRollups(unifiedDb, configuredKeys, cutoff);
      expect(sortRollups(unifiedRollups!.groups)).toEqual(sortRollups(legacyRollups!.groups));
      expect(unifiedRollups!.attributionSince).toBe(legacyRollups!.attributionSince);

      const legacyHistoryDb = requestHistoryDb();
      const historyFilterCases: RequestHistoryFilters[] = [
        {},
        { provider: "openai" },
        { provider: "anthropic", model: "claude-sonnet-4-5" },
        { requestedModel: "alias/gpt-5" },
        { classifierStage: "stage1" },
        { classifierStage: "all" },
        { status: 429 },
        { conversationId: CONVERSATIONS[0] },
        { surface: "claude" },
        { inboundProtocol: "responses" },
        { apiKeyId: "key-a" },
        { profileId: "prof-fast" },
        { fallback: true },
        { fallback: false, from: BASE_TIME + 50_000, to: BASE_TIME + 200_000 },
      ];
      for (const filters of historyFilterCases) {
        const legacyPage1 = selectHistoryPage(legacyHistoryDb, filters, null, 25);
        const unifiedPage1 = queryUsageHistoryPage(unifiedDb, filters, null, 25);
        expect(unifiedPage1).toEqual(legacyPage1);
        if (legacyPage1.length === 25) {
          const last = legacyPage1.at(-1)!;
          const cursor = decodeHistoryCursor(encodeHistoryCursor({ t: last.timestamp, i: last.request_id }));
          expect(queryUsageHistoryPage(unifiedDb, filters, cursor, 25))
            .toEqual(selectHistoryPage(legacyHistoryDb, filters, cursor, 25));
        }
      }

      const partialLegacy = await requestHistoryRowById(partialThenFullId);
      const partialUnified = queryUsageHistoryRowById(unifiedDb, partialThenFullId);
      expect(partialLegacy).not.toBeNull();
      expect(partialUnified).not.toBeNull();
      expect(partialUnified!.request_id).toBe(partialThenFullId);

      const legacyAnalytics = await computeRoutingAnalytics({ provider: "openai" }, { maxRows: 500 });
      const unifiedAnalytics = queryUsageAnalyticsRows(unifiedDb, { provider: "openai" }, 500);
      expect(unifiedAnalytics.rows.length).toBe(legacyAnalytics.scannedRows);
      expect(unifiedAnalytics.historyTruncated).toBe(legacyAnalytics.historyTruncated);

      const healthSamples = queryUsageHealthSamples(unifiedDb, {
        provider: "openai",
        model: "gpt-5",
        since: BASE_TIME - 1_000,
        maxSamples: 100,
      });
      const legacyEvidence = healthEvidenceForCandidate({ provider: "openai", model: "gpt-5", now: BASE_TIME + 500_000 });
      const scoredUnified = healthSamples.filter(s => s.closeReason !== "client_cancel" && s.status !== 499 && !(s.status >= 400 && s.status < 500 && s.status !== 429));
      expect(scoredUnified.length).toBe(legacyEvidence.sampleCount ?? 0);
      const acctSamples = queryUsageHealthSamples(unifiedDb, {
        provider: "openai",
        model: "gpt-5",
        accountRef: "key-a",
        since: BASE_TIME - 1_000,
        maxSamples: 100,
      });
      const legacyAcct = healthEvidenceForCandidate({ provider: "openai", model: "gpt-5", accountRef: "key-a", now: BASE_TIME + 500_000 });
      const scoredAcct = acctSamples.filter(s => s.closeReason !== "client_cancel" && s.status !== 499 && !(s.status >= 400 && s.status < 500 && s.status !== 429));
      expect(scoredAcct.length).toBe(legacyAcct.sampleCount ?? 0);
    } finally {
      unifiedDb.close();
    }
  });

  test("preserves Trap T13 duplicate-request parity across 500-row batches, incremental appends, and torn-tail completion", async () => {
    const rand = mulberry32(42);
    const initialLines: string[] = [];
    for (let i = 0; i < USAGE_INDEX_INSERT_BATCH + 80; i += 1) {
      initialLines.push(JSON.stringify(makeEntry(rand, i, { requestId: `batch-req-${i}` })));
    }
    const tornStart = '{"requestId":"batch-req-0","timestamp":';
    writeFileSync(ledgerFile(), `${initialLines.join("\n")}\n${tornStart}`, "utf8");

    const beforeUnified = await refreshUsageIndex({ configDir: testDir });
    const beforeFilter = await legacyFilterOffsets({ provider: null, model: null, apiKeyId: null });
    const beforeHistory = await openRequestHistoryIndex();
    expect(beforeUnified.filterIndexedRows).toBe(beforeFilter.snapshot.indexedRows);
    expect(beforeUnified.historyIndexedRows).toBe(beforeHistory.indexedRows);
    expect(beforeUnified.tornSuffix).toBe("invalid");
    expect(beforeUnified.invalidRows).toBe(1);

    const tornTailRest = `${BASE_TIME + 999_000},"provider":"openai","model":"gpt-5","status":200,"durationMs":42,"usageStatus":"reported"}\n`;
    const appendRows = [
      makeEntry(rand, 700, { requestId: "batch-req-10" }),
      makeEntry(rand, 701, { requestId: `batch-req-${USAGE_INDEX_INSERT_BATCH + 10}` }),
      makeEntry(rand, 702, { requestId: "brand-new-1" }),
      makeEntry(rand, 703, { requestId: "brand-new-1" }),
    ];
    appendFileSync(ledgerFile(), tornTailRest + appendRows.map(row => JSON.stringify(row)).join("\n") + "\n", "utf8");

    const afterUnified = await refreshUsageIndex({ configDir: testDir });
    const afterFilter = await legacyFilterOffsets({ provider: null, model: null, apiKeyId: null });
    const afterHistory = await openRequestHistoryIndex();
    expect(afterUnified.invalidRows).toBe(0);
    expect(afterUnified.tornSuffix).toBe("none");
    expect(afterUnified.filterIndexedRows).toBe(afterFilter.snapshot.indexedRows);
    expect(afterUnified.historyIndexedRows).toBe(afterHistory.indexedRows);
    expect(afterUnified.filterIndexedRows - afterUnified.historyIndexedRows).toBe(4);

    const db = openUsageIndexForRead(usageIndexPath(testDir));
    try {
      expect(collectUsageFilterCandidateOffsets(db, { provider: null, model: null, apiKeyId: null }))
        .toEqual(afterFilter.offsets);
      expect(queryUsageHistoryPage(db, {}, null, 50))
        .toEqual(selectHistoryPage(requestHistoryDb(), {}, null, 50));
      const firstHit = queryUsageHistoryRowById(db, "batch-req-0");
      expect(firstHit?.byte_offset).toBe(0);
    } finally {
      db.close();
    }
  });

  test("maintains exact dual-index parity across compressed usage-segments/ and active tail appends", async () => {
    const rand = mulberry32(99);
    const seedLines: string[] = [];
    for (let i = 0; i < 160; i += 1) {
      seedLines.push(JSON.stringify(makeEntry(rand, i, { requestId: `seg-req-${i}` })));
    }
    writeFileSync(ledgerFile(), `${seedLines.join("\n")}\n`, { mode: 0o600 });

    const later = () => Date.now() + 3_700_000;
    const firstPass = await compactUsageLedger({
      ledgerPath: ledgerFile(),
      rotate: true,
      rotateBytes: 12_000,
      partBytes: 8_000,
    });
    expect(firstPass.kind).toBe("waiting");
    const secondPass = await compactUsageLedger({
      ledgerPath: ledgerFile(),
      rotate: true,
      rotateBytes: 12_000,
      partBytes: 8_000,
      now: later,
    });
    expect(secondPass.kind).toBe("idle");
    const segmentFiles = readdirSync(usageSegmentsDir(ledgerFile()));
    expect(segmentFiles.some(name => name.endsWith(".jsonl.zst"))).toBe(true);

    const tailEntries = [
      makeEntry(rand, 200, { requestId: "seg-req-5" }),
      makeEntry(rand, 201, { requestId: "seg-tail-1" }),
      makeEntry(rand, 202, { requestId: "seg-tail-2" }),
    ];
    appendFileSync(ledgerFile(), `${tailEntries.map(row => JSON.stringify(row)).join("\n")}\n`, "utf8");

    const unifiedMeta = await refreshUsageIndex({ configDir: testDir });
    const legacyFilter = await legacyFilterOffsets({ provider: null, model: null, apiKeyId: null });
    const legacyHistory = await openRequestHistoryIndex();
    expect(unifiedMeta.filterIndexedRows).toBe(legacyFilter.snapshot.indexedRows);
    expect(unifiedMeta.historyIndexedRows).toBe(legacyHistory.indexedRows);
    expect(unifiedMeta.filterIndexedRows).toBe(163);
    expect(unifiedMeta.historyIndexedRows).toBe(162);

    const db = openUsageIndexForRead(usageIndexPath(testDir));
    try {
      expect(collectUsageFilterCandidateOffsets(db, { provider: null, model: null, apiKeyId: null }))
        .toEqual(legacyFilter.offsets);
      expect(collectUsageFilterCandidateOffsets(db, { provider: "openai", model: null, apiKeyId: null }))
        .toEqual((await legacyFilterOffsets({ provider: "openai", model: null, apiKeyId: null })).offsets);
      expect(queryUsageHistoryPage(db, {}, null, 30))
        .toEqual(selectHistoryPage(requestHistoryDb(), {}, null, 30));
    } finally {
      db.close();
    }

    const legacyHealth = inspectUsageFilterIndexHealth();
    const unifiedHealth = inspectUsageIndexHealth({ configDir: testDir });
    expect(legacyHealth.state).toBe("current");
    expect(unifiedHealth.state).toBe("current");
    if (legacyHealth.state === "current" && unifiedHealth.state === "current") {
      expect(unifiedHealth.lagBytes).toBe(legacyHealth.lagBytes);
    }
  });

  test("preserves existing usage-index.sqlite and usage.jsonl when rebuild crashes at any stage", async () => {
    const rand = mulberry32(314);
    const initial = Array.from({ length: 15 }, (_, i) => JSON.stringify(makeEntry(rand, i, { requestId: `safe-${i}` }))).join("\n") + "\n";
    writeFileSync(ledgerFile(), initial, "utf8");
    const initialMeta = await rebuildUsageIndex({ configDir: testDir });
    expect(initialMeta.filterIndexedRows).toBe(15);

    const extra = Array.from({ length: 10 }, (_, i) => JSON.stringify(makeEntry(rand, 20 + i, { requestId: `extra-${i}` }))).join("\n") + "\n";
    appendFileSync(ledgerFile(), extra, "utf8");
    const ledgerSnapshot = readFileSync(ledgerFile());

    const stages: UsageIndexRebuildStage[] = [
      "after-prebulk-schema",
      "after-bulk-ingest",
      "after-secondary-indexes",
      "before-swap",
    ];
    for (const failStage of stages) {
      await expect(
        rebuildUsageIndex({
          configDir: testDir,
          onStage(stage) {
            if (stage === failStage) throw new Error(`simulated crash at ${stage}`);
          },
        }),
      ).rejects.toThrow(`simulated crash at ${failStage}`);

      expect(readFileSync(ledgerFile()).equals(ledgerSnapshot)).toBe(true);
      expect(verifyUsageIndexIntegrity(usageIndexPath(testDir))).toEqual({ ok: true, detail: "ok" });
      const db = openUsageIndexForRead(usageIndexPath(testDir));
      try {
        expect(readUsageIndexMeta(db).filterIndexedRows).toBe(15);
      } finally {
        db.close();
      }
      expect(readdirSync(testDir).filter(name => name.includes(".rebuild-"))).toEqual([]);
    }

    const staleTemp = usageIndexBuildFilePath(usageIndexPath(testDir), 999_999, 1);
    writeFileSync(staleTemp, "abandoned", "utf8");
    const finalMeta = await rebuildUsageIndex({ configDir: testDir });
    expect(finalMeta.filterIndexedRows).toBe(25);
    expect(existsSync(staleTemp)).toBe(false);
    expect(inspectUsageIndexHealth({ configDir: testDir })).toMatchObject({ state: "current", lagBytes: 0 });
  });

  test("rejects foreign databases without clobbering them and skips multiple >1 MiB lines safely", async () => {
    const targetPath = usageIndexPath(testDir);
    const foreign = new Database(targetPath, { create: true });
    foreign.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY); INSERT INTO unrelated VALUES (1);");
    foreign.close();

    expect(inspectUsageIndexHealth({ configDir: testDir })).toEqual({ state: "foreign" });
    await expect(refreshUsageIndex({ configDir: testDir })).rejects.toThrow(UsageIndexForeignError);
    await expect(rebuildUsageIndex({ configDir: testDir })).rejects.toThrow(UsageIndexForeignError);

    const checkForeign = new Database(targetPath, { readonly: true });
    try {
      expect((checkForeign.query("SELECT id FROM unrelated").get() as { id: number }).id).toBe(1);
    } finally {
      checkForeign.close();
    }

    const rand = mulberry32(555);
    const huge = JSON.stringify({
      requestId: "huge",
      timestamp: BASE_TIME,
      provider: "openai",
      model: "gpt-5",
      status: 200,
      durationMs: 1,
      blob: "z".repeat(USAGE_LEDGER_MAX_ROW_BYTES + 1024),
    });
    writeFileSync(
      ledgerFile(),
      [JSON.stringify(makeEntry(rand, 1)), huge, JSON.stringify(makeEntry(rand, 2)), huge, JSON.stringify(makeEntry(rand, 3))].join("\n") + "\n",
      "utf8",
    );
    const altDb = join(testDir, "custom-index.sqlite");
    const meta = await rebuildUsageIndex({ configDir: testDir, dbPath: altDb });
    const legacy = await legacyFilterOffsets({ provider: null, model: null, apiKeyId: null });
    expect(meta.filterIndexedRows).toBe(3);
    expect(meta.oversizedRows).toBe(2);
    expect(meta.oversizedRows).toBe(legacy.snapshot.oversizedRows);
    const db = openUsageIndexForRead(altDb);
    try {
      expect(collectUsageFilterCandidateOffsets(db, { provider: null, model: null, apiKeyId: null })).toEqual(legacy.offsets);
    } finally {
      db.close();
    }
  });

  test("recovers interrupted incremental appends, corrupt DBs, symlink targets, and concurrent ledger replacement", async () => {
    const rand = mulberry32(808);
    const seed = Array.from({ length: 10 }, (_, i) => JSON.stringify(makeEntry(rand, i, { requestId: `init-${i}` }))).join("\n") + "\n";
    writeFileSync(ledgerFile(), seed, "utf8");
    const initMeta = await refreshUsageIndex({ configDir: testDir });
    expect(initMeta.historyIndexedRows).toBe(10);

    const extra600 = Array.from({ length: 650 }, (_, i) =>
      JSON.stringify(makeEntry(rand, 10 + i, { requestId: `tail-${10 + i}`, failureCause: i === 5 ? "local-refusal" : undefined })),
    ).join("\n") + "\n";
    appendFileSync(ledgerFile(), extra600, "utf8");

    const abort = new AbortController();
    await expect(
      refreshUsageIndex({
        configDir: testDir,
        signal: abort.signal,
        onProgress(position, end) {
          if (position >= Math.floor(end * 0.85) && position < end) abort.abort(new Error("interrupted mid-append"));
        },
      }),
    ).rejects.toThrow("interrupted mid-append");

    const midDb = openUsageIndexForRead(usageIndexPath(testDir));
    try {
      expect((midDb.query("SELECT COUNT(*) AS n FROM usage_rows").get() as { n: number }).n).toBeGreaterThan(10);
      expect(queryUsageHistoryRowById(midDb, "tail-10")).toBeNull();
      expect(queryUsageHistoryPage(midDb, {}, null, 50).length).toBe(10);
    } finally {
      midDb.close();
    }

    const recovered = await refreshUsageIndex({ configDir: testDir });
    expect(recovered.filterIndexedRows).toBe(660);
    expect(recovered.historyIndexedRows).toBe(660);
    const postDb = openUsageIndexForRead(usageIndexPath(testDir));
    try {
      expect(queryUsageHistoryRowById(postDb, "tail-10")?.request_id).toBe("tail-10");
      expect(queryUsageHistoryRowById(postDb, "tail-659")?.request_id).toBe("tail-659");
    } finally {
      postDb.close();
    }

    const idxBytes = Buffer.from(readFileSync(usageIndexPath(testDir)));
    idxBytes.fill(0xff, 100, Math.min(512, idxBytes.length));
    writeFileSync(usageIndexPath(testDir), idxBytes);
    expect(inspectUsageIndexHealth({ configDir: testDir })).toEqual({ state: "stale", reason: "unreadable" });
    const afterCorruptRefresh = await refreshUsageIndex({ configDir: testDir });
    expect(afterCorruptRefresh.historyIndexedRows).toBe(660);

    let replaced = false;
    await expect(
      rebuildUsageIndex({
        configDir: testDir,
        onProgress() {
          if (replaced) return;
          replaced = true;
          unlinkSync(ledgerFile());
          writeFileSync(ledgerFile(), JSON.stringify(makeEntry(rand, 999, { requestId: "replaced-1" })) + "\n", "utf8");
        },
      }),
    ).rejects.toThrow(UsageLedgerRebuildRequiredError);

    if (process.platform !== "win32") {
      const symDir = join(testDir, "sym-home");
      mkdirSync(symDir, { recursive: true });
      writeFileSync(join(symDir, "usage.jsonl"), JSON.stringify(makeEntry(rand, 1, { requestId: "sym-1" })) + "\n", "utf8");
      const victimPath = usageIndexPath(testDir);
      symlinkSync(victimPath, usageIndexPath(symDir));
      await expect(rebuildUsageIndex({ configDir: symDir })).rejects.toThrow(UnsafeSqlitePathError);
    }

    const zeroDir = join(testDir, "zero-home");
    mkdirSync(zeroDir, { recursive: true });
    const zeroLedger = join(zeroDir, "usage.jsonl");
    writeFileSync(zeroLedger, "", "utf8");
    expect((await rebuildUsageIndex({ configDir: zeroDir })).indexedOffset).toBe(0);
    const zeroBatch = Array.from({ length: 650 }, (_, i) => JSON.stringify(makeEntry(rand, 2_000 + i, { requestId: `z-${i}` }))).join("\n") + "\n";
    appendFileSync(zeroLedger, zeroBatch, "utf8");
    const zeroAbort = new AbortController();
    await expect(
      refreshUsageIndex({
        configDir: zeroDir,
        signal: zeroAbort.signal,
        onProgress(position, end) {
          if (position >= Math.floor(end * 0.85) && position < end) zeroAbort.abort(new Error("zero-offset abort"));
        },
      }),
    ).rejects.toThrow("zero-offset abort");
    const zeroMidDb = openUsageIndexForRead(usageIndexPath(zeroDir));
    try {
      expect((zeroMidDb.query("SELECT COUNT(*) AS n FROM usage_rows").get() as { n: number }).n).toBeGreaterThan(0);
      expect(queryUsageHistoryRowById(zeroMidDb, "z-0")).toBeNull();
    } finally {
      zeroMidDb.close();
    }
    const zeroRecovered = await refreshUsageIndex({ configDir: zeroDir });
    expect(zeroRecovered.filterIndexedRows).toBe(650);
    expect(zeroRecovered.historyIndexedRows).toBe(650);
    const zeroPostDb = openUsageIndexForRead(usageIndexPath(zeroDir));
    try {
      expect(queryUsageHistoryRowById(zeroPostDb, "z-0")?.request_id).toBe("z-0");
    } finally {
      zeroPostDb.close();
    }
  });
});
