import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OcxDbBackupError,
  OcxStorePhaseError,
  OcxStoreSecretRefusalError,
  createVerifiedOcxDbBackup,
  enqueueMirrorWrite,
  exportLegacyForVersion,
  flushMirrorOutbox,
  getActiveMirrorOutboxOnDb,
  getStateDocOnDb,
  getStoreFileOnDb,
  getStoreState,
  listOpenConflictsOnDb,
  ocxDbBackupDirForHome,
  ocxDbConflictsDirForHome,
  ocxDbPathForHome,
  openOcxDb,
  reconcileStore,
  restoreBackup,
  setStorePhase,
  withWriteTransaction,
} from "../../src/index";
import { buildUpdateContract } from "../../scripts/update-contract";
import { readStateManifest, writeStateManifest } from "../../src/state/manifest";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-db-outbox-")));
});

afterEach(() => {
  if (home) removeTreeWithRetry(home);
});

describe("ocx.db store phase machine and secret boundary", () => {
  test("defaults untracked stores to legacy, enforces allowed transitions, and refuses credential stores", () => {
    const dbPath = ocxDbPathForHome(home);
    const handle = openOcxDb({ path: dbPath, homeId: "home-phase-01" });
    try {
      expect(getStoreState(handle, "companion-settings")).toBeNull();

      expect(() => setStorePhase(handle, "companion-settings", "db_only")).toThrow(OcxStorePhaseError);
      expect(() => setStorePhase(handle, "auth", "shadow")).toThrow(OcxStoreSecretRefusalError);
      expect(() => setStorePhase(handle, "codex-accounts", "shadow")).toThrow(OcxStoreSecretRefusalError);
      expect(() => setStorePhase(handle, "admin-api-token", "shadow")).toThrow(OcxStoreSecretRefusalError);
      expect(() =>
        enqueueMirrorWrite(handle, {
          storeId: "auth",
          relPath: "auth.json",
          pendingBody: "{}",
        }),
      ).toThrow(OcxStoreSecretRefusalError);

      const s1 = setStorePhase(handle, "companion-settings", "shadow");
      expect(s1.previousPhase).toBe("legacy");
      expect(s1.state.phase).toBe("shadow");
      expect(s1.state.dbPhase).toBe("shadow");

      const s2 = setStorePhase(handle, "companion-settings", "db");
      expect(s2.previousPhase).toBe("shadow");
      expect(s2.state.phase).toBe("db");
      expect(s2.state.dbPhase).toBe("sqlite_primary");

      const s3 = setStorePhase(handle, "companion-settings", "db_only");
      expect(s3.previousPhase).toBe("db");
      expect(s3.state.phase).toBe("db_only");
      expect(s3.state.dbPhase).toBe("sqlite_only");

      expect(() => setStorePhase(handle, "companion-settings", "legacy")).toThrow(OcxStorePhaseError);

      const s4 = setStorePhase(handle, "companion-settings", "db");
      expect(s4.state.phase).toBe("db");
      const s5 = setStorePhase(handle, "companion-settings", "legacy");
      expect(s5.state.phase).toBe("legacy");
      expect(s5.state.generation).toBe(5);
    } finally {
      handle.close();
    }
  });
});

