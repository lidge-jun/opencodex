import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LINK_OPERATION_STORE_ID,
  LINK_RECORD_STORE_ID,
  LINK_TOMBSTONE_STORE_ID,
  LinkDaoError,
  LinkDaoRevisionConflictError,
  OCX_SCHEMA_TABLES,
  OcxDaoSecretError,
  OcxDbReadOnlyError,
  createOcxRemoteLinkDao,
  ocxDbPathForHome,
  openOcxDb,
  verifyOcxDb,
  type OcxDbHandle,
} from "../../src/index";
import {
  operationsJournalPath,
  readOperationsJournal,
  writeOperationsJournal,
  type LinkOperation,
} from "../../src/link/operations-journal";
import { linkStorePath } from "../../src/link/paths";
import { readLinkStore, writeLinkStore, type LinkRecord } from "../../src/link/store";
import {
  LinkTombstoneLimitError,
  LinkTombstoneStoreError,
  MAX_TOMBSTONES,
  readTombstones,
  recordTombstone as recordLegacyTombstone,
  tombstonesPath,
  type LinkTombstone,
} from "../../src/link/tombstones";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let homeDir = "";
let handles: OcxDbHandle[] = [];

function openHandle(readOnly = false): OcxDbHandle {
  const handle = openOcxDb({ path: ocxDbPathForHome(homeDir), readOnly, appVersion: "2.100.0" });
  handles.push(handle);
  return handle;
}

function makeLink(id = "lnk_0123456789abcdef", overrides: Partial<LinkRecord> = {}): LinkRecord {
  return {
    id,
    alias: "devbox",
    direction: "hub-initiated",
    hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwx1234567890",
    tunnelPort: 41234,
    apiKeyId: "link-key-01",
    createdAt: "2027-01-02T09:00:00.000Z",
    remotePlatform: "posix",
    ...overrides,
  };
}

function makeEnrollOp(operationId = "op-enroll-1", overrides: Partial<LinkOperation> = {}): LinkOperation {
  return {
    operationId,
    kind: "enroll",
    alias: "devbox",
    digest: "a".repeat(64),
    createdAt: "2027-01-02T09:00:00.000Z",
    updatedAt: "2027-01-02T09:01:00.000Z",
    state: "committed",
    reserved: {
      linkId: "lnk_0123456789abcdef",
      apiKeyId: "link-key-01",
      tunnelPort: 41234,
    },
    effects: [
      { effect: "plant", phase: "intent", at: "2027-01-02T09:00:01.000Z" },
      { effect: "plant", phase: "done", at: "2027-01-02T09:00:05.000Z" },
      { effect: "key_issued", phase: "intent", at: "2027-01-02T09:00:06.000Z" },
      { effect: "key_issued", phase: "done", at: "2027-01-02T09:00:07.000Z" },
      { effect: "link_recorded", phase: "intent", at: "2027-01-02T09:00:08.000Z" },
      { effect: "link_recorded", phase: "done", at: "2027-01-02T09:00:09.000Z" },
    ],
    finishedAt: "2027-01-02T09:01:00.000Z",
    ...overrides,
  };
}

function makeRevokeOp(operationId = "op-revoke-1", linkId = "lnk_0123456789abcdef"): LinkOperation {
  return {
    operationId,
    kind: "revoke",
    alias: "devbox",
    digest: "b".repeat(64),
    createdAt: "2027-01-02T10:00:00.000Z",
    updatedAt: "2027-01-02T10:00:30.000Z",
    state: "committed",
    linkId,
    effects: [
      { effect: "remote_cleanup", phase: "intent", at: "2027-01-02T10:00:01.000Z" },
      { effect: "remote_cleanup", phase: "done", at: "2027-01-02T10:00:10.000Z" },
      { effect: "key_revoked", phase: "intent", at: "2027-01-02T10:00:11.000Z" },
      { effect: "key_revoked", phase: "done", at: "2027-01-02T10:00:12.000Z" },
      { effect: "record_removed", phase: "intent", at: "2027-01-02T10:00:13.000Z" },
      { effect: "record_removed", phase: "done", at: "2027-01-02T10:00:14.000Z" },
    ],
    receipt: { purged: true, linkId },
    finishedAt: "2027-01-02T10:00:30.000Z",
  };
}

