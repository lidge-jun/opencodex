import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_INTEGRATION_ROOT,
  INTEGRATION_OPERATION_STORE_ID,
  INTEGRATION_RECORD_STORE_ID,
  IntegrationDaoError,
  OCX_SCHEMA_TABLES,
  OcxDaoSecretError,
  OcxDbReadOnlyError,
  createOcxIntegrationsDao,
  normalizeIntegrationRoot,
  ocxDbPathForHome,
  openOcxDb,
  verifyOcxDb,
  type IntegrationJournalBody,
  type IntegrationOwnershipBody,
  type IntegrationTombstoneBody,
  type OcxDbHandle,
} from "../../src/index";
import {
  appendOperation as appendLegacyOperation,
  appendTombstone as appendLegacyTombstone,
  findCommittedOperation as findLegacyCommittedOperation,
  findOperation as findLegacyOperation,
  hasOperationRow as hasLegacyOperationRow,
  listOperations as listLegacyOperations,
} from "../../src/integrations/journal";
import {
  readRecords as readLegacyRecords,
  readRecordsStrict as readLegacyRecordsStrict,
  writeRecord as writeLegacyRecord,
} from "../../src/integrations/ownership";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let homeDir = "";
let handles: OcxDbHandle[] = [];

function openHandle(readOnly = false): OcxDbHandle {
  const handle = openOcxDb({ path: ocxDbPathForHome(homeDir), readOnly, appVersion: "2.100.0" });
  handles.push(handle);
  return handle;
}

function makeRecord(overrides: Partial<IntegrationOwnershipBody> & Record<string, unknown> = {}): IntegrationOwnershipBody {
  return {
    clientId: "pi",
    configPath: "/tmp/client/pi.json",
    fileFingerprint: "0123456789abcdef",
    blockFingerprint: "fedcba9876543210",
    fragmentPaths: [["providers", "opencodex"]],
    appliedAt: "2027-01-02T10:00:00.000Z",
    opId: "op-1",
    ...overrides,
  } as IntegrationOwnershipBody;
}

function makeEntry(overrides: Partial<IntegrationJournalBody> & Record<string, unknown> = {}): IntegrationJournalBody {
  return {
    opId: "op-1",
    clientId: "pi",
    kind: "apply",
    at: "2027-01-02T10:00:00.000Z",
    configPath: "/tmp/client/pi.json",
    snapshot: { kind: "stored", relPath: "snapshots/pi/op-1" },
    resultFingerprint: "0123456789abcdef",
    resultAbsent: false,
    priorRecord: null,
    ...overrides,
  } as IntegrationJournalBody;
}

function makeTombstone(opId: string, extras: Record<string, unknown> = {}): IntegrationTombstoneBody {
  return {
    tombstone: opId,
    at: "2027-01-02T11:00:00.000Z",
    by: "management-ui",
    ...extras,
  };
}

beforeEach(() => {
  homeDir = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-integrations-")));
  handles = [];
});

afterEach(() => {
  for (const handle of handles) handle.close();
  handles = [];
  if (homeDir) removeTreeWithRetry(homeDir);
});