describe("ocx.db crash-safe outbox and reconcile protocol", () => {
  test("distinguishes self-interrupted mirror write from external edit with zero self-merge loops", () => {
    const dbPath = ocxDbPathForHome(home);
    const handle = openOcxDb({ path: dbPath });
    try {
      setStorePhase(handle, "companion-settings", "shadow");
      setStorePhase(handle, "companion-settings", "db");

      const bodyV1 = JSON.stringify({ theme: "dark", compact: false }) + "\n";
      const first = enqueueMirrorWrite(handle, {
        storeId: "companion-settings",
        relPath: "companion.json",
        pendingBody: bodyV1,
      });
      const r1 = reconcileStore(handle, {
        homeDir: home,
        storeId: "companion-settings",
        relPath: "companion.json",
      });
      expect(r1.action).toBe("completed_pending_mirror");
      expect(r1.outboxId).toBe(first.id);
      expect(readFileSync(join(home, "companion.json"), "utf8")).toBe(bodyV1);

      const bodyV2 = JSON.stringify({ theme: "light", compact: true }) + "\n";
      const coalescedFirst = enqueueMirrorWrite(handle, {
        storeId: "companion-settings",
        relPath: "companion.json",
        pendingBody: JSON.stringify({ theme: "interim" }) + "\n",
      });
      const coalescedSecond = enqueueMirrorWrite(handle, {
        storeId: "companion-settings",
        relPath: "companion.json",
        pendingBody: bodyV2,
      });
      expect(coalescedSecond.id).toBe(coalescedFirst.id);

      // Inject crash right after atomic rename and before SQLite commit.
      expect(() =>
        reconcileStore(handle, {
          homeDir: home,
          storeId: "companion-settings",
          relPath: "companion.json",
          afterAtomicWriteHook: () => {
            throw new Error("simulated crash after rename before DB commit");
          },
        }),
      ).toThrow("simulated crash after rename before DB commit");

      expect(readFileSync(join(home, "companion.json"), "utf8")).toBe(bodyV2);
      expect(getActiveMirrorOutboxOnDb(handle.db, "companion-settings", "companion.json")).not.toBeNull();

      const recovered = reconcileStore(handle, {
        homeDir: home,
        storeId: "companion-settings",
        relPath: "companion.json",
      });
      expect(recovered.action).toBe("recovered_self_interrupted_write");
      expect(recovered.conflictId).toBeNull();
      expect(recovered.conflictBackupPath).toBeNull();
      expect(listOpenConflictsOnDb(handle.db)).toEqual([]);
      expect(existsSync(ocxDbConflictsDirForHome(home))).toBe(false);
      expect(getActiveMirrorOutboxOnDb(handle.db, "companion-settings", "companion.json")).toBeNull();
      expect(getStoreFileOnDb(handle.db, "companion-settings", "companion.json")?.sha256).toBe(
        recovered.committedSha256,
      );

      // Repeat reconcile must be an idempotent in_sync with zero loops.
      const steady = reconcileStore(handle, {
        homeDir: home,
        storeId: "companion-settings",
        relPath: "companion.json",
      });
      expect(steady.action).toBe("in_sync");
      expect(steady.conflictId).toBeNull();
    } finally {
      handle.close();
    }
  });

  test("backs up genuine external legacy edits under backups/conflicts with 0600 permissions", () => {
    const dbPath = ocxDbPathForHome(home);
    const handle = openOcxDb({ path: dbPath });
    try {
      setStorePhase(handle, "companion-settings", "shadow");
      setStorePhase(handle, "companion-settings", "db");

      const bodyV1 = JSON.stringify({ theme: "dark" }) + "\n";
      enqueueMirrorWrite(handle, {
        storeId: "companion-settings",
        relPath: "companion.json",
        pendingBody: bodyV1,
      });
      expect(
        reconcileStore(handle, {
          homeDir: home,
          storeId: "companion-settings",
          relPath: "companion.json",
        }).action,
      ).toBe("completed_pending_mirror");

      const bodyV2 = JSON.stringify({ theme: "db-authoritative" }) + "\n";
      enqueueMirrorWrite(handle, {
        storeId: "companion-settings",
        relPath: "companion.json",
        pendingBody: bodyV2,
      });

      const externalEdit = JSON.stringify({ theme: "external-editor" }) + "\n";
      writeFileSync(join(home, "companion.json"), externalEdit, "utf8");

      const res = reconcileStore(handle, {
        homeDir: home,
        storeId: "companion-settings",
        relPath: "companion.json",
      });
      expect(res.action).toBe("conflict_backed_up_and_reapplied");
      expect(res.conflictId).not.toBeNull();
      expect(res.conflictBackupPath).not.toBeNull();
      expect(readFileSync(res.conflictBackupPath!, "utf8")).toBe(externalEdit);
      expect(readFileSync(join(home, "companion.json"), "utf8")).toBe(bodyV2);

      if (process.platform !== "win32") {
        const fileMode = statSync(res.conflictBackupPath!).mode & 0o777;
        const dirMode = statSync(ocxDbConflictsDirForHome(home)).mode & 0o777;
        expect(fileMode).toBe(0o600);
        expect(dirMode).toBe(0o700);
      }

      const conflicts = listOpenConflictsOnDb(handle.db, "companion-settings");
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]!.conflictKind).toBe("external_edit_during_mirror");

      const followUp = reconcileStore(handle, {
        homeDir: home,
        storeId: "companion-settings",
        relPath: "companion.json",
      });
      expect(followUp.action).toBe("in_sync");
    } finally {
      handle.close();
    }
  });

  test("preserves concurrent in-flight writes via CAS and avoids false conflicts after crash-then-enqueue", () => {
    const dbPath = ocxDbPathForHome(home);
    const handle = openOcxDb({ path: dbPath });
    try {
      setStorePhase(handle, "companion-settings", "shadow");
      setStorePhase(handle, "companion-settings", "db");

      const bodyV1 = JSON.stringify({ step: 1 }) + "\n";
      enqueueMirrorWrite(handle, {
        storeId: "companion-settings",
        relPath: "companion.json",
        pendingBody: bodyV1,
      });
      reconcileStore(handle, { homeDir: home, storeId: "companion-settings", relPath: "companion.json" });

      // Enqueue v2; while v2 is writing to disk (inside hook), concurrently enqueue v3!
      const bodyV2 = JSON.stringify({ step: 2 }) + "\n";
      const bodyV3 = JSON.stringify({ step: 3 }) + "\n";
      enqueueMirrorWrite(handle, {
        storeId: "companion-settings",
        relPath: "companion.json",
        pendingBody: bodyV2,
      });

      const superseded = reconcileStore(handle, {
        homeDir: home,
        storeId: "companion-settings",
        relPath: "companion.json",
        afterAtomicWriteHook: () => {
          enqueueMirrorWrite(handle, {
            storeId: "companion-settings",
            relPath: "companion.json",
            pendingBody: bodyV3,
          });
        },
      });
      expect(superseded.action).toBe("superseded_by_newer_write");
      expect(readFileSync(join(home, "companion.json"), "utf8")).toBe(bodyV2);
      const stillPending = getActiveMirrorOutboxOnDb(handle.db, "companion-settings", "companion.json");
      expect(stillPending?.status).toBe("pending");
      expect(stillPending?.payload.pending_body).toBe(bodyV3);

      // Next reconcile sees v2 on disk (in prior_pending_sha256s), writes v3 with ZERO false conflict!
      const completed = reconcileStore(handle, {
        homeDir: home,
        storeId: "companion-settings",
        relPath: "companion.json",
      });
      expect(completed.action).toBe("completed_pending_mirror");
      expect(completed.conflictId).toBeNull();
      expect(readFileSync(join(home, "companion.json"), "utf8")).toBe(bodyV3);
      expect(listOpenConflictsOnDb(handle.db)).toEqual([]);
    } finally {
      handle.close();
    }
  });
});