function makeTombstone(linkId = "lnk_fedcba9876543210", overrides: Partial<LinkTombstone> = {}): LinkTombstone {
  return {
    linkId,
    alias: "ephemeral-box",
    hostKeyFingerprint: "SHA256:zyxwvutsrqponmlkjihgfedcba123456",
    remotePlatform: "posix",
    revokedAt: "2027-01-02T12:00:00.000Z",
    attempt: "0123456789abcdef",
    ext: { futureTag: "preserve-me", counts: [1, 2, 3], nested: { ok: true } },
    ...overrides,
  };
}

beforeEach(() => {
  homeDir = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-remote-link-")));
  handles = [];
});

afterEach(() => {
  for (const handle of handles) handle.close();
  handles = [];
  if (homeDir) removeTreeWithRetry(homeDir);
});

describe("ocx.db P10-27 Remote Link DAO", () => {
  test("stays on schema 1 STRICT tables with legacy phase by default", () => {
    const handle = openHandle();
    const dao = createOcxRemoteLinkDao(handle);
    expect(dao.getPhases()).toEqual({
      linkRecordPhase: "legacy",
      linkOperationPhase: "legacy",
      linkTombstonePhase: "legacy",
    });

    dao.setListenerPort(49152, { updatedAtMs: 1_700_000_000_000.2 });
    dao.putLink(makeLink(), { updatedAtMs: 1_700_000_000_001.4 });
    dao.putOperation(makeEnrollOp(), { updatedAtMs: 1_700_000_000_002.6 });
    dao.recordTombstone(makeTombstone(), { updatedAtMs: 1_700_000_000_003.8 });

    expect(dao.getPhases()).toEqual({
      linkRecordPhase: "legacy",
      linkOperationPhase: "legacy",
      linkTombstonePhase: "legacy",
    });
    const verify = verifyOcxDb(handle);
    expect(verify.ok).toBe(true);
    expect(verify.tables).toEqual([...OCX_SCHEMA_TABLES]);
    expect(verify.strictTables).toEqual([...OCX_SCHEMA_TABLES]);
  });

  test("manages link_record revisions, optimistic locking, lease uniqueness, and ref-only api_key_id", () => {
    const handle = openHandle();
    const dao = createOcxRemoteLinkDao(handle);

    const v1 = dao.putLink(makeLink(), { expectedRevision: 0, updatedAtMs: 1_700_000_000_100.3 });
    expect(v1.revision).toBe(1);
    expect(v1.apiKeyId).toBe("link-key-01");
    expect(v1.updatedAtMs).toBe(1_700_000_000_101);

    const v2 = dao.putLink(makeLink("lnk_0123456789abcdef", { routes: ["devbox", "relay-a"] }), { expectedRevision: 1 });
    expect(v2.revision).toBe(2);
    expect(dao.getLink("lnk_0123456789abcdef")?.body.routes).toEqual(["devbox", "relay-a"]);

    expect(() => dao.putLink(makeLink("lnk_0123456789abcdef", { tunnelPort: 41235 }), { expectedRevision: 1 })).toThrow(LinkDaoRevisionConflictError);
    expect(dao.getLink("lnk_0123456789abcdef")?.revision).toBe(2);

    const leaseLink1 = makeLink("lnk_1111111111111111", {
      alias: "inst-alpha",
      direction: "client-initiated",
      hostKeyFingerprint: null,
      remotePlatform: undefined,
      childKind: "ephemeral",
      lease: { instanceId: "inst-alpha", generation: 1, expiresAt: "2027-01-03T00:00:00.000Z", keyFingerprint: "a".repeat(64) },
    });
    const leaseLink2 = makeLink("lnk_2222222222222222", {
      alias: "inst-alpha",
      direction: "client-initiated",
      hostKeyFingerprint: null,
      remotePlatform: undefined,
      childKind: "ephemeral",
      lease: { instanceId: "inst-alpha", generation: 2, expiresAt: "2027-01-03T00:00:00.000Z", keyFingerprint: "b".repeat(64) },
    });
    dao.putLink(leaseLink1);
    expect(() => dao.putLink(leaseLink2)).toThrow(LinkDaoError);

    expect(() => dao.putLink(makeLink("lnk_3333333333333333", { apiKeyId: ["ocx", "sk", "fixture", "value999"].join("_") }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putLink(makeLink("lnk_3333333333333333", { apiKeyId: ["ocx", "data", "a".repeat(40)].join("_") }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putLink(makeLink("lnk_3333333333333333", { apiKeyId: ["ocx", "admin", "b".repeat(40)].join("_") }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putLink(makeLink("lnk_3333333333333333", { apiKeyId: ["sk", "proj", "fixture", "1234567890abcdef"].join("-") }))).toThrow(OcxDaoSecretError);
    expect(() => dao.putLink({ ...makeLink("lnk_3333333333333333"), apiKey: "raw-secret" } as unknown as LinkRecord)).toThrow(OcxDaoSecretError);
    expect(() => dao.putLink(makeLink("lnk_3333333333333333"), { expectedRevision: -1 })).toThrow(RangeError);
    expect(() => dao.putLink(makeLink("lnk_3333333333333333"), { expectedRevision: 1.5 })).toThrow(RangeError);
    expect(dao.getLink("__meta__")).toBeNull();
    expect(dao.deleteLink("__meta__")).toBe(false);
    expect(() => dao.setListenerPort(70000)).toThrow(LinkDaoError);
  });

  test("preserves link_operation effects intent/done order verbatim and rejects secret values", () => {
    const handle = openHandle();
    const dao = createOcxRemoteLinkDao(handle);

    const enroll = makeEnrollOp("op-seq-1");
    const revoke = makeRevokeOp("op-seq-2");
    dao.putOperation(enroll);
    dao.putOperation(revoke);

    const storedEnroll = dao.getOperation("op-seq-1");
    expect(storedEnroll?.body.effects).toEqual(enroll.effects);
    expect(dao.listOperations().map(op => op.operationId)).toEqual(["op-seq-1", "op-seq-2"]);

    expect(() =>
      dao.putOperation(
        makeEnrollOp("op-secret-key", {
          reserved: { linkId: "lnk_0123456789abcdef", apiKeyId: ["ocx", "key", "fixture", "12345678"].join("_"), tunnelPort: 41234 },
        }),
      ),
    ).toThrow(OcxDaoSecretError);
    expect(dao.getOperation("op-secret-key")).toBeNull();
  });

  test("preserves link_tombstone ext verbatim, enforces revoked_at_ms integer ceiling, cap, and lifecycle", () => {
    const handle = openHandle();
    const dao = createOcxRemoteLinkDao(handle);

    const link = makeLink("lnk_aaaaaaaaaaaaaaaa");
    dao.putLink(link);
    const tomb = makeTombstone("lnk_aaaaaaaaaaaaaaaa", {
      revokedAt: "2027-01-02T12:34:56.789Z",
      ext: { custom: "keep-verbatim", nested: { arr: [1, "x"] } },
    });

    const first = dao.recordTombstone(tomb);
    expect(first.outcome).toBe("recorded");
    expect(first.row.revokedAtMs).toBe(Date.parse("2027-01-02T12:34:56.789Z"));
    expect(first.row.body.ext).toEqual({ custom: "keep-verbatim", nested: { arr: [1, "x"] } });

    const second = dao.recordTombstone(makeTombstone("lnk_aaaaaaaaaaaaaaaa", { attempt: "ffffffffffffffff" }));
    expect(second.outcome).toBe("kept");
    expect(second.row.body.attempt).toBe("0123456789abcdef");

    expect(dao.forgetTombstone("lnk_aaaaaaaaaaaaaaaa")).toBe("link_present");
    expect(dao.removeOwnTombstone(makeTombstone("lnk_aaaaaaaaaaaaaaaa", { attempt: "ffffffffffffffff" }))).toBe(false);
    expect(dao.removeOwnTombstone(tomb)).toBe(true);
    expect(dao.getTombstone("lnk_aaaaaaaaaaaaaaaa")).toBeNull();

    dao.recordTombstone(tomb);
    dao.deleteLink("lnk_aaaaaaaaaaaaaaaa");
    expect(dao.forgetTombstone("lnk_aaaaaaaaaaaaaaaa")).toBe("forgotten");
    expect(dao.forgetTombstone("lnk_aaaaaaaaaaaaaaaa")).toBe("not_found");

    expect(() =>
      dao.recordTombstone(makeTombstone("lnk_bbbbbbbbbbbbbbbb", { ext: { apiKey: "secret-leaked" } })),
    ).toThrow(OcxDaoSecretError);
    expect(() =>
      dao.recordTombstone(makeTombstone("lnk_bbbbbbbbbbbbbbbb", {
        ext: { wrapped: { toJSON: () => ({ apiKey: ["sk", "proj", "fixture", "1234567890abcdef"].join("-") }) } },
      })),
    ).toThrow(OcxDaoSecretError);
    expect(() =>
      dao.recordTombstone(makeTombstone("lnk_bbbbbbbbbbbbbbbb", {
        ext: JSON.parse("{\"__proto__\":{\"polluted\":true}}") as Record<string, unknown>,
      })),
    ).toThrow(TypeError);
    expect(() =>
      dao.recordTombstone(makeTombstone("lnk_bbbbbbbbbbbbbbbb", { ext: { note: ["-----BEGIN ", "OPENSSH PRIVATE KEY-----\nabc"].join("") } })),
    ).toThrow(OcxDaoSecretError);

    for (let i = 0; i < MAX_TOMBSTONES; i += 1) {
      const id = `lnk_${i.toString(16).padStart(16, "0")}`;
      dao.recordTombstone(makeTombstone(id, { ext: undefined }));
    }
    expect(() => dao.recordTombstone(makeTombstone("lnk_ffffffffffffffff", { ext: undefined }))).toThrow(LinkTombstoneLimitError);
  });

  test("round-trips legacy links.json, operations.json, and tombstones.json byte-compatibly", () => {
    const linkZ = makeLink("lnk_ffffffff00000002", { alias: "zeta", tunnelPort: 41240, apiKeyId: "key-z" });
    const linkA = makeLink("lnk_0000000000000001", { alias: "alpha", tunnelPort: 41241, apiKeyId: "key-a", routes: ["alpha", "relay"] });
    writeLinkStore(linkStorePath(homeDir), { version: 1, listenerPort: 50123, links: [linkZ, linkA] });

    const op2 = makeRevokeOp("op-z-2", linkZ.id);
    const op1 = makeEnrollOp("op-a-1");
    writeOperationsJournal(operationsJournalPath(homeDir), { version: 1, operations: [op2, op1] });

    const tombB = makeTombstone("lnk_bbbbbbbb00000002", { alias: "box-b", ext: { z: 1, a: [true, "keep"] } });
    const tombA = makeTombstone("lnk_aaaaaaaa00000001", { alias: "box-a", ext: undefined });
    recordLegacyTombstone(tombB, tombstonesPath(homeDir));
    recordLegacyTombstone(tombA, tombstonesPath(homeDir));

    const origLinksBytes = readFileSync(linkStorePath(homeDir), "utf8");
    const origOpsBytes = readFileSync(operationsJournalPath(homeDir), "utf8");
    const origTombsBytes = readFileSync(tombstonesPath(homeDir), "utf8");

    const handle = openHandle();
    const dao = createOcxRemoteLinkDao(handle);

    const before = dao.shadowCompare(homeDir, { recordConflicts: true, nowUnixMs: 1_700_000_100_000.5 });
    expect(before.inSync).toBe(false);
    expect(before.diffs.some(d => d.kind === "meta_mismatch")).toBe(true);
    expect(before.diffs.filter(d => d.kind === "missing_in_sqlite").length).toBe(6);

    const rec1 = dao.reconcileFromLegacy(homeDir, { nowUnixMs: 1_700_000_200_000.2 });
    expect(rec1.linksWritten).toBe(2);
    expect(rec1.operationsWritten).toBe(2);
    expect(rec1.tombstonesWritten).toBe(2);

    const exported = dao.exportLegacy();
    expect(exported.linksJson).toBe(origLinksBytes);
    expect(exported.operationsJson).toBe(origOpsBytes);
    expect(exported.tombstonesJson).toBe(origTombsBytes);

    const after = dao.shadowCompare(homeDir);
    expect(after.inSync).toBe(true);
    expect(after.diffs).toEqual([]);
    expect(after.legacyLinksSha256).toBe(after.sqliteLinksSha256);
    expect(after.legacyOperationsSha256).toBe(after.sqliteOperationsSha256);
    expect(after.legacyTombstonesSha256).toBe(after.sqliteTombstonesSha256);

    dao.reconcileFromLegacy(homeDir, { nowUnixMs: 1_700_000_250_000 });
    expect(dao.getLink(linkZ.id)?.revision).toBe(1);

    const outHome = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-link-export-")));
    try {
      dao.writeLegacyFiles(outHome);
      expect(readFileSync(linkStorePath(outHome), "utf8")).toBe(origLinksBytes);
      expect(readFileSync(operationsJournalPath(outHome), "utf8")).toBe(origOpsBytes);
      expect(readFileSync(tombstonesPath(outHome), "utf8")).toBe(origTombsBytes);
      expect(readLinkStore(linkStorePath(outHome))).toEqual(exported.linkStore);
      expect(readOperationsJournal(operationsJournalPath(outHome))).toEqual(exported.operationsJournal);
      expect(readTombstones(tombstonesPath(outHome))).toEqual(exported.tombstoneStore);
    } finally {
      removeTreeWithRetry(outHome);
    }

    const phases = handle.db
      .query<{ store_id: string; phase: string }, []>("SELECT store_id, phase FROM store_state ORDER BY store_id ASC")
      .all();
    expect(phases).toEqual([
      { store_id: LINK_OPERATION_STORE_ID, phase: "legacy" },
      { store_id: LINK_RECORD_STORE_ID, phase: "legacy" },
      { store_id: LINK_TOMBSTONE_STORE_ID, phase: "legacy" },
    ]);
  });

  test("preserves atomic crash boundaries on corrupt files, mid-transaction faults, symlinks, and read-only handles", () => {
    const handle = openHandle();
    const dao = createOcxRemoteLinkDao(handle);
    dao.setListenerPort(49200);
    dao.putLink(makeLink("lnk_00000000000000aa", { alias: "steady" }));
    const baselineExport = dao.exportLegacy();

    writeLinkStore(linkStorePath(homeDir), { version: 1, listenerPort: 55555, links: [makeLink("lnk_00000000000000bb", { alias: "newbox" })] });
    writeFileSync(tombstonesPath(homeDir), "{\"version\":1,\"tombstones\":[{\"linkId\":\"lnk_truncated", "utf8");
    expect(() => dao.reconcileFromLegacy(homeDir)).toThrow(LinkTombstoneStoreError);
    expect(dao.exportLegacy().linksJson).toBe(baselineExport.linksJson);
    expect(dao.getListenerPort()).toBe(49200);

    recordLegacyTombstone(makeTombstone("lnk_00000000000000cc"), tombstonesPath(homeDir).replace("tombstones.json", "tmp.json"));
    writeFileSync(tombstonesPath(homeDir), JSON.stringify({ version: 1, tombstones: [makeTombstone("lnk_00000000000000cc")] }), "utf8");
    handle.db.exec(`
      CREATE TEMP TRIGGER fail_on_tombstone_write
      BEFORE INSERT ON state_doc
      WHEN NEW.store_id = 'link_tombstone'
      BEGIN
        SELECT RAISE(ABORT, 'simulated crash mid-reconcile');
      END;
    `);
    expect(() => dao.reconcileFromLegacy(homeDir)).toThrow(/simulated crash mid-reconcile/);
    handle.db.exec("DROP TRIGGER temp.fail_on_tombstone_write;");
    expect(dao.exportLegacy().linksJson).toBe(baselineExport.linksJson);
    expect(dao.listTombstones()).toEqual([]);

    const symHome = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-link-sym-")));
    try {
      mkdirSync(join(symHome, "link"), { recursive: true });
      const outside = join(symHome, "outside.json");
      writeFileSync(outside, "victim-must-survive", "utf8");
      symlinkSync(outside, linkStorePath(symHome));
      expect(() => dao.shadowCompare(symHome)).toThrow();
      expect(() => dao.writeLegacyFiles(symHome)).toThrow();
      expect(readFileSync(outside, "utf8")).toBe("victim-must-survive");

      const symDirHome = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-link-symdir-")));
      const extDir = realpathSync(mkdtempSync(join(tmpdir(), "ocx-dao-link-extdir-")));
      try {
        symlinkSync(extDir, join(symDirHome, "link"));
        expect(() => dao.shadowCompare(symDirHome)).toThrow();
        expect(() => dao.writeLegacyFiles(symDirHome)).toThrow();
      } finally {
        removeTreeWithRetry(symDirHome);
        removeTreeWithRetry(extDir);
      }
    } finally {
      removeTreeWithRetry(symHome);
    }

    handle.close();
    const ro = openHandle(true);
    const roDao = createOcxRemoteLinkDao(ro);
    expect(roDao.getLink("lnk_00000000000000aa")?.alias).toBe("steady");
    expect(() => roDao.putLink(makeLink("lnk_00000000000000dd"))).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.deleteLink("__meta__")).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.deleteOperation("__meta__")).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.removeTombstone("__meta__")).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.removeOwnTombstone(makeTombstone("lnk_00000000000000aa", { attempt: undefined }))).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.forgetTombstone("__meta__")).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.putOperation(makeEnrollOp())).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.recordTombstone(makeTombstone())).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.reconcileFromLegacy(homeDir)).toThrow(OcxDbReadOnlyError);
    expect(() => roDao.shadowCompare(homeDir, { recordConflicts: true })).toThrow(OcxDbReadOnlyError);
  });
});
