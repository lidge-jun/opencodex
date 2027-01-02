import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OCX_APPLICATION_ID,
  OCX_CURRENT_SCHEMA_VERSION,
  OCX_MIN_READER_VERSION,
  OCX_SCHEMA_TABLES,
  OcxDbBackupError,
  OcxDbForeignDatabaseError,
  OcxDbMigrationChecksumError,
  OcxDbReadOnlyError,
  createVerifiedOcxDbBackup,
  defaultOcxMigrationsDir,
  loadOcxMigrationManifest,
  loadOcxMigrations,
  migrateOcxDb,
  ocxDbBackupDirForHome,
  ocxDbPathForHome,
  openOcxDb,
  probeOcxDbVersion,
  sha256LfNormalized,
  validateOcxMigrations,
  verifyOcxDb,
  verifyOcxDbPath,
  withWriteTransaction,
  type OcxMigrationEntry,
} from "../../src/index";
import { StateStoreForwardFormatError } from "../../src/state/format-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function upgradeInUncheckpointedWal(dbPath: string, version: number): void {
  const writer = new Database(dbPath);
  writer.exec(
    `PRAGMA journal_mode = WAL;
     PRAGMA wal_autocheckpoint = 0;
     BEGIN IMMEDIATE;
     UPDATE ocx_meta SET value = '${version}' WHERE key = 'schema_version';
     UPDATE ocx_meta SET value = '${version}' WHERE key = 'min_reader_version';
     PRAGMA user_version = ${version};
     COMMIT;`,
  );
  const holder = new Database(dbPath, { readonly: true });
  holder.query("PRAGMA user_version").get();
  writer.close();
  holder.close();
}

let root = "";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-db-foundation-")));
});

afterEach(() => {
  if (root) removeTreeWithRetry(root);
});