describe("ocx.db safe restore and dirty outbox authority", () => {
  test("preserves pre-restore snapshot, refuses corrupt backups, and prevents newer legacy mirrors from overwriting restored DB", () => {
    const dbPath = ocxDbPathForHome(home);
    const backupDir = ocxDbBackupDirForHome(home);
    const handle = openOcxDb({ path: dbPath, backupDir });

    setStorePhase(handle, "companion-settings", "shadow");
    setStorePhase(handle, "companion-settings", "db");
    const restoredBody = JSON.stringify({ theme: "golden-v1" }) + "\n";
    enqueueMirrorWrite(handle, {
      storeId: "companion-settings",
      relPath: "companion.json",
      pendingBody: restoredBody,
    });
    flushMirrorOutbox(handle, { homeDir: home });

    const goodBackup = createVerifiedOcxDbBackup(handle, {
      backupDir,
      fromVersion: 1,
      toVersion: 1,
      reason: "golden",
    });
    expect(goodBackup.reason).toBe("golden");
    expect(goodBackup.quickCheckOk).toBe(true);

    // Advance DB and legacy mirror to v2 with a newer mtime.
    const newerBody = JSON.stringify({ theme: "newer-v2" }) + "\n";
    enqueueMirrorWrite(handle, {
      storeId: "companion-settings",
      relPath: "companion.json",
      pendingBody: newerBody,
    });
    flushMirrorOutbox(handle, { homeDir: home });
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(home, "companion.json"), future, future);
    handle.close();

    // Corrupt backup must be refused before mutating live DB.
    const corruptPath = join(backupDir, "corrupt.sqlite");
    writeFileSync(corruptPath, "not-a-sqlite-database");
    chmodSync(corruptPath, 0o600);
    expect(() => restoreBackup({ dbPath, backupPath: corruptPath, backupDir })).toThrow(OcxDbBackupError);

    // Plant a stale rollback journal beside live DB; restore must clear it before opening restored DB.
    const staleJournal = `${dbPath}-journal`;
    writeFileSync(staleJournal, "stale-journal-bytes");
    chmodSync(staleJournal, 0o600);

    const receipt = restoreBackup({ dbPath, backupPath: goodBackup.path, backupDir });
    expect(existsSync(staleJournal)).toBe(false);
    expect(receipt.verified).toBe(true);
    expect(receipt.preRestoreBackup).not.toBeNull();
    expect(existsSync(receipt.preRestoreBackup!.path)).toBe(true);
    expect(receipt.markedDirtyStores).toEqual(["companion-settings"]);
    expect(receipt.markedDirtyOutboxIds.length).toBeGreaterThanOrEqual(1);

    const reopened = openOcxDb({ path: dbPath, backupDir });
    try {
      expect(getStateDocOnDb(reopened.db, "companion-settings", "companion.json")?.payloadJson).toBe(
        restoredBody,
      );
      const outbox = getActiveMirrorOutboxOnDb(reopened.db, "companion-settings", "companion.json");
      expect(outbox?.payload.dirty).toBe(true);

      const flushed = flushMirrorOutbox(reopened, { homeDir: home });
      expect(flushed).toHaveLength(1);
      expect(flushed[0]!.action).toBe("flushed_dirty_mirror");
      expect(readFileSync(join(home, "companion.json"), "utf8")).toBe(restoredBody);
      expect(listOpenConflictsOnDb(reopened.db)).toEqual([]);
    } finally {
      reopened.close();
    }
  });
});

