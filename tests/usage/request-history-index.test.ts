import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import { ManagementRequest } from "../helpers/management-auth";
import {
  appendUsageEntry,
  currentUsageLogRevision,
  normalizeUsageEntryForTest,
  persistedUsageLogIdentityMatches,
  reconcilePersistedUsageLogRevision,
  resetUsageReadCacheForTests,
  setPersistedLedgerIdentityPlatformForTests,
  usageLogPath,
  type PersistedUsageEntry,
} from "../../src/usage/log";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  persistedSourceIdentityMatches,
  queryRequestHistory,
  rebuildRequestHistoryIndex,
  requestHistoryDb,
  requestHistoryRowById,
  setRequestHistoryIntegrityOptionsForTests,
  sourceIdentityMatches,
  REQUEST_HISTORY_MAX_RECORD_BYTES,
  REQUEST_HISTORY_MAX_PAGE_SIZE,
  REQUEST_HISTORY_READ_CHUNK_BYTES,
} from "../../src/routing/history/indexer";
import { InvalidCursorError } from "../../src/routing/history/cursor";
import { metaValue, recordSourceMeta, resetAndCreateSchema, setMeta } from "../../src/routing/history/ingest";
import { HISTORY_DB_FILENAME, HISTORY_SCHEMA_VERSION } from "../../src/routing/history/schema";
import { NAME_REF_SQL } from "../../src/routing/history/names";
import { HISTORY_PAGE_ORDER, ROW_LOCATION_COLUMNS } from "../../src/routing/history/query-sql";
import { getConfigDir } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

function entry(
  requestId: string,
  timestamp: number,
  provider = "a",
  model = "m1",
  overrides: Partial<PersistedUsageEntry> = {},
): PersistedUsageEntry {
  return {
    requestId,
    timestamp,
    provider,
    model,
    status: 200,
    durationMs: 10,
    usageStatus: "reported",
    ...overrides,
  };
}