describe("ocx.db schema 1 foundation", () => {
  test("initializes schema 1 from single SQL source of truth with STRICT tables and passes verify", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath, homeId: "home-ts-001", appVersion: "2.100.0" });

    expect(() =>
      withWriteTransaction(handle, db => {
        db.query(
          "INSERT INTO ocx_meta (key, value, updated_at_ms) VALUES ('bad', 'v', 'not-an-int')",
        ).run();
      }),
    ).toThrow();

    withWriteTransaction(handle, db => {
      db.query(
        `INSERT INTO store_state
           (store_id, format_version, min_reader_version, updated_at_ms, updated_by_engine)
         VALUES ('config', 2, 2, 1700000000000, 'ts')`,
      ).run();
      const row = db
        .query<{ phase: string }, []>("SELECT phase FROM store_state WHERE store_id = 'config'")
        .get();
      expect(row?.phase).toBe("legacy");
    });

    const liveReport = verifyOcxDb(handle);
    expect(liveReport.ok).toBe(true);
    expect(liveReport.issues).toEqual([]);
    expect(liveReport.journalMode.toLowerCase()).toBe("wal");
    handle.close();

    const report = verifyOcxDbPath(dbPath);
    expect(report.ok).toBe(true);
    expect(report.applicationId).toBe(OCX_APPLICATION_ID);
    expect(report.userVersion).toBe(OCX_CURRENT_SCHEMA_VERSION);
    expect(report.schemaVersion).toBe(OCX_CURRENT_SCHEMA_VERSION);
    expect(report.minReaderVersion).toBe(OCX_MIN_READER_VERSION);
    expect(report.quickCheck).toEqual(["ok"]);
    expect(report.tables).toEqual([...OCX_SCHEMA_TABLES]);
    expect(report.strictTables).toEqual([...OCX_SCHEMA_TABLES]);
    const migrations = loadOcxMigrations();
    expect(report.migrations).toEqual([
      {
        version: 1,
        name: "0001_init",
        sha256: migrations[0]!.sha256,
        appliedByEngine: "ts",
      },
      {
        version: 2,
        name: "0002_hub",
        sha256: migrations[1]!.sha256,
        appliedByEngine: "ts",
      },
    ]);
  });

  test("validates LF-normalized SHA-256 manifest and rejects tampered SQL before any DDL", () => {
    const manifest = loadOcxMigrationManifest(defaultOcxMigrationsDir());
    const migrations = loadOcxMigrations(defaultOcxMigrationsDir());
    expect(manifest.applicationId).toBe(OCX_APPLICATION_ID);
    expect(migrations).toHaveLength(2);

    const crlfEntries: OcxMigrationEntry[] = migrations.map(entry => ({
      ...entry,
      sql: entry.sql.replaceAll("\n", "\r\n"),
    }));
    expect(() => validateOcxMigrations(crlfEntries)).not.toThrow();

    const dbPath = ocxDbPathForHome(root);
    const rawHandle = openOcxDb({ path: dbPath, autoMigrate: false });
    const tampered: OcxMigrationEntry[] = [
      { ...migrations[0]!, sql: `${migrations[0]!.sql}\nCREATE TABLE tampered (id INTEGER) STRICT;\n` },
    ];
    expect(() => migrateOcxDb(rawHandle, { migrations: tampered })).toThrow(OcxDbMigrationChecksumError);
    const version = rawHandle.db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    expect(version).toBe(0);
    rawHandle.close();
  });

  test("refuses newer schema version in uncheckpointed WAL with zero byte change to DB or WAL", () => {
    const dbPath = ocxDbPathForHome(root);
    const walPath = `${dbPath}-wal`;
    const initial = openOcxDb({ path: dbPath });
    initial.close();

    upgradeInUncheckpointedWal(dbPath, 7);

    expect(existsSync(walPath)).toBe(true);
    expect(statSync(walPath).size).toBeGreaterThan(0);

    const dbShaBefore = sha256File(dbPath);
    const walShaBefore = sha256File(walPath);

    const probe = probeOcxDbVersion(dbPath);
    expect(probe).toEqual({
      kind: "existing",
      state: {
        applicationId: OCX_APPLICATION_ID,
        userVersion: 7,
        hasSchemaObjects: true,
        metaSchemaVersion: 7,
        metaMinReaderVersion: 7,
      },
    });

    expect(() => openOcxDb({ path: dbPath })).toThrow(StateStoreForwardFormatError);
    expect(sha256File(dbPath)).toBe(dbShaBefore);
    expect(sha256File(walPath)).toBe(walShaBefore);
  });

  test("closing an open handle after a concurrent newer WAL upgrade never checkpoints the WAL", () => {
    const dbPath = ocxDbPathForHome(root);
    const walPath = `${dbPath}-wal`;
    const handle = openOcxDb({ path: dbPath });

    upgradeInUncheckpointedWal(dbPath, 8);
    const dbShaBefore = sha256File(dbPath);
    const walShaBefore = sha256File(walPath);

    expect(() =>
      withWriteTransaction(handle, db => {
        db.query(
          "INSERT INTO cache_doc (namespace, doc_key, content_json, updated_at_ms) VALUES ('ns', 'k1', '{}', 1700000000000)",
        ).run();
      }),
    ).toThrow(StateStoreForwardFormatError);

    handle.close();
    expect(existsSync(walPath)).toBe(true);
    expect(sha256File(dbPath)).toBe(dbShaBefore);
    expect(sha256File(walPath)).toBe(walShaBefore);
  });

  test("refuses foreign databases including application_id 0 with zero byte change", () => {
    const cases: Array<[string, string]> = [
      ["nonzero", "PRAGMA application_id = 999999; CREATE TABLE external_data (id INTEGER);"],
      ["zero-with-table", "CREATE TABLE unrelated_state (id INTEGER PRIMARY KEY);"],
      ["zero-with-version", "PRAGMA user_version = 1;"],
    ];
    for (const [name, sql] of cases) {
      const home = join(root, name);
      mkdirSync(home, { recursive: true });
      const dbPath = ocxDbPathForHome(home);
      const foreign = new Database(dbPath);
      foreign.exec(sql);
      foreign.close();

      const shaBefore = sha256File(dbPath);
      expect(() => openOcxDb({ path: dbPath })).toThrow(OcxDbForeignDatabaseError);
      expect(sha256File(dbPath)).toBe(shaBefore);
    }
  });

  test("backs up via verified VACUUM INTO before migrating and aborts with zero DDL on backup failure", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath });
    withWriteTransaction(handle, db => {
      db.query(
        `INSERT INTO state_doc
           (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
         VALUES ('demo', 'k1', 1, 1, '{"ok":true}', 'abc', 1700000000000, 'ts')`,
      ).run();
    });

    const vNextSql = "CREATE TABLE phase10b_probe (id INTEGER PRIMARY KEY) STRICT;\n";
    const baseVersion = OCX_CURRENT_SCHEMA_VERSION;
    const nextVersion = baseVersion + 1;
    const plan: OcxMigrationEntry[] = [
      ...loadOcxMigrations(),
      {
        version: nextVersion,
        name: "0003_probe",
        file: "0003_probe.sql",
        sha256: sha256LfNormalized(vNextSql),
        sql: vNextSql,
      },
    ];

    expect(() =>
      migrateOcxDb(handle, {
        migrations: plan,
        nowUnixMs: 1700000000100,
        afterBackupVacuumHook: () => {
          throw new OcxDbBackupError("injected backup failure");
        },
      }),
    ).toThrow(OcxDbBackupError);

    const versionAfterAbort = handle.db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    expect(versionAfterAbort).toBe(baseVersion);
    const probeExists = handle.db
      .query<{ cnt: number }, []>(
        "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'phase10b_probe'",
      )
      .get()?.cnt;
    expect(probeExists).toBe(0);

    const outcome = migrateOcxDb(handle, { migrations: plan, nowUnixMs: 1700000000200 });
    expect(outcome.fromVersion).toBe(baseVersion);
    expect(outcome.toVersion).toBe(nextVersion);
    expect(outcome.appliedVersions).toEqual([nextVersion]);
    expect(handle.supportedVersion).toBe(nextVersion);
    expect(outcome.backup).not.toBeNull();
    expect(outcome.backup!.quickCheckOk).toBe(true);
    expect(outcome.backup!.path.startsWith(ocxDbBackupDirForHome(root))).toBe(true);
    expect(sha256File(outcome.backup!.path)).toBe(outcome.backup!.sha256);

    withWriteTransaction(handle, db => {
      db.query("INSERT INTO phase10b_probe (id) VALUES (42)").run();
    });

    const backupReport = verifyOcxDbPath(outcome.backup!.path);
    expect(backupReport.ok).toBe(true);
    expect(backupReport.userVersion).toBe(baseVersion);
    expect(backupReport.tables).not.toContain("phase10b_probe");

    const manualBackup = createVerifiedOcxDbBackup(handle, {
      fromVersion: nextVersion,
      toVersion: nextVersion,
      nowUnixMs: 1700000000300,
    });
    expect(manualBackup.quickCheckOk).toBe(true);
    expect(existsSync(manualBackup.path)).toBe(true);
    handle.close();
  });

  test("multi-step migration takes one backup and concurrent skip re-backs up before DDL", () => {
    const stepASql = "CREATE TABLE step_v3 (id INTEGER PRIMARY KEY, label TEXT NOT NULL) STRICT;\n";
    const stepBSql = "CREATE TABLE step_v4 (id INTEGER PRIMARY KEY) STRICT;\n";
    const base = loadOcxMigrations();
    const baseVersion = OCX_CURRENT_SCHEMA_VERSION;
    const stepAVer = baseVersion + 1;
    const stepBVer = baseVersion + 2;
    const plan: OcxMigrationEntry[] = [
      ...base,
      { version: stepAVer, name: "0003_step_v3", file: "0003_step_v3.sql", sha256: sha256LfNormalized(stepASql), sql: stepASql },
      { version: stepBVer, name: "0004_step_v4", file: "0004_step_v4.sql", sha256: sha256LfNormalized(stepBSql), sql: stepBSql },
    ];

    const homeA = join(root, "multi-a");
    const handleA = openOcxDb({ path: ocxDbPathForHome(homeA) });
    const outA = migrateOcxDb(handleA, { migrations: plan, nowUnixMs: 1700000001000 });
    expect(outA.appliedVersions).toEqual([stepAVer, stepBVer]);
    expect(outA.backup?.fromVersion).toBe(baseVersion);
    expect(outA.backup?.toVersion).toBe(stepBVer);
    expect(readdirSync(ocxDbBackupDirForHome(homeA))).toHaveLength(1);
    handleA.close();

    const homeB = join(root, "multi-b");
    const dbPathB = ocxDbPathForHome(homeB);
    const handleB = openOcxDb({ path: dbPathB });
    const planStepA = plan.slice(0, base.length + 1);
    const outB = migrateOcxDb(handleB, {
      migrations: plan,
      nowUnixMs: 1700000002000,
      afterBackupVacuumHook: () => {
        const peer = openOcxDb({ path: dbPathB, autoMigrate: false });
        migrateOcxDb(peer, { migrations: planStepA, nowUnixMs: 1700000002001 });
        withWriteTransaction(peer, db => {
          db.query("INSERT INTO step_v3 (id, label) VALUES (7, 'concurrent-v3')").run();
        });
        peer.close();
      },
    });
    expect(outB.appliedVersions).toEqual([stepBVer]);
    expect(handleB.supportedVersion).toBe(stepBVer);
    expect(outB.backup?.fromVersion).toBe(stepAVer);
    const backupReader = new Database(outB.backup!.path, { readonly: true });
    const row = backupReader.query<{ label: string }, []>("SELECT label FROM step_v3 WHERE id = 7").get();
    backupReader.close();
    expect(row?.label).toBe("concurrent-v3");

    withWriteTransaction(handleB, db => {
      db.query("INSERT INTO step_v4 (id) VALUES (99)").run();
    });
    handleB.close();
  });

  test("upgrades schema 1 to schema 2 with verified v1 backup and hub STRICT/WITHOUT ROWID tables", () => {
    const dbPath = ocxDbPathForHome(root);
    const allMigrations = loadOcxMigrations();
    const v1Only = allMigrations.slice(0, 1);

    const handle = openOcxDb({ path: dbPath, autoMigrate: false });
    const out1 = migrateOcxDb(handle, { migrations: v1Only, nowUnixMs: 1700000005000 });
    expect(out1.fromVersion).toBe(0);
    expect(out1.toVersion).toBe(1);
    expect(out1.backup).toBeNull();

    const out2 = migrateOcxDb(handle, { migrations: allMigrations, nowUnixMs: 1700000005100 });
    expect(out2.fromVersion).toBe(1);
    expect(out2.toVersion).toBe(2);
    expect(out2.appliedVersions).toEqual([2]);
    expect(out2.backup).not.toBeNull();

    const v1BackupReport = verifyOcxDbPath(out2.backup!.path);
    expect(v1BackupReport.ok).toBe(true);
    expect(v1BackupReport.userVersion).toBe(1);
    expect(v1BackupReport.tables).not.toContain("hub_item");

    const hubTargetMeta = handle.db
      .query<{ wr: number; strict: number }, []>(
        "SELECT wr, strict FROM pragma_table_list WHERE name = 'hub_target'",
      )
      .get();
    expect(hubTargetMeta).toEqual({ wr: 1, strict: 1 });

    handle.close();
    const v2Report = verifyOcxDbPath(dbPath);
    expect(v2Report.ok).toBe(true);
    expect(v2Report.userVersion).toBe(2);
    expect(v2Report.tables).toContain("hub_item");
    expect(v2Report.tables).toContain("hub_target");
  });

  test("rolls back failed BEGIN IMMEDIATE write transactions and rejects writes on read-only handles", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath });

    expect(() =>
      withWriteTransaction(handle, db => {
        db.query(
          "INSERT INTO cache_doc (namespace, doc_key, content_json, updated_at_ms) VALUES ('ns', 'k1', '{}', 1700000000000)",
        ).run();
        throw new Error("abort write transaction");
      }),
    ).toThrow("abort write transaction");

    const count = handle.db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM cache_doc").get()?.cnt;
    expect(count).toBe(0);
    handle.close();

    const ro = openOcxDb({ path: dbPath, readOnly: true });
    expect(() => withWriteTransaction(ro, () => undefined)).toThrow(OcxDbReadOnlyError);
    ro.close();
  });

  test("packages single SQL migration files in package.json files list", () => {
    const pkg = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { files: string[] };
    expect(pkg.files).toContain("native/ocx-platform/Cargo.toml");
    expect(pkg.files).toContain("native/ocx-platform/src");
    expect(pkg.files).toContain("native/ocx-store/Cargo.toml");
    expect(pkg.files).toContain("native/ocx-store/src");
    expect(pkg.files).toContain("native/ocx-store/migrations");
  });
});