describe("ocx.db P10-26 Client Integrations DAO", () => {
  test("stays on schema 1 STRICT tables with legacy phase by default", () => {
    const handle = openHandle();
    const dao = createOcxIntegrationsDao(handle);
    expect(dao.getPhases()).toEqual({ recordPhase: "legacy", operationPhase: "legacy" });

    dao.putRecord(DEFAULT_INTEGRATION_ROOT, makeRecord(), { updatedAtMs: 1_700_000_000_000.25 });
    dao.appendOperation(DEFAULT_INTEGRATION_ROOT, makeEntry(), { updatedAtMs: 1_700_000_000_001.75 });

    expect(dao.getPhases()).toEqual({ recordPhase: "legacy", operationPhase: "legacy" });
    const verify = verifyOcxDb(handle);
    expect(verify.ok).toBe(true);
    expect(verify.tables).toEqual([...OCX_SCHEMA_TABLES]);
    expect(verify.strictTables).toEqual([...OCX_SCHEMA_TABLES]);
  });

  test("isolates PKs across default root and integrations/aside-profiles/<id> roots", () => {
    const handle = openHandle();
    const dao = createOcxIntegrationsDao(handle);

    const rRoot = dao.putRecord("integrations", makeRecord({ clientId: "aside", configPath: "/tmp/aside/root.json", opId: "op-shared" }));
    const r0 = dao.putRecord("integrations/aside-profiles/0", makeRecord({ clientId: "aside", configPath: "/tmp/aside/p0.json", opId: "op-shared" }));
    const r1 = dao.putRecord("integrations/aside-profiles/1", makeRecord({ clientId: "aside", configPath: "/tmp/aside/p1.json", opId: "op-shared" }));
    const r10 = dao.putRecord("integrations\\aside-profiles\\10\\", makeRecord({ clientId: "aside", configPath: "/tmp/aside/p10.json", opId: "op-shared" }));

    expect(rRoot.root).toBe("integrations");
    expect(r0.root).toBe("integrations/aside-profiles/0");
    expect(r10.root).toBe("integrations/aside-profiles/10");
    expect(dao.listRecords("integrations").map(r => r.body.configPath)).toEqual(["/tmp/aside/root.json"]);
    expect(dao.listRecords("integrations/aside-profiles/1").map(r => r.body.configPath)).toEqual(["/tmp/aside/p1.json"]);
    expect(dao.listRecords("integrations/aside-profiles/10").map(r => r.body.configPath)).toEqual(["/tmp/aside/p10.json"]);
    expect(dao.listRecords().length).toBe(4);

    dao.appendOperation("integrations", makeEntry({ opId: "op-shared", clientId: "aside", configPath: "/tmp/aside/root.json" }));
    dao.appendOperation("integrations/aside-profiles/0", makeEntry({ opId: "op-shared", clientId: "aside", configPath: "/tmp/aside/p0.json" }));
    expect(dao.getOperation("integrations", "op-shared")?.body.configPath).toBe("/tmp/aside/root.json");
    expect(dao.getOperation("integrations/aside-profiles/0", "op-shared")?.body.configPath).toBe("/tmp/aside/p0.json");

    expect(dao.deleteRecord("integrations/aside-profiles/0", "aside")).toBe(true);
    expect(dao.getRecord("integrations/aside-profiles/0", "aside")).toBeNull();
    expect(dao.getRecord("integrations", "aside")?.body.configPath).toBe("/tmp/aside/root.json");
    expect(r1.generation).toBe(1);

    for (const bad of ["", "/integrations", "../integrations", "integrations/aside-profiles/-1", "integrations/aside-profiles/01", "integrations/aside-profiles/abc", "integrations/other", "integrations\0"]) {
      expect(() => normalizeIntegrationRoot(bad)).toThrow(IntegrationDaoError);
    }
  });

  test("preserves unknown fields verbatim and applies integer ceiling for STRICT columns", () => {
    const handle = openHandle();
    const dao = createOcxIntegrationsDao(handle);

    const record = makeRecord({
      futureFlag: true,
      nestedUnknown: { version: 3, labels: ["a", "b"] },
      modelNames: "alias",
    });
    const storedRec = dao.putRecord("integrations", record, { updatedAtMs: 1_700_000_000_123.1 });
    expect(storedRec.updatedAtMs).toBe(1_700_000_000_124);
    expect(dao.getRecord("integrations", "pi")?.body.futureFlag).toBe(true);
    expect(dao.getRecord("integrations", "pi")?.body.nestedUnknown).toEqual({ version: 3, labels: ["a", "b"] });

    const entry = makeEntry({
      opId: "op-future",
      unknownOpMeta: { origin: "future-cli", flags: [1, 2] },
      snapshot: { kind: "stored", relPath: "snapshots/pi/op-future", futureSnapHint: "v2" } as unknown as IntegrationJournalBody["snapshot"],
    });
    const storedOp = dao.appendOperation("integrations", entry, { updatedAtMs: 1_700_000_000_500.9 });
    expect(storedOp.updatedAtMs).toBe(1_700_000_000_501);
    expect(storedOp.seq).toBe(1);
    expect(storedOp.body.unknownOpMeta).toEqual({ origin: "future-cli", flags: [1, 2] });
    expect((storedOp.body.snapshot as Record<string, unknown>).futureSnapHint).toBe("v2");

    const retired = dao.retireOperation("integrations", makeTombstone("op-future", { reasonCode: "operator_cleanup", extra: [42] }), {
      updatedAtMs: 1_700_000_000_999.4,
    });
    expect(retired?.phase).toBe("retired");
    expect(retired?.updatedAtMs).toBe(1_700_000_001_000);
    expect(retired?.retiredJson?.reasonCode).toBe("operator_cleanup");
    expect(retired?.retiredJson?.extra).toEqual([42]);

    expect(() => dao.putRecord("integrations", makeRecord(), { updatedAtMs: -1 })).toThrow(RangeError);
    expect(() => dao.putRecord("integrations", makeRecord(), { updatedAtMs: -0.5 })).toThrow(RangeError);
    expect(Object.is(dao.putRecord("integrations", makeRecord(), { updatedAtMs: 0 }).updatedAtMs, 0)).toBe(true);
    expect(() => dao.putRecord("integrations", makeRecord(), { updatedAtMs: Number.NaN })).toThrow(RangeError);
    expect(() => dao.putRecord("integrations", makeRecord(), { updatedAtMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => dao.putRecord("integrations", makeRecord(), { updatedAtMs: Number.MAX_SAFE_INTEGER + 10 })).toThrow(RangeError);
    expect(() => dao.appendOperation("integrations", makeEntry({ opId: "op-bad-seq" }), { seq: 1.5 })).toThrow(RangeError);
    expect(() => dao.appendOperation("integrations", makeEntry({ opId: "op-zero-seq" }), { seq: 0 })).toThrow(RangeError);
    expect(() => dao.listOperations("integrations", { limit: -1 })).toThrow(RangeError);
    expect(() => dao.putRecord("integrations", makeRecord({ fragmentPaths: [[]] as unknown as IntegrationOwnershipBody["fragmentPaths"] }))).toThrow(IntegrationDaoError);
    for (const badId of ["__proto__", "constructor", "prototype"]) {
      expect(() => dao.putRecord("integrations", makeRecord({ clientId: badId }))).toThrow(IntegrationDaoError);
      expect(() => dao.appendOperation("integrations", makeEntry({ opId: badId }))).toThrow(IntegrationDaoError);
    }
  });

  test("enforces zero secret leakage and snapshot path-only contract", () => {
    const handle = openHandle();
    const dao = createOcxIntegrationsDao(handle);

    expect(() => dao.putRecord("integrations", makeRecord({ apiKey: "plain-value" }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putRecord("integrations", makeRecord({ secretKey: "x", oauthToken: "y" }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putRecord("integrations", makeRecord({ passphrase: "p", signingKey: "s" }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putRecord("integrations", makeRecord({ nested: { refresh_token: "rt-123" } }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putRecord("integrations", makeRecord({ note: ["Bearer ", "fixture", "token", "value", "0123456789"].join("") }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putRecord("integrations", makeRecord({ note: ["ocx", "admin", "A".repeat(40)].join("_") }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putRecord("integrations", makeRecord({ note: ["ocx", "session", "b".repeat(40)].join("_") }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putRecord("integrations", makeRecord({ pem: ["-----BEGIN ", "PRIVATE KEY-----\nMIIE\n-----END ", "PRIVATE KEY-----"].join("") }))).toThrow(OcxDaoSecretError);

    expect(() =>
      dao.appendOperation(
        "integrations",
        makeEntry({
          opId: "op-inline-snap",
          snapshot: { kind: "stored", relPath: "snapshots/pi/op-inline-snap", text: "{\"apiKey\":\"leaked\"}" } as unknown as IntegrationJournalBody["snapshot"],
        }),
      ),
    ).toThrow(OcxDaoSecretError);
    expect(() =>
      dao.appendOperation(
        "integrations",
        makeEntry({
          opId: "op-nested-snap",
          snapshot: { kind: "stored", relPath: "snapshots/pi/op-nested-snap", nested: { TEXT: "hidden" } } as unknown as IntegrationJournalBody["snapshot"],
        }),
      ),
    ).toThrow(OcxDaoSecretError);
    expect(() => dao.appendOperation("integrations", makeEntry({ opId: "op-before", Before: "file-contents" }))).toThrow(OcxDaoSecretError);
    expect(() => dao.appendOperation("integrations", makeEntry({ opId: "op-next-text", next_text: "file-contents" }))).toThrow(OcxDaoSecretError);
    expect(() =>
      dao.appendOperation(
        "integrations",
        makeEntry({ opId: "op-escape", snapshot: { kind: "stored", relPath: "snapshots/../../etc/passwd" } }),
      ),
    ).toThrow(IntegrationDaoError);
    expect(() =>
      dao.appendOperation(
        "integrations",
        makeEntry({ opId: "op-dotdot", snapshot: { kind: "stored", relPath: "snapshots/pi/../kilo/op-1" } }),
      ),
    ).toThrow(IntegrationDaoError);
    expect(() =>
      dao.appendOperation(
        "integrations",
        makeEntry({ opId: "op-dir-only", snapshot: { kind: "stored", relPath: "snapshots/" } }),
      ),
    ).toThrow(IntegrationDaoError);
    expect(() =>
      dao.appendOperation(
        "integrations",
        makeEntry({ opId: "op-abs", snapshot: { kind: "stored", relPath: "/etc/passwd" } }),
      ),
    ).toThrow(IntegrationDaoError);

    dao.appendOperation("integrations", makeEntry({ opId: "op-safe" }));
    expect(() =>
      dao.retireOperation("integrations", makeTombstone("op-safe", { authorization: ["Bearer ", "fixture", "auth", "0123456789abcdef"].join("") })),
    ).toThrow(OcxDaoSecretError);
    expect(dao.getOperation("integrations", "op-safe")?.phase).toBe("committed");
  });

  test("preserves seq, retirement semantics, and legacy records.json/journal.jsonl parity", () => {
    const handle = openHandle();
    const dao = createOcxIntegrationsDao(handle);

    const rec = makeRecord({ clientId: "pi", opId: "op-2", customMeta: "kept" });
    dao.putRecord("integrations", rec);
    const op1 = dao.appendOperation("integrations", makeEntry({ opId: "op-1", at: "2027-01-02T10:00:00.000Z", customField: "v1" }), { seq: 10 });
    const op2 = dao.appendOperation("integrations", makeEntry({ opId: "op-2", at: "2027-01-02T10:05:00.000Z", snapshot: { kind: "none" } }), { seq: 20 });
    const op3 = dao.appendOperation("integrations", makeEntry({ opId: "op-3", clientId: "kilo", at: "2027-01-02T10:10:00.000Z", snapshot: { kind: "expired" } }));
    expect([op1.seq, op2.seq, op3.seq]).toEqual([10, 20, 21]);
    expect(() => dao.appendOperation("integrations", makeEntry({ opId: "op-dup-seq" }), { seq: 20 })).toThrow(IntegrationDaoError);
    expect(() => dao.appendOperation("integrations", makeEntry({ opId: "op-1" }), { seq: 99 })).toThrow(IntegrationDaoError);

    dao.retireOperation("integrations", makeTombstone("op-1", { ticket: "clean-1" }));
    expect(dao.findOperation("integrations", "op-1")).toBeNull();
    expect(dao.findCommittedOperation("integrations", "op-1")?.opId).toBe("op-1");
    expect(dao.hasOperationRow("integrations", "op-1")).toBe(true);
    expect(dao.listOperations("integrations").map(op => op.opId)).toEqual(["op-3", "op-2"]);
    expect(dao.listOperations("integrations", { clientId: "pi" }).map(op => op.opId)).toEqual(["op-2"]);
    expect(dao.listOperations("integrations", { includeRetired: true }).map(op => op.opId)).toEqual(["op-3", "op-2", "op-1"]);

    const exportedHome = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-int-export-")));
    try {
      dao.writeLegacyFiles(exportedHome);
      const legDir = join(exportedHome, "integrations");
      expect(readLegacyRecords(legDir).pi).toEqual(rec);
      expect(readLegacyRecordsStrict(legDir).pi).toEqual(rec);
      expect(listLegacyOperations(undefined, 50, legDir).map(row => row.opId)).toEqual(["op-3", "op-2"]);
      expect(findLegacyOperation("op-1", legDir)).toBeNull();
      expect(findLegacyCommittedOperation("op-1", legDir)?.opId).toBe("op-1");
      expect(hasLegacyOperationRow("op-1", legDir)).toBe(true);
      expect(dao.shadowCompare(exportedHome).inSync).toBe(true);
    } finally {
      removeTreeWithRetry(exportedHome);
    }
  });

  test("shadowCompare, store_conflict recording, torn JSONL handling, and reconcileFromLegacy", () => {
    const rootDir = join(homeDir, "integrations");
    const profileDir = join(homeDir, "integrations", "aside-profiles", "2");
    writeLegacyRecord(makeRecord({ clientId: "pi", opId: "op-a" }), rootDir);
    appendLegacyOperation(makeEntry({ opId: "op-a", clientId: "pi" }), rootDir);
    appendLegacyOperation(makeEntry({ opId: "op-b", clientId: "pi", at: "2027-01-02T10:02:00.000Z" }), rootDir);
    appendLegacyTombstone(makeTombstone("op-a"), rootDir);
    appendFileSync(join(rootDir, "journal.jsonl"), "\n{\"opId\":\"torn-crash-line", "utf8");

    writeLegacyRecord(makeRecord({ clientId: "aside", configPath: "/tmp/aside/2.json", opId: "op-p2" }), profileDir);
    appendLegacyOperation(makeEntry({ opId: "op-p2", clientId: "aside", configPath: "/tmp/aside/2.json", snapshot: { kind: "stored", relPath: "snapshots/aside/op-p2" } }), profileDir);

    const handle = openHandle();
    const dao = createOcxIntegrationsDao(handle);

    const before = dao.shadowCompare(homeDir, { recordConflicts: true, nowUnixMs: 1_700_000_010_000.4 });
    expect(before.inSync).toBe(false);
    expect(before.tornLegacyLines).toBe(1);
    expect(before.roots).toEqual(["integrations", "integrations/aside-profiles/2"]);
    expect(before.diffs.length).toBe(5);

    const conflictCount = handle.db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM store_conflict WHERE status = 'open'").get()?.cnt;
    expect(conflictCount).toBe(5);
    expect(dao.getPhases()).toEqual({ recordPhase: "legacy", operationPhase: "legacy" });

    const reconciled = dao.reconcileFromLegacy(homeDir, { nowUnixMs: 1_700_000_020_000.8 });
    expect(reconciled.recordsWritten).toBe(2);
    expect(reconciled.operationsWritten).toBe(3);
    expect(reconciled.operationsRetired).toBe(1);
    expect(reconciled.tornLegacyLines).toBe(1);

    const after = dao.shadowCompare(homeDir);
    expect(after.inSync).toBe(true);
    expect(after.diffs).toEqual([]);
    expect(dao.getOperation("integrations", "op-a")?.phase).toBe("retired");
    expect(dao.getOperation("integrations", "op-b")?.seq).toBe(2);
    expect(dao.getRecord("integrations/aside-profiles/2", "aside")?.body.configPath).toBe("/tmp/aside/2.json");

    const storeRows = handle.db
      .query<{ store_id: string; phase: string; legacy_sha256: string; sqlite_sha256: string }, []>(
        "SELECT store_id, phase, legacy_sha256, sqlite_sha256 FROM store_state ORDER BY store_id ASC",
      )
      .all();
    expect(storeRows).toEqual([
      { store_id: INTEGRATION_OPERATION_STORE_ID, phase: "legacy", legacy_sha256: reconciled.operationsSha256, sqlite_sha256: reconciled.operationsSha256 },
      { store_id: INTEGRATION_RECORD_STORE_ID, phase: "legacy", legacy_sha256: reconciled.recordsSha256, sqlite_sha256: reconciled.recordsSha256 },
    ]);
  });

  test("fails closed on read-only handles, corrupt records.json, and symlinked legacy files", () => {
    const rw = openHandle();
    const rwDao = createOcxIntegrationsDao(rw);
    rwDao.putRecord("integrations", makeRecord());
    rw.close();

    const ro = openHandle(true);
    const roDao = createOcxIntegrationsDao(ro);
    expect(roDao.getRecord("integrations", "pi")?.clientId).toBe("pi");
    expect(() => roDao.putRecord("integrations", makeRecord({ clientId: "kilo" }))).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.appendOperation("integrations", makeEntry())).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.reconcileFromLegacy(homeDir)).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.shadowCompare(homeDir, { recordConflicts: true })).toThrow(OcxDbReadOnlyError);
    ro.close();

    const rw2 = openHandle();
    const dao2 = createOcxIntegrationsDao(rw2);
    writeLegacyRecord(makeRecord(), join(homeDir, "integrations"));
    const fullDigestBefore = dao2.reconcileFromLegacy(homeDir).recordsSha256;
    dao2.putRecord("integrations/aside-profiles/0", makeRecord({ clientId: "aside", configPath: "/tmp/a0.json" }));
    dao2.reconcileFromLegacy(homeDir, { roots: ["integrations"] });
    const storedDigest = rw2.db.query<{ sqlite_sha256: string | null }, [string]>("SELECT sqlite_sha256 FROM store_state WHERE store_id = ?1").get(INTEGRATION_RECORD_STORE_ID)?.sqlite_sha256;
    expect(storedDigest).toBe(fullDigestBefore);

    mkdirSync(join(homeDir, "integrations"), { recursive: true });
    writeFileSync(join(homeDir, "integrations", "journal.jsonl"), `${JSON.stringify({ unexpected: true })}\n`, "utf8");
    expect(() => dao2.shadowCompare(homeDir)).toThrow(IntegrationDaoError);
    writeFileSync(join(homeDir, "integrations", "journal.jsonl"), `${JSON.stringify(makeTombstone("op-missing"))}\n`, "utf8");
    const orphanReport = dao2.shadowCompare(homeDir);
    expect(orphanReport.orphanLegacyTombstones).toBe(1);
    expect(orphanReport.diffs.some(d => d.kind === "orphan_tombstone")).toBe(true);

    writeFileSync(join(homeDir, "integrations", "records.json"), "{not-valid-json", "utf8");
    expect(() => dao2.reconcileFromLegacy(homeDir)).toThrow();
    expect(dao2.getRecord("integrations", "pi")?.clientId).toBe("pi");

    const target = join(homeDir, "outside.json");
    writeFileSync(target, "keep-untouched", "utf8");
    const symHome = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-int-sym-")));
    try {
      mkdirSync(join(symHome, "integrations", "aside-profiles"), { recursive: true });
      symlinkSync(target, join(symHome, "integrations", "records.json"));
      expect(() => dao2.shadowCompare(symHome)).toThrow();
      expect(() => dao2.writeLegacyFiles(symHome, { roots: ["integrations"] })).toThrow();
      expect(readFileSync(target, "utf8")).toBe("keep-untouched");

      const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-int-extdir-")));
      try {
        symlinkSync(outsideDir, join(symHome, "integrations", "aside-profiles", "9"));
        expect(() => dao2.shadowCompare(symHome, { roots: ["integrations/aside-profiles/9"] })).toThrow();
        expect(() => dao2.writeLegacyFiles(symHome, { roots: ["integrations/aside-profiles/9"] })).toThrow();
      } finally {
        removeTreeWithRetry(outsideDir);
      }
    } finally {
      removeTreeWithRetry(symHome);
    }
    expect(readFileSync(target, "utf8")).toBe("keep-untouched");
  });
});