function seedRows(count: number, startTimestamp = 1000, provider = "a"): PersistedUsageEntry[] {
  const rows: PersistedUsageEntry[] = [];
  for (let index = 0; index < count; index++) {
    rows.push(entry(`req-${index}`, startTimestamp + index, provider, `m${index % 3}`));
  }
  return rows;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-history-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(async () => {
  setPersistedLedgerIdentityPlatformForTests(undefined);
  setRequestHistoryIntegrityOptionsForTests(undefined);
  closeRequestHistoryIndex();
  // Management/config reads may still own a Windows ACL child after the query ends.
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

function config(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "a",
    providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"] } },
  };
}

async function apiGet(path: string): Promise<Response> {
  const req = new ManagementRequest(`http://localhost${path}`, { method: "GET" });
  const response = await handleManagementAPI(req, new URL(req.url), config(), {
    refreshCodexCatalog: async () => {},
  });
  expect(response).not.toBeNull();
  return response!;
}

describe("request-history index (RI-02)", () => {
  test("classifier stages filter before lookahead and page sparse equal-time rows exactly once", async () => {
    appendUsageEntry(entry("first-stage1", 1000, "a", "m1", { classifierStage: "stage1" }));
    for (let index = 0; index < 130; index += 1) appendUsageEntry(entry(`ordinary-${index}`, 1000));
    appendUsageEntry(entry("stage2", 1000, "a", "m1", { classifierStage: "stage2" }));
    appendUsageEntry(entry("last-stage1", 1000, "a", "m1", { classifierStage: "stage1" }));
    appendUsageEntry(entry("other-provider", 1000, "b", "m1", { classifierStage: "stage1" }));
    for (const [classifierStage, expected] of [
      ["all", ["last-stage1", "stage2", "first-stage1"]],
      ["stage1", ["last-stage1", "first-stage1"]],
      ["stage2", ["stage2"]],
    ] as const) {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
        const page = await queryRequestHistory({ classifierStage, provider: "a", model: "m1", from: 1000, to: 1000 }, cursor, 1);
        expect(page.rows).toHaveLength(1);
        seen.push(page.rows[0]!.requestId);
        expect(page.hasMore).toBe(seen.length < expected.length);
        expect(page.nextCursor !== undefined).toBe(page.hasMore);
        cursor = page.nextCursor;
        if (!page.hasMore) break;
      }
      expect(seen).toEqual([...expected]);
    }
    const unfiltered = await queryRequestHistory({}, undefined, 100);
    expect(unfiltered.rows).toHaveLength(100);
    expect(unfiltered.hasMore).toBe(true);
    const remainder = await queryRequestHistory({}, unfiltered.nextCursor, 100);
    expect(remainder.rows).toHaveLength(34);
    expect(remainder.hasMore).toBe(false);
    expect(new Set([...unfiltered.rows, ...remainder.rows].map(row => row.requestId)).size).toBe(134);
    expect((await queryRequestHistory({ classifierStage: "all", provider: "missing" }, undefined, 1)).rows).toEqual([]);
    expect((await queryRequestHistory({ classifierStage: "stage2", from: 1001 }, undefined, 1)).rows).toEqual([]);
    appendUsageEntry(entry("appended-stage2", 1001, "a", "m1", { classifierStage: "stage2" }));
    expect((await queryRequestHistory({ classifierStage: "stage2" }, undefined, 1)).rows.map(row => row.requestId)).toEqual(["appended-stage2"]);
  });

  test("history API validates closed classifier selectors before index readiness", async () => {
    for (const selector of ["", "unknown", "STAGE1", "stage1&classifierStage=stage2", "all&classifierStage=all"]) {
      const response = await apiGet(`/api/request-history?classifierStage=${selector}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_classifier_stage" } });
      expect(existsSync(join(getConfigDir(), HISTORY_DB_FILENAME))).toBe(false);
    }
    appendUsageEntry(entry("ordinary", 1000));
    appendUsageEntry(entry("marked", 1000, "a", "m1", { classifierStage: "stage1" }));
    for (const [selector, expected] of [["all", ["marked"]], ["stage1", ["marked"]], ["stage2", []]] as const) {
      const response = await apiGet(`/api/request-history?classifierStage=${selector}&limit=1`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.entries.map((row: { requestId: string }) => row.requestId)).toEqual([...expected]);
      expect(body.classifierStage).toBe(selector);
      const empty = await apiGet(`/api/request-history?classifierStage=${selector}&provider=missing`);
      expect(await empty.json()).toMatchObject({ entries: [], classifierStage: selector });
    }
    for (const selector of ["all", "stage1", "stage2"] as const) {
      appendUsageEntry(entry(`next-${selector}-a`, 2000, "a", "m1", { classifierStage: selector === "all" ? "stage1" : selector }));
      appendUsageEntry(entry(`next-${selector}-b`, 2000, "a", "m1", { classifierStage: selector === "all" ? "stage2" : selector }));
      const firstResponse = await apiGet(`/api/request-history?classifierStage=${selector}&limit=1`);
      const page = await firstResponse.json();
      expect(page.classifierStage).toBe(selector);
      expect(page.hasMore).toBe(true);
      const nextResponse = await apiGet(`/api/request-history?classifierStage=${selector}&limit=1&cursor=${encodeURIComponent(page.nextCursor)}`);
      const nextPage = await nextResponse.json();
      expect(nextPage.classifierStage).toBe(selector);
      expect(nextPage.entries).toHaveLength(1);
    }
    const unfiltered = await apiGet("/api/request-history?limit=1");
    const first = await unfiltered.json();
    expect(first).not.toHaveProperty("classifierStage");
    const next = await apiGet(`/api/request-history?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
    expect(await next.json()).not.toHaveProperty("classifierStage");
  });

  test("SQLite source identities distinguish adjacent device and inode ids above 2^53", () => {
    appendUsageEntry(entry("exact-id", 1234, "a", "m1"));
    const revision = currentUsageLogRevision()!;
    const low = "9007199254740992";
    const high = "9007199254740993";
    expect(Number(low)).toBe(Number(high));
    const db = new Database(":memory:");
    try {
      resetAndCreateSchema(db);
      for (const field of ["dev", "ino"] as const) {
        const exact = { ...revision, [field]: high };
        recordSourceMeta(db, exact);
        expect(metaValue(db, `source_${field}`)).toBe(high);
        expect(sourceIdentityMatches(db, exact)).toBe(true);
        expect(sourceIdentityMatches(db, { ...exact, [field]: low })).toBe(false);
        // The old Number-based writer rounded the high id to its neighbour.
        setMeta(db, `source_${field}`, Number(high));
        expect(sourceIdentityMatches(db, exact)).toBe(false);
      }
    } finally {
      db.close();
    }
  });

  test("legacy rounded source metadata rebuilds once and then reuses the corrected index", async () => {
    appendUsageEntry(entry("legacy-id", 1234, "a", "m1"));
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();
    const dbFile = join(getConfigDir(), HISTORY_DB_FILENAME);
    let db = new Database(dbFile);
    try {
      setMeta(db, "source_ino", Number("9007199254740993"));
    } finally {
      db.close();
    }
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["legacy-id"]);
    expect(page.meta.lastError).toBe("rebuilt after identity/schema mismatch");
    closeRequestHistoryIndex();
    db = new Database(dbFile);
    try {
      const revision = currentUsageLogRevision()!;
      expect(metaValue(db, "source_dev")).toBe(revision.dev);
      expect(metaValue(db, "source_ino")).toBe(revision.ino);
      setMeta(db, "reuse_marker", "preserve");
    } finally {
      db.close();
    }
    expect((await queryRequestHistory({}, undefined, 10)).rows).toHaveLength(1);
    closeRequestHistoryIndex();
    db = new Database(dbFile);
    try {
      expect(metaValue(db, "reuse_marker")).toBe("preserve");
    } finally {
      db.close();
    }
  });

  test("missing database and empty history produce an empty page", async () => {
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.meta.indexedRows).toBe(0);
    expect(page.meta.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(existsSync(join(getConfigDir(), HISTORY_DB_FILENAME))).toBe(true);
  });

  test("indexes appended rows incrementally", async () => {
    for (const row of seedRows(5)) appendUsageEntry(row);
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(5);
    expect(page.meta.indexedRows).toBe(5);
    const offsetAfterInitial = page.meta.indexedOffset;
    expect(page.meta.lastError).not.toMatch(/identity changed/i);
    // New appends are picked up without a rebuild.
    appendUsageEntry(entry("req-late", 9000));
    const after = await queryRequestHistory({}, undefined, 10);
    expect(after.rows.length).toBe(6);
    expect(after.meta.indexedRows).toBe(6);
    expect(after.meta.indexedOffset).toBeGreaterThan(offsetAfterInitial);
    expect(after.meta.lastError).not.toMatch(/identity changed/i);
  });

  test("appended rows are ingested as a tail, never a full rebuild", async () => {
    for (const row of seedRows(5)) appendUsageEntry(row);
    const first = await queryRequestHistory({}, undefined, 10);
    expect(first.meta.indexedRows).toBe(5);
    // A subsequent append is ingested from the indexed offset and clears the
    // rebuild marker (routing-time health reads depend on this not re-parsing
    // the whole ledger synchronously).
    appendUsageEntry(entry("late-1", 7000));
    const second = await queryRequestHistory({}, undefined, 10);
    expect(second.meta.indexedRows).toBe(6);
    expect(second.meta.lastError).toBe("");
    appendUsageEntry(entry("late-2", 8000));
    const third = await queryRequestHistory({}, undefined, 10);
    expect(third.meta.indexedRows).toBe(7);
    expect(third.meta.lastError).toBe("");
  });

  test("rows missing mandatory columns are skipped, not rejected", async () => {
    for (const row of seedRows(3)) appendUsageEntry(row);
    const { appendFileSync } = await import("node:fs");
    const { usageLogPath } = await import("../../src/usage/log");
    // A complete row is indexable even with no usage details.
    appendFileSync(
      usageLogPath(),
      JSON.stringify({ requestId: "lean", timestamp: 9000, provider: "a", model: "m1", status: 200, durationMs: 5 }) + "\n",
      "utf-8",
    );
    // A row missing mandatory NOT NULL columns (model/status/durationMs) must
    // be skipped by the parser instead of throwing during the insert.
    appendFileSync(
      usageLogPath(),
      JSON.stringify({ requestId: "broken", timestamp: 9001, provider: "a" }) + "\n",
      "utf-8",
    );
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.some(row => row.requestId === "lean")).toBe(true);
    expect(page.rows.some(row => row.requestId === "broken")).toBe(false);
  });

  test("large history indexes fully and paginates without duplicates or misses", async () => {
    const rows = seedRows(1500, 10_000);
    // Exercise all 1,500 indexed rows and 15 pages without timing 1,500 filesystem opens.
    // This is byte-for-byte the append writer's normalization + JSON + LF representation;
    // the incremental-append cases above continue to exercise appendUsageEntry itself.
    writeFileSync(usageLogPath(), rows.map(row => `${JSON.stringify(normalizeUsageEntryForTest(row))}\n`).join(""), {
      encoding: "utf-8", mode: 0o600,
    });
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await queryRequestHistory({}, cursor, 100);
      for (const row of page.rows) {
        expect(seen.has(row.requestId)).toBe(false);
        seen.add(row.requestId);
      }
      pages += 1;
      cursor = page.nextCursor;
      expect(page.hasMore).toBe(cursor !== undefined);
      if (!page.hasMore) break;
    } while (pages < 100);
    expect(seen.size).toBe(1500);
    expect(pages).toBe(15);
  });

  test("corrupt database is repaired by a full rebuild without losing canonical rows", async () => {
    for (const row of seedRows(8)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();
    const dbFile = join(getConfigDir(), HISTORY_DB_FILENAME);
    writeFileSync(dbFile, "this is not a sqlite file at all");
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(8);
    expect(page.meta.lastError).toContain("rebuilt");
  });

  test("old schema version triggers a rebuild", async () => {
    for (const row of seedRows(4)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(getConfigDir(), HISTORY_DB_FILENAME));
    db.query("UPDATE schema_meta SET value = '999' WHERE key = 'schema_version'").run();
    db.close();
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(4);
    expect(page.meta.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
  });

  test("upgrading a version-one index reprojects long requested selectors from canonical JSONL", async () => {
    const selector = `policy/${"long-selector".repeat(20)}`;
    // Model a pre-encoding ledger and index: both originally carried the raw selector.
    appendFileSync(usageLogPath(), `${JSON.stringify(entry("legacy-selector", 1234, "a", "m1", { requestedModel: selector }))}\n`);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(getConfigDir(), HISTORY_DB_FILENAME));
    db.query("UPDATE history_names SET value = ? WHERE id = (SELECT requested_model_ref FROM history_rows WHERE request_id = 'legacy-selector')").run(selector);
    db.query("UPDATE schema_meta SET value = '1' WHERE key = 'schema_version'").run();
    db.close();

    const page = await queryRequestHistory({ requestedModel: selector }, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["legacy-selector"]);
    expect(page.meta.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(page.meta.lastError).toContain("rebuilt");
  });

  test("conversation lookups page raw, hashed and linked identities in one stable order", async () => {
    const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
    const raw = "fixture-chat";
    const link = `codex://threads/${raw}?hostId=fixture`;
    for (const [id, timestamp, key, provider] of [
      ["c", 100, digest(raw), "one"], ["b", 100, digest(link), "one"], ["a", 99, raw, "one"],
      ["other", 105, digest("another-chat"), "one"], ["filtered", 103, digest(raw), "two"],
      ["old", 88, digest(raw), "one"],
    ] as const) appendUsageEntry(entry(id, timestamp, provider, "model", { conversationId: key }));
    const search = (query: string, cursor?: string) =>
      queryRequestHistory({ conversationId: query, provider: "one", from: 90 }, cursor, 2);
    const first = await search(link);
    // Rows sharing a timestamp come in reverse ledger order.
    expect(first.rows.map(r => r.requestId)).toEqual(["b", "c"]);
    expect(first.hasMore).toBe(true);
    const last = await search(link, first.nextCursor);
    expect(last.rows.map(r => r.requestId)).toEqual(["a"]);
    expect(last.hasMore).toBe(false);
    expect((await search(raw)).rows.map(r => r.requestId)).toEqual(["c", "a"]);
    expect((await search(digest(raw))).rows.map(r => r.requestId)).toEqual(["c"]);
    expect((await search("missing")).rows).toEqual([]);
    const params = new URLSearchParams({ conversationId: link, provider: "one", from: "90", limit: "2" });
    const response = await apiGet(`/api/request-history?${params}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { entries: Array<{ requestId: string }>; nextCursor: string };
    expect(body.entries.map(row => row.requestId)).toEqual(["b", "c"]);
    expect(body.nextCursor).toBe(first.nextCursor!);
  });

  test("keeps digest-shaped original IDs and Claude session forms distinct", async () => {
    const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
    const raw = digest("other-session");
    appendUsageEntry(entry("literal", 10, "one", "model", { conversationId: raw }));
    appendUsageEntry(entry("hashed", 11, "one", "model", { conversationId: digest(raw) }));
    const metadata = { session: "example-session" };
    appendUsageEntry(entry("claude", 12, "one", "model", { conversationId: digest(JSON.stringify(metadata)) }));
    const lookup = async (conversationId: string) =>
      (await queryRequestHistory({ conversationId }, undefined, 10)).rows.map(row => row.requestId);
    expect(await lookup(raw)).toEqual(["hashed", "literal"]);
    expect(await lookup(JSON.stringify({ ...metadata, tk: "example-turn" }))).toEqual(["claude"]);
    expect(await lookup("")).toEqual([]);
  });

  test("every single-filter page reads its index in order without a sort (#9103)", async () => {
    // Equal timestamps check that ledger order still breaks ties across cursor pages.
    for (const [id, timestamp, key] of [["k1", 1000, "key-a"], ["k2", 2000, "key-b"], ["k3", 3000, "key-a"], ["k4", 3000, "key-a"], ["k5", 4000, "key-a"]] as const) {
      appendUsageEntry(entry(id, timestamp, "a", "m1", { apiKeyId: key, conversationId: `conv-${key}` }));
    }
    const first = await queryRequestHistory({ apiKeyId: "key-a", from: 1000, to: 4000 }, undefined, 2);
    expect(first.rows.map(row => row.requestId)).toEqual(["k5", "k4"]);
    const second = await queryRequestHistory({ apiKeyId: "key-a", from: 1000, to: 4000 }, first.nextCursor, 2);
    expect(second.rows.map(row => row.requestId)).toEqual(["k3", "k1"]);
    expect(second.hasMore).toBe(false);
    const querySpy = spyOn(Database.prototype, "query");
    let conversationSql: string | undefined;
    let byConversation;
    try {
      byConversation = await queryRequestHistory({ conversationId: "conv-key-a" }, undefined, 10);
      conversationSql = querySpy.mock.calls.map(([sql]) => sql)
        .find(sql => sql.includes("conversation_ref = ") && sql.includes("ORDER BY timestamp DESC"));
    } finally {
      querySpy.mockRestore();
    }
    expect(byConversation.rows.map(row => row.requestId)).toEqual(["k5", "k4", "k3", "k1"]);

    const db = new Database(join(getConfigDir(), HISTORY_DB_FILENAME), { readonly: true });
    try {
      expect(conversationSql).toBeDefined();
      const lookupPlan = db.query(`EXPLAIN QUERY PLAN ${conversationSql!}`).all(
        ...Array.from(conversationSql!.matchAll(/\?/g), () => 1),
      ) as Array<{ detail: string }>;
      expect(lookupPlan.some(row => row.detail.includes("idx_history_conversation"))).toBe(true);
      expect(lookupPlan.some(row => row.detail.includes("TEMP B-TREE"))).toBe(false);
      for (const [column, index] of [
        ["api_key_ref", "idx_history_api_key"], ["conversation_ref", "idx_history_conversation"], ["profile_ref", "idx_history_profile"],
        ["provider_ref", "idx_history_provider"], ["model_ref", "idx_history_model"], ["requested_model_ref", "idx_history_requested_model"],
      ]) {
        for (const extra of ["", " AND timestamp >= 0 AND timestamp <= 9999", " AND (timestamp < 3000 OR (timestamp = 3000 AND byte_offset < 400))"]) {
          const plan = (db.query(
            `EXPLAIN QUERY PLAN SELECT ${ROW_LOCATION_COLUMNS} FROM history_rows WHERE ${column} = ${NAME_REF_SQL}${extra} ${HISTORY_PAGE_ORDER} LIMIT ?`,
          ).all("x", 51) as Array<{ detail: string }>).map(row => row.detail).join("\n");
          expect(plan).toContain(`USING INDEX ${index} (${column}=?`);
          expect(plan).not.toContain("TEMP B-TREE");
        }
      }
    } finally {
      db.close();
    }
  });

  test("partial final JSONL line is skipped until it completes", async () => {
    for (const row of seedRows(3)) appendUsageEntry(row);
    const completeOffset = statSync(usageLogPath()).size;
    // Append a partial line without a trailing newline.
    appendFileSync(usageLogPath(), '{"requestId":"req-partial","timestamp":', "utf-8");
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(3);
    expect(page.meta.indexedRows).toBe(3);
    expect(page.meta.indexedOffset).toBe(completeOffset);
    // Completing the line makes it indexable on the next refresh.
    appendFileSync(usageLogPath(), '9999,"provider":"a","model":"m1","status":200,"durationMs":1,"usageStatus":"reported"}\n', "utf-8");
    const after = await queryRequestHistory({}, undefined, 10);
    expect(after.rows.length).toBe(4);
    expect(after.rows.filter(row => row.requestId === "req-partial")).toHaveLength(1);
    expect(after.meta.indexedOffset).toBe(statSync(usageLogPath()).size);
  });

  test("streaming refresh indexes a valid record that crosses a read chunk", async () => {
    const large = entry("chunk-spanning", 9998, "a", "m1", {
      apiKeyId: "x".repeat(REQUEST_HISTORY_READ_CHUNK_BYTES + 1024),
    });
    const line = `${JSON.stringify(large)}\n`;
    expect(Buffer.byteLength(line)).toBeGreaterThan(REQUEST_HISTORY_READ_CHUNK_BYTES);
    expect(Buffer.byteLength(line)).toBeLessThan(REQUEST_HISTORY_MAX_RECORD_BYTES);
    appendFileSync(usageLogPath(), line, "utf-8");

    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["chunk-spanning"]);
    expect(page.meta.indexedOffset).toBe(statSync(usageLogPath()).size);
  });

  test("streaming refresh skips an oversized record without changing the canonical log", async () => {
    const oversized = entry("oversized", 9998, "a", "m1", {
      apiKeyId: "x".repeat(REQUEST_HISTORY_MAX_RECORD_BYTES + 1),
    });
    const oversizedLine = `${JSON.stringify(oversized)}\n`;
    expect(Buffer.byteLength(oversizedLine)).toBeGreaterThan(REQUEST_HISTORY_MAX_RECORD_BYTES);
    appendFileSync(usageLogPath(), oversizedLine, "utf-8");
    appendUsageEntry(entry("after-oversized", 9999));
    const canonical = readFileSync(usageLogPath());

    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["after-oversized"]);
    expect(page.meta.indexedRows).toBe(1);
    expect(page.meta.indexedOffset).toBe(canonical.byteLength);
    expect(readFileSync(usageLogPath())).toEqual(canonical);
  });

  test("duplicate replay is ignored", async () => {
    for (let index = 0; index < 3; index++) appendUsageEntry(entry(`dup-${index}`, 1000 + index));
    // Re-append the same request ids (as if the file were replayed).
    for (let index = 0; index < 3; index++) appendUsageEntry(entry(`dup-${index}`, 1000 + index));
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(3);
    expect(page.meta.indexedRows).toBe(3);
  });

  test("JSONL truncation triggers a rebuild that mirrors the truncated ledger", async () => {
    for (const row of seedRows(10)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    const { usageLogPath } = await import("../../src/usage/log");
    truncateSync(usageLogPath(), 0);
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(0);
    expect(page.meta.indexedRows).toBe(0);
  });

  test("JSONL replacement (new file identity) rebuilds from the new ledger", async () => {
    for (const row of seedRows(5, 500)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    const { usageLogPath } = await import("../../src/usage/log");
    // Replace the file wholesale (new inode on most platforms).
    rmSync(usageLogPath(), { force: true });
    for (const row of seedRows(7, 7000, "b")) appendUsageEntry(row);
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(7);
    expect(page.rows.every(row => row.provider === "b")).toBe(true);
  });

  test("filters: provider, model, status, conversationId, surface, date range", async () => {
    appendUsageEntry(entry("f1", 1000, "a", "m1", { conversationId: "conv-1", surface: "claude" }));
    appendUsageEntry(entry("f2", 2000, "b", "m2", { status: 429, conversationId: "conv-2" }));
    appendUsageEntry(entry("f3", 3000, "a", "m2", { surface: "grok" }));
    const byProvider = await queryRequestHistory({ provider: "a" }, undefined, 10);
    expect(byProvider.rows.map(row => row.requestId).sort()).toEqual(["f1", "f3"]);
    const byStatus = await queryRequestHistory({ status: 429 }, undefined, 10);
    expect(byStatus.rows.map(row => row.requestId)).toEqual(["f2"]);
    const byConversation = await queryRequestHistory({ conversationId: "conv-1" }, undefined, 10);
    expect(byConversation.rows.map(row => row.requestId)).toEqual(["f1"]);
    const bySurface = await queryRequestHistory({ surface: "grok" }, undefined, 10);
    expect(bySurface.rows.map(row => row.requestId)).toEqual(["f3"]);
    const byRange = await queryRequestHistory({ from: 1500, to: 2500 }, undefined, 10);
    expect(byRange.rows.map(row => row.requestId)).toEqual(["f2"]);
  });

  test("requestedModel filter matches the encoded form of over-long selectors", async () => {
    // Two valid selectors sharing the first 130 chars must stay distinguishable:
    // the persisted form is prefix + digest, and the filter encodes identically.
    const sharedPrefix = `a/${"m".repeat(200)}`;
    const selectorA = `${sharedPrefix}-alpha`;
    const selectorB = `${sharedPrefix}-omega`;
    appendUsageEntry(entry("sel-a", 1000, "a", "m1", { requestedModel: selectorA }));
    appendUsageEntry(entry("sel-b", 2000, "a", "m1", { requestedModel: selectorB }));

    const pageA = await queryRequestHistory({ requestedModel: selectorA }, undefined, 10);
    expect(pageA.rows.map(row => row.requestId)).toEqual(["sel-a"]);
    const pageB = await queryRequestHistory({ requestedModel: selectorB }, undefined, 10);
    expect(pageB.rows.map(row => row.requestId)).toEqual(["sel-b"]);

    // Rows surface the bounded persisted form; filtering by that displayed value
    // round-trips because the encoding is idempotent.
    const persistedA = pageA.rows[0]!.requestedModel!;
    expect(persistedA).not.toBe(selectorA);
    expect(persistedA.length).toBeLessThanOrEqual(130);
    const roundTrip = await queryRequestHistory({ requestedModel: persistedA }, undefined, 10);
    expect(roundTrip.rows.map(row => row.requestId)).toEqual(["sel-a"]);

    // Documented limit of an idempotent encoding: a literal selector equal to another selector's
    // persisted form shares that persisted identity, so the exact filter returns both rows.
    appendUsageEntry(entry("sel-literal", 3000, "a", "m1", { requestedModel: persistedA }));
    const aliased = await queryRequestHistory({ requestedModel: persistedA }, undefined, 10);
    expect(aliased.rows.map(row => row.requestId).sort()).toEqual(["sel-a", "sel-literal"]);
  });

  test("history keeps alpha search distinct from an unclassified request with the same model", async () => {
    appendUsageEntry(entry("older", 1000, "a", "m1", { usageStatus: "unreported" }));
    appendUsageEntry(entry("search", 2000, "a", "m1", { usageStatus: "unreported", requestKind: "alpha_search" }));
    const page = await apiGet("/api/request-history?model=m1");
    expect(page.status).toBe(200);
    const { entries } = await page.json() as { entries: Record<string, unknown>[] };
    expect(entries.map(row => row.requestId)).toEqual(["search", "older"]);
    const expected = {
      requestKind: "alpha_search", model: "m1", usageStatus: "unreported",
      displayMetrics: { cost: { kind: "unavailable", reason: "usage_missing" } },
    };
    expect(entries[0]).toMatchObject(expected);
    expect(entries[0]).not.toHaveProperty("totalTokens");
    expect(entries[1]).not.toHaveProperty("requestKind");
    const detail = await apiGet("/api/request-history/search");
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject(expected);
  });

  test("row-by-id returns the canonical entry and unknown ids 404 through the API", async () => {
    appendUsageEntry(entry("target-id", 1234));
    const row = await requestHistoryRowById("target-id");
    expect(row?.requestId).toBe("target-id");
    expect(await requestHistoryRowById("missing")).toBeNull();

    const found = await apiGet("/api/request-history/target-id");
    expect(found.status).toBe(200);
    const body = await found.json() as { requestId?: string };
    expect(body.requestId).toBe("target-id");

    const missing = await apiGet("/api/request-history/missing");
    expect(missing.status).toBe(404);

    const malformed = await apiGet("/api/request-history/%");
    expect(malformed.status).toBe(404);
  });

  test("API list endpoint returns entries, cursor, hasMore and index status", async () => {
    for (const row of seedRows(5)) appendUsageEntry(row);
    const response = await apiGet("/api/request-history?limit=2");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      entries: Array<{ requestId?: string }>;
      nextCursor?: string;
      hasMore: boolean;
      index: { schemaVersion: number; indexedRows: number; indexedOffset: number; sourceSize: number };
    };
    expect(body.entries.length).toBe(2);
    expect(body.hasMore).toBe(true);
    expect(typeof body.nextCursor).toBe("string");
    expect(body.index.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(body.index.indexedRows).toBe(5);
    expect(body.index.sourceSize).toBe(statSync(usageLogPath()).size);
    expect(body.index.indexedOffset).toBe(body.index.sourceSize);
  });

  test("API index offset stops at the last newline until the tail is terminated", async () => {
    const prefix = JSON.stringify(entry("first", 1000, "a", "모델")) + "\n";
    const tail = JSON.stringify(entry("second", 2000));
    writeFileSync(usageLogPath(), prefix + tail);
    const partial = await apiGet("/api/request-history");
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({
      index: { indexedRows: 1, indexedOffset: Buffer.byteLength(prefix), sourceSize: Buffer.byteLength(prefix + tail) },
    });

    appendFileSync(usageLogPath(), "\n");
    const complete = await apiGet("/api/request-history");
    expect(complete.status).toBe(200);
    const size = Buffer.byteLength(prefix + tail + "\n");
    expect(await complete.json()).toMatchObject({
      index: { indexedRows: 2, indexedOffset: size, sourceSize: size },
    });
  });

  test("invalid cursor returns 400 invalid_cursor; invalid limit returns 400", async () => {
    for (const row of seedRows(3)) appendUsageEntry(row);
    const badCursor = await apiGet("/api/request-history?cursor=not-a-cursor");
    expect(badCursor.status).toBe(400);
    const badCursorBody = await badCursor.json() as { error?: { code?: string } };
    expect(badCursorBody.error?.code).toBe("invalid_cursor");

    const badLimit = await apiGet("/api/request-history?limit=9999");
    expect(badLimit.status).toBe(400);
    const badLimitBody = await badLimit.json() as { error?: { code?: string } };
    expect(badLimitBody.error?.code).toBe("invalid_limit");

    const badStatus = await apiGet("/api/request-history?status=42");
    expect(badStatus.status).toBe(400);
    const badStatusText = await apiGet("/api/request-history?status=abc");
    expect(badStatusText.status).toBe(400);
    const badStatusTextBody = await badStatusText.json() as { error?: { code?: string } };
    expect(badStatusTextBody.error?.code).toBe("invalid_status");

    const badFrom = await apiGet("/api/request-history?from=abc");
    expect(badFrom.status).toBe(400);

    const badRange = await apiGet("/api/request-history?from=2000&to=1000");
    expect(badRange.status).toBe(400);
    const badRangeBody = await badRange.json() as { error?: { code?: string } };
    expect(badRangeBody.error?.code).toBe("invalid_range");

    await expect(queryRequestHistory({}, "garbage-cursor", 10)).rejects.toBeInstanceOf(InvalidCursorError);
  });

  test("page size is bounded at the indexer level", async () => {
    for (const row of seedRows(120)) appendUsageEntry(row);
    const page = await queryRequestHistory({}, undefined, 9999);
    expect(page.rows.length).toBe(REQUEST_HISTORY_MAX_PAGE_SIZE);
    expect(page.hasMore).toBe(true);
  });

  test("index rebuild equivalence: rebuilt rows match the ledger exactly", async () => {
    const rows = seedRows(25, 42);
    for (const row of rows) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    const canonicalIds = rows.map(row => row.requestId).sort();
    const rebuilt = await rebuildRequestHistoryIndex();
    expect(rebuilt.indexedRows).toBe(25);
    const page = await queryRequestHistory({}, undefined, 100);
    expect(page.rows.map(row => row.requestId).sort()).toEqual(canonicalIds);
  });

  test("cursor stays stable while appends arrive between pages", async () => {
    for (const row of seedRows(6, 1000)) appendUsageEntry(row);
    const first = await queryRequestHistory({}, undefined, 3);
    // New rows with HIGHER timestamps must not shift the keyset window.
    for (const row of seedRows(3, 9000)) appendUsageEntry(row);
    const second = await queryRequestHistory({}, first.nextCursor, 3);
    const ids = [...first.rows, ...second.rows].map(row => row.requestId);
    expect(ids).toEqual(["req-5", "req-4", "req-3", "req-2", "req-1", "req-0"]);
    expect(second.hasMore).toBe(false);
  });

  test("persisted ledger identity tolerates macOS/APFS reboot device drift while staying strict elsewhere", () => {
    appendUsageEntry(entry("apfs-id", 1234, "a", "m1"));
    const revision = currentUsageLogRevision()!;
    const drifted = { ...revision, dev: String(BigInt(revision.dev) + 1n) };

    expect(persistedUsageLogIdentityMatches(drifted, revision, "darwin")).toBe(true);
    expect(persistedUsageLogIdentityMatches({ ...drifted, dev: "" }, revision, "darwin")).toBe(false);
    expect(persistedUsageLogIdentityMatches({ ...drifted, ino: String(BigInt(revision.ino) + 1n) }, revision, "darwin")).toBe(false);
    expect(persistedUsageLogIdentityMatches({ ...drifted, ino: "0" }, { ...revision, ino: "0" }, "darwin")).toBe(false);
    expect(persistedUsageLogIdentityMatches({ ...drifted, birthtimeMs: 0 }, { ...revision, birthtimeMs: 0 }, "darwin")).toBe(false);
    expect(persistedUsageLogIdentityMatches({ ...revision, birthtimeMs: 0 }, { ...revision, birthtimeMs: 0 }, "darwin")).toBe(true);
    expect(persistedUsageLogIdentityMatches({ ...drifted, birthtimeMs: revision.birthtimeMs + 1 }, revision, "darwin")).toBe(false);
    expect(persistedUsageLogIdentityMatches({ ...drifted, path: `${revision.path}.other` }, revision, "darwin")).toBe(false);
    expect(persistedUsageLogIdentityMatches(drifted, revision, "linux")).toBe(false);
    expect(persistedUsageLogIdentityMatches(drifted, revision, "win32")).toBe(false);

    expect(reconcilePersistedUsageLogRevision(drifted, revision, "darwin")?.dev).toBe(revision.dev);
    expect(reconcilePersistedUsageLogRevision(drifted, revision, "linux")?.dev).toBe(drifted.dev);

    const db = new Database(":memory:");
    try {
      resetAndCreateSchema(db);
      recordSourceMeta(db, drifted);
      expect(sourceIdentityMatches(db, revision)).toBe(false);
      expect(persistedSourceIdentityMatches(db, revision, "darwin")).toBe(true);
      expect(persistedSourceIdentityMatches(db, revision, "linux")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("reuses and reconciles routing-history.sqlite across macOS/APFS device drift without rebuilding", async () => {
    for (const row of seedRows(4, 1000)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();

    const dbFile = join(getConfigDir(), HISTORY_DB_FILENAME);
    const live = currentUsageLogRevision()!;
    const driftedDev = String(BigInt(live.dev) + 7n);
    let db = new Database(dbFile);
    try {
      setMeta(db, "source_dev", driftedDev);
      setMeta(db, "reuse_marker", "preserve-apfs");
    } finally {
      db.close();
    }

    setPersistedLedgerIdentityPlatformForTests("darwin");
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["req-3", "req-2", "req-1", "req-0"]);
    expect((await requestHistoryRowById("req-2"))?.timestamp).toBe(1002);
    closeRequestHistoryIndex();

    db = new Database(dbFile);
    try {
      expect(metaValue(db, "reuse_marker")).toBe("preserve-apfs");
      expect(metaValue(db, "source_dev")).toBe(live.dev);
    } finally {
      db.close();
    }
  });

  test("tails new rows after macOS/APFS device drift without rebuilding existing rows", async () => {
    for (const row of seedRows(3, 1000)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();

    const dbFile = join(getConfigDir(), HISTORY_DB_FILENAME);
    const live = currentUsageLogRevision()!;
    let db = new Database(dbFile);
    try {
      setMeta(db, "source_dev", String(BigInt(live.dev) + 9n));
      setMeta(db, "reuse_marker", "preserve-apfs-tail");
    } finally {
      db.close();
    }
    appendUsageEntry(entry("req-3", 1003));
    appendUsageEntry(entry("req-4", 1004));

    setPersistedLedgerIdentityPlatformForTests("darwin");
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["req-4", "req-3", "req-2", "req-1", "req-0"]);
    closeRequestHistoryIndex();

    db = new Database(dbFile);
    try {
      expect(metaValue(db, "reuse_marker")).toBe("preserve-apfs-tail");
      expect(metaValue(db, "source_dev")).toBe(live.dev);
    } finally {
      db.close();
    }
  });

  test("rebuilds on startup when macOS/APFS device drift accompanies modified boundary row content", async () => {
    for (const row of seedRows(3, 1000)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();

    const dbFile = join(getConfigDir(), HISTORY_DB_FILENAME);
    const live = currentUsageLogRevision()!;
    let db = new Database(dbFile);
    try {
      setMeta(db, "source_dev", String(BigInt(live.dev) + 11n));
      setMeta(db, "reuse_marker", "must-rebuild");
    } finally {
      db.close();
    }
    const rewritten = readFileSync(usageLogPath(), "utf8").replace('"provider":"a"', '"provider":"z"');
    writeFileSync(usageLogPath(), rewritten);

    setPersistedLedgerIdentityPlatformForTests("darwin");
    const opened = await openRequestHistoryIndex();
    expect(opened.lastError).toBe("rebuilt after identity/schema mismatch");
    expect(metaValue(requestHistoryDb(), "reuse_marker")).toBeNull();
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.find(row => row.requestId === "req-0")?.provider).toBe("z");
    closeRequestHistoryIndex();
  });

  test("rebuilds if the ledger identity changes between drift validation and refresh completion", async () => {
    for (const row of seedRows(3, 1000)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();

    const dbFile = join(getConfigDir(), HISTORY_DB_FILENAME);
    const live = currentUsageLogRevision()!;
    const db = new Database(dbFile);
    try {
      setMeta(db, "source_dev", String(BigInt(live.dev) + 13n));
      setMeta(db, "reuse_marker", "must-not-serve-stale");
    } finally {
      db.close();
    }

    let checks = 0;
    let swapped = false;
    setRequestHistoryIntegrityOptionsForTests({
      createJob: () => ({
        check: async () => { checks += 1; return true; },
        dispose: async () => {},
        afterExit: async cleanup => { cleanup(); },
      }),
      now: () => {
        // After the background integrity check succeeds, swap usage.jsonl to a different file of
        // equal or greater length right before ensureSchemaAndIdentity returns ready.
        if (checks >= 1 && !swapped) {
          swapped = true;
          const replacement = [
            entry("new-0", 2000, "b", "m9"),
            entry("new-1", 2001, "b", "m9"),
            entry("new-2", 2002, "b", "m9"),
            entry("new-3", 2003, "b", "m9"),
          ].map(row => JSON.stringify(row)).join("\n") + "\n";
          writeFileSync(`${usageLogPath()}.next`, replacement);
          renameSync(`${usageLogPath()}.next`, usageLogPath());
        }
        return 10_000;
      },
    });

    setPersistedLedgerIdentityPlatformForTests("darwin");
    const opened = await openRequestHistoryIndex();
    expect(swapped).toBe(true);
    expect(opened.lastError).toBe("rebuilt after identity/schema mismatch");
    expect(metaValue(requestHistoryDb(), "reuse_marker")).toBeNull();
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["new-3", "new-2", "new-1", "new-0"]);
  });

  test("still rebuilds on persisted device drift on non-darwin platforms", async () => {
    for (const row of seedRows(2, 1000)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();

    const dbFile = join(getConfigDir(), HISTORY_DB_FILENAME);
    const live = currentUsageLogRevision()!;
    let db = new Database(dbFile);
    try {
      setMeta(db, "source_dev", String(BigInt(live.dev) + 5n));
      setMeta(db, "reuse_marker", "linux-must-rebuild");
    } finally {
      db.close();
    }

    setPersistedLedgerIdentityPlatformForTests("linux");
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["req-1", "req-0"]);
    expect(page.meta.lastError).toBe("rebuilt after identity/schema mismatch");
    closeRequestHistoryIndex();

    db = new Database(dbFile);
    try {
      expect(metaValue(db, "reuse_marker")).toBeNull();
      expect(metaValue(db, "source_dev")).toBe(live.dev);
    } finally {
      db.close();
    }
  });
});