describe("ocx.db legacy export and atomic downgrade handoff", () => {
  test("refuses incompatible update-contract, supports zero-write dry-run, aborts cleanly on stage failure, and swaps atomically to legacy", () => {
    const dbPath = ocxDbPathForHome(home);
    writeStateManifest({ version: "2.100.0", configDir: home });

    const handle = openOcxDb({ path: dbPath });
    setStorePhase(handle, "companion-settings", "shadow", { formatVersion: 2, minReaderVersion: 2 });
    setStorePhase(handle, "companion-settings", "db", { formatVersion: 2, minReaderVersion: 2 });
    const exportedBody = JSON.stringify({ theme: "exported-legacy", version: 2 }) + "\n";
    enqueueMirrorWrite(handle, {
      storeId: "companion-settings",
      relPath: "companion.json",
      pendingBody: exportedBody,
      schemaVersion: 2,
    });
    handle.close();

    const baseContract = buildUpdateContract({
      version: "2.99.0",
      buildSha: "a".repeat(40),
    });
    const incompatibleContract = {
      ...baseContract,
      reads: {
        ...baseContract.reads,
        "companion-settings": [1, 1] as [number, number],
      },
      writes: {
        ...baseContract.writes,
        "companion-settings": 1,
      },
    };

    const refused = exportLegacyForVersion({
      homeDir: home,
      targetVersion: "2.99.0",
      targetContract: incompatibleContract,
    });
    expect(refused.ok).toBe(false);
    expect(refused.compatible).toBe(false);
    expect(refused.refusalReason).toContain("companion-settings");
    expect(existsSync(join(home, "companion.json"))).toBe(false);

    const compatibleContract = {
      ...baseContract,
      reads: {
        ...baseContract.reads,
        "companion-settings": [1, 2] as [number, number],
      },
      writes: {
        ...baseContract.writes,
        "companion-settings": 2,
      },
    };

    const dry = exportLegacyForVersion({
      homeDir: home,
      targetVersion: "2.99.0",
      targetContract: compatibleContract,
      dryRun: true,
    });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.stores).toHaveLength(1);
    expect(dry.stores[0]!.relPath).toBe("companion.json");
    expect(existsSync(join(home, "companion.json"))).toBe(false);
    expect(existsSync(join(home, "backups", "export-stage"))).toBe(false);

    expect(() =>
      exportLegacyForVersion({
        homeDir: home,
        targetVersion: "2.99.0",
        targetContract: compatibleContract,
        afterStageHook: stageDir => {
          expect(readFileSync(join(stageDir, "companion.json"), "utf8")).toBe(exportedBody);
          throw new Error("simulated failure before swap");
        },
      }),
    ).toThrow("simulated failure before swap");
    expect(existsSync(join(home, "companion.json"))).toBe(false);

    const live = exportLegacyForVersion({
      homeDir: home,
      targetVersion: "2.99.0",
      targetContract: compatibleContract,
    });
    expect(live.ok).toBe(true);
    expect(live.dryRun).toBe(false);
    expect(live.preExportBackup).not.toBeNull();
    expect(live.stores).toHaveLength(1);
    expect(live.stores[0]!.phase).toBe("legacy");
    expect(readFileSync(join(home, "companion.json"), "utf8")).toBe(exportedBody);

    const stageRoot = join(home, "backups", "export-stage");
    if (existsSync(stageRoot)) {
      expect(readdirSync(stageRoot)).toEqual([]);
    }

    const post = openOcxDb({ path: dbPath, readOnly: true, autoMigrate: false });
    try {
      expect(getStoreState(post, "companion-settings")?.phase).toBe("legacy");
      expect(getActiveMirrorOutboxOnDb(post.db, "companion-settings", "companion.json")).toBeNull();
      expect(withWriteTransaction).toBeDefined();
    } finally {
      post.close();
    }

    const manifest = readStateManifest(home);
    expect(manifest.kind).toBe("ready");
    if (manifest.kind === "ready") {
      expect(manifest.manifest.writtenBy.version).toBe("2.99.0");
    }
  });
});
