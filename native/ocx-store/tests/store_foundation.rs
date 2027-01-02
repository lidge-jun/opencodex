#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};

use ocx_platform::{ocx_db_backup_dir, ocx_db_path, sha256_file, sha256_lf_normalized, wal_path};
use ocx_store::migrate::{MigrationEntry, validate_migration_entries};
use ocx_store::{
    CURRENT_SCHEMA_VERSION, EngineKind, MIN_READER_VERSION, MigrationOptions, OCX_APPLICATION_ID,
    OCX_SCHEMA_TABLES, OpenOptions, StoreError, StorePhase, VersionProbe, create_verified_backup,
    embedded_manifest, embedded_migrations, migrate_with_plan, open_ocx_db, probe_database_version,
    verify_database_path,
};
use rusqlite::Connection;
use tempfile::tempdir;

#[test]
fn initializes_schema_1_with_strict_tables_and_verifies_cleanly() {
    let dir = tempdir().expect("tempdir");
    let mut opts = OpenOptions::for_home(dir.path());
    opts.home_id = Some("home-fixture-001".to_string());
    let mut db = open_ocx_db(opts).expect("open_ocx_db");

    // Verify STRICT type enforcement rejects invalid column types.
    let bad_insert = db.with_write_tx(|tx| {
        tx.execute(
            "INSERT INTO ocx_meta (key, value, updated_at_ms) VALUES ('bad', 'v', 'not-an-int')",
            [],
        )?;
        Ok(())
    });
    assert!(
        matches!(bad_insert, Err(StoreError::Sqlite(_))),
        "STRICT table must reject text in INTEGER column"
    );

    // Verify store_state defaults to legacy phase.
    db.with_write_tx(|tx| {
        tx.execute(
            "INSERT INTO store_state
               (store_id, format_version, min_reader_version, updated_at_ms, updated_by_engine)
             VALUES ('config', 2, 2, 1700000000000, 'rust')",
            [],
        )?;
        let phase: String = tx.query_row(
            "SELECT phase FROM store_state WHERE store_id = 'config'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(phase, StorePhase::Legacy.as_str());
        Ok(())
    })
    .expect("store_state insert");

    let live_report =
        ocx_store::verify_database(db.connection(), &embedded_migrations().expect("migrations"))
            .expect("live verify");
    assert!(
        live_report.ok,
        "live verify issues: {:?}",
        live_report.issues
    );
    assert_eq!(live_report.journal_mode.to_lowercase(), "wal");

    db.close().expect("close");

    let db_path = ocx_db_path(dir.path());
    let report = verify_database_path(&db_path).expect("verify");
    assert!(report.ok, "unexpected verify issues: {:?}", report.issues);
    assert_eq!(report.application_id, OCX_APPLICATION_ID);
    assert_eq!(report.user_version, CURRENT_SCHEMA_VERSION);
    assert_eq!(report.schema_version, Some(CURRENT_SCHEMA_VERSION));
    assert_eq!(report.min_reader_version, Some(MIN_READER_VERSION));
    assert_eq!(report.quick_check, vec!["ok".to_string()]);

    let expected_tables: Vec<String> = OCX_SCHEMA_TABLES.iter().map(|s| (*s).to_string()).collect();
    assert_eq!(report.tables, expected_tables);
    assert_eq!(report.strict_tables, expected_tables);
    assert_eq!(report.migrations.len(), 2);
    assert_eq!(report.migrations[0].version, 1);
    assert_eq!(report.migrations[0].name, "0001_init");
    assert_eq!(report.migrations[0].applied_by_engine, "rust");
    assert_eq!(report.migrations[1].version, 2);
    assert_eq!(report.migrations[1].name, "0002_hub");
    assert_eq!(report.migrations[1].applied_by_engine, "rust");
}

#[test]
fn manifest_lf_normalized_checksum_validation_rejects_tampering_before_ddl() {
    let manifest = embedded_manifest().expect("manifest");
    let migrations = embedded_migrations().expect("migrations");
    assert_eq!(manifest.application_id, OCX_APPLICATION_ID);
    assert_eq!(migrations.len(), 2);

    let mut crlf_copy = migrations.clone();
    crlf_copy[0].sql = crlf_copy[0].sql.replace('\n', "\r\n");
    validate_migration_entries(&crlf_copy).expect("CRLF SQL must match LF-normalized digest");

    let dir = tempdir().expect("tempdir");
    let mut opts = OpenOptions::for_home(dir.path());
    opts.auto_migrate = false;
    let mut db = open_ocx_db(opts).expect("open raw");

    let mut tampered = migrations;
    tampered[0]
        .sql
        .push_str("\nCREATE TABLE tampered (id INTEGER) STRICT;\n");
    let err = migrate_with_plan(
        &mut db,
        &tampered,
        &MigrationOptions {
            engine: EngineKind::Rust,
            app_version: "0.1.0".to_string(),
            home_id: None,
            now_unix_ms: Some(1_700_000_000_000),
        },
        |_| Ok(()),
    )
    .expect_err("tampered migration must fail");
    assert!(matches!(err, StoreError::MigrationChecksumMismatch { .. }));

    let user_version: i32 = db
        .connection()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .expect("user_version");
    assert_eq!(user_version, 0, "tampered checksum must execute zero DDL");
}

#[test]
fn refuses_newer_version_and_uncheckpointed_wal_upgrade_with_zero_byte_mutation() {
    let dir = tempdir().expect("tempdir");
    let db_path = ocx_db_path(dir.path());
    let wal = wal_path(&db_path);

    let db = open_ocx_db(OpenOptions::for_home(dir.path())).expect("init v1");
    db.close().expect("close v1");

    upgrade_in_uncheckpointed_wal(&db_path, 9);

    assert!(wal.exists(), "WAL file must exist uncheckpointed");
    assert!(fs::metadata(&wal).expect("wal meta").len() > 0);

    let db_sha_before = sha256_file(&db_path).expect("db sha before");
    let wal_sha_before = sha256_file(&wal).expect("wal sha before");

    let probe = probe_database_version(&db_path).expect("probe");
    match probe {
        VersionProbe::Existing(state) => {
            assert_eq!(state.user_version, 9);
            assert_eq!(state.meta_schema_version, Some(9));
            assert_eq!(state.meta_min_reader_version, Some(9));
        }
        VersionProbe::MissingOrEmpty => panic!("expected existing db"),
    }

    let err = open_ocx_db(OpenOptions::for_home(dir.path()))
        .err()
        .expect("must refuse newer version");
    assert!(matches!(
        err,
        StoreError::NewerSchemaVersion {
            found_version: 9,
            min_reader_version: Some(9),
            supported_version: CURRENT_SCHEMA_VERSION,
        }
    ));

    assert_eq!(
        db_sha_before,
        sha256_file(&db_path).expect("db sha after"),
        "main DB bytes must not change"
    );
    assert_eq!(
        wal_sha_before,
        sha256_file(&wal).expect("wal sha after"),
        "WAL bytes must not change"
    );
}

#[test]
fn open_handle_close_and_drop_never_checkpoint_concurrent_newer_wal_upgrade() {
    for use_explicit_close in [true, false] {
        let dir = tempdir().expect("tempdir");
        let db_path = ocx_db_path(dir.path());
        let wal = wal_path(&db_path);

        let mut handle = open_ocx_db(OpenOptions::for_home(dir.path())).expect("open v1");
        upgrade_in_uncheckpointed_wal(&db_path, 8);

        let db_sha_before = sha256_file(&db_path).expect("db sha before");
        let wal_sha_before = sha256_file(&wal).expect("wal sha before");

        let err = handle
            .with_write_tx(|tx| {
                tx.execute(
                    "INSERT INTO cache_doc (namespace, doc_key, content_json, updated_at_ms)
                     VALUES ('ns', 'k1', '{}', 1700000000000)",
                    [],
                )?;
                Ok(())
            })
            .expect_err("must refuse write on upgraded db");
        assert!(matches!(err, StoreError::NewerSchemaVersion { .. }));

        if use_explicit_close {
            handle.close().expect("safe close");
        } else {
            drop(handle);
        }

        assert!(wal.exists(), "WAL must remain uncheckpointed");
        assert_eq!(
            db_sha_before,
            sha256_file(&db_path).expect("db sha after"),
            "close/drop must not mutate main DB"
        );
        assert_eq!(
            wal_sha_before,
            sha256_file(&wal).expect("wal sha after"),
            "close/drop must not mutate WAL"
        );
    }
}

#[test]
fn refuses_foreign_databases_including_application_id_zero_with_zero_byte_mutation() {
    let dir = tempdir().expect("tempdir");

    // Case 1: non-zero foreign application_id.
    let home1 = dir.path().join("foreign-appid");
    fs::create_dir_all(&home1).expect("mkdir");
    let db1 = ocx_db_path(&home1);
    let conn1 = Connection::open(&db1).expect("foreign 1");
    conn1
        .execute_batch("PRAGMA application_id = 424242; CREATE TABLE other (id INTEGER);")
        .expect("init 1");
    conn1.close().expect("close 1");
    let sha1 = sha256_file(&db1).expect("sha1");
    let err1 = open_ocx_db(OpenOptions::for_home(&home1))
        .err()
        .expect("must refuse foreign appid");
    assert!(matches!(
        err1,
        StoreError::ForeignDatabase {
            found_application_id: 424242,
            expected_application_id: OCX_APPLICATION_ID,
        }
    ));
    assert_eq!(sha1, sha256_file(&db1).expect("sha1 after"));

    // Case 2: default application_id = 0, user_version = 0, existing foreign table.
    let home2 = dir.path().join("foreign-zero-tables");
    fs::create_dir_all(&home2).expect("mkdir");
    let db2 = ocx_db_path(&home2);
    let conn2 = Connection::open(&db2).expect("foreign 2");
    conn2
        .execute_batch("CREATE TABLE unrelated_state (id INTEGER PRIMARY KEY);")
        .expect("init 2");
    conn2.close().expect("close 2");
    let sha2 = sha256_file(&db2).expect("sha2");
    let err2 = open_ocx_db(OpenOptions::for_home(&home2))
        .err()
        .expect("must refuse appid=0 db with tables");
    assert!(matches!(
        err2,
        StoreError::ForeignDatabase {
            found_application_id: 0,
            expected_application_id: OCX_APPLICATION_ID,
        }
    ));
    assert_eq!(sha2, sha256_file(&db2).expect("sha2 after"));

    // Case 3: default application_id = 0, user_version = 1.
    let home3 = dir.path().join("foreign-zero-version");
    fs::create_dir_all(&home3).expect("mkdir");
    let db3 = ocx_db_path(&home3);
    let conn3 = Connection::open(&db3).expect("foreign 3");
    conn3
        .execute_batch("PRAGMA user_version = 1;")
        .expect("init 3");
    conn3.close().expect("close 3");
    let sha3 = sha256_file(&db3).expect("sha3");
    let err3 = open_ocx_db(OpenOptions::for_home(&home3))
        .err()
        .expect("must refuse appid=0 db with user_version=1");
    assert!(matches!(
        err3,
        StoreError::ForeignDatabase {
            found_application_id: 0,
            expected_application_id: OCX_APPLICATION_ID,
        }
    ));
    assert_eq!(sha3, sha256_file(&db3).expect("sha3 after"));
}

#[test]
fn backup_before_migrate_creates_verified_snapshot_and_aborts_with_zero_ddl_on_failure() {
    let dir = tempdir().expect("tempdir");
    let mut db = open_ocx_db(OpenOptions::for_home(dir.path())).expect("open v1");
    db.with_write_tx(|tx| {
        tx.execute(
            "INSERT INTO state_doc
               (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
             VALUES ('demo', 'k1', 1, 1, '{\"ok\":true}', 'abc', 1700000000000, 'rust')",
            [],
        )?;
        Ok(())
    })
    .expect("seed state_doc");

    let v3_sql = "CREATE TABLE phase10b_probe (id INTEGER PRIMARY KEY) STRICT;\n";
    let mut plan = embedded_migrations().expect("base migrations");
    let base_version = CURRENT_SCHEMA_VERSION;
    let next_version = base_version + 1;
    plan.push(MigrationEntry {
        version: next_version,
        name: "0003_probe".to_string(),
        file: "0003_probe.sql".to_string(),
        sha256: sha256_lf_normalized(v3_sql),
        sql: v3_sql.to_string(),
    });

    let mig_opts = MigrationOptions {
        engine: EngineKind::Rust,
        app_version: "0.1.0".to_string(),
        home_id: None,
        now_unix_ms: Some(1_700_000_000_123),
    };

    // Injected backup failure must abort BEFORE any next-version migration SQL runs.
    let err = migrate_with_plan(&mut db, &plan, &mig_opts, |_| {
        Err(StoreError::BackupFailed("injected disk full".to_string()))
    })
    .expect_err("backup failure must abort migration");
    assert!(matches!(err, StoreError::BackupFailed(_)));

    let version_after_abort: i32 = db
        .connection()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .expect("user_version");
    assert_eq!(version_after_abort, base_version);
    let probe_table_count: i64 = db
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'phase10b_probe'",
            [],
            |row| row.get(0),
        )
        .expect("count");
    assert_eq!(
        probe_table_count, 0,
        "zero DDL must execute after backup failure"
    );

    // Successful backup proceeds to next_version and updates supported_version on the open handle.
    let outcome = migrate_with_plan(&mut db, &plan, &mig_opts, |_| Ok(())).expect("migrate next");
    assert_eq!(outcome.from_version, base_version);
    assert_eq!(outcome.to_version, next_version);
    assert_eq!(outcome.applied_versions, vec![next_version]);
    assert_eq!(db.supported_version(), next_version);

    // Subsequent write transactions on the upgraded handle must succeed cleanly.
    db.with_write_tx(|tx| {
        tx.execute("INSERT INTO phase10b_probe (id) VALUES (42)", [])?;
        Ok(())
    })
    .expect("post-migration write");

    let receipt = outcome.backup.expect("backup receipt");
    assert!(receipt.quick_check_ok);
    assert!(receipt.path.starts_with(ocx_db_backup_dir(dir.path())));
    assert!(receipt.path.is_file());
    assert_eq!(
        sha256_file(&receipt.path).expect("backup sha"),
        receipt.sha256
    );

    let backup_report = verify_database_path(&receipt.path).expect("verify backup");
    assert!(
        backup_report.ok,
        "backup verify issues: {:?}",
        backup_report.issues
    );
    assert_eq!(backup_report.user_version, base_version);
    assert!(!backup_report.tables.contains(&"phase10b_probe".to_string()));

    let manual = create_verified_backup(
        db.connection(),
        &ocx_store::BackupOptions {
            backup_dir: ocx_db_backup_dir(dir.path()),
            from_version: next_version,
            to_version: next_version,
            now_unix_ms: Some(1_700_000_000_999),
        },
    )
    .expect("manual backup");
    assert!(manual.quick_check_ok);
    assert!(manual.path.is_file());
    db.close().expect("close next");
}

#[test]
fn multi_step_migration_takes_one_backup_and_concurrent_skip_triggers_rebackup_before_ddl() {
    let step_a_sql = "CREATE TABLE step_v3 (id INTEGER PRIMARY KEY, label TEXT NOT NULL) STRICT;\n";
    let step_b_sql = "CREATE TABLE step_v4 (id INTEGER PRIMARY KEY) STRICT;\n";
    let mut plan = embedded_migrations().expect("base");
    let base_len = plan.len();
    let base_version = CURRENT_SCHEMA_VERSION;
    let step_a_ver = base_version + 1;
    let step_b_ver = base_version + 2;
    plan.push(MigrationEntry {
        version: step_a_ver,
        name: "0003_step_v3".to_string(),
        file: "0003_step_v3.sql".to_string(),
        sha256: sha256_lf_normalized(step_a_sql),
        sql: step_a_sql.to_string(),
    });
    plan.push(MigrationEntry {
        version: step_b_ver,
        name: "0004_step_v4".to_string(),
        file: "0004_step_v4.sql".to_string(),
        sha256: sha256_lf_normalized(step_b_sql),
        sql: step_b_sql.to_string(),
    });
    let mig_opts = MigrationOptions {
        engine: EngineKind::Rust,
        app_version: "0.1.0".to_string(),
        home_id: None,
        now_unix_ms: Some(1_700_000_001_000),
    };

    // Case A: multi-step migration takes exactly one backup of base_version and preserves its receipt.
    let dir_a = tempdir().expect("tempdir A");
    let mut db_a = open_ocx_db(OpenOptions::for_home(dir_a.path())).expect("open A");
    let out_a = migrate_with_plan(&mut db_a, &plan, &mig_opts, |_| Ok(())).expect("migrate A");
    assert_eq!(out_a.applied_versions, vec![step_a_ver, step_b_ver]);
    let receipt_a = out_a.backup.expect("backup A");
    assert_eq!(receipt_a.from_version, base_version);
    assert_eq!(receipt_a.to_version, step_b_ver);
    let backups_a: Vec<_> = fs::read_dir(ocx_db_backup_dir(dir_a.path()))
        .expect("read backups A")
        .collect();
    assert_eq!(
        backups_a.len(),
        1,
        "multi-step migration must take exactly 1 backup"
    );
    db_a.close().expect("close A");

    // Case B: concurrent writer commits step_a_ver + live row while Process A backs up base_version.
    let dir_b = tempdir().expect("tempdir B");
    let mut db_b = open_ocx_db(OpenOptions::for_home(dir_b.path())).expect("open B");
    let db_b_path = ocx_db_path(dir_b.path());
    let plan_step_a = plan[..base_len + 1].to_vec();
    let out_b = migrate_with_plan(&mut db_b, &plan, &mig_opts, |_| {
        let mut peer = open_ocx_db(OpenOptions {
            auto_migrate: false,
            ..OpenOptions::for_home(dir_b.path())
        })
        .expect("peer open");
        migrate_with_plan(&mut peer, &plan_step_a, &mig_opts, |_| Ok(()))
            .expect("peer migrate step A");
        peer.with_write_tx(|tx| {
            tx.execute(
                "INSERT INTO step_v3 (id, label) VALUES (7, 'concurrent-v3')",
                [],
            )?;
            Ok(())
        })
        .expect("peer insert step A");
        peer.close().expect("peer close");
        Ok(())
    })
    .expect("migrate B");
    assert_eq!(out_b.applied_versions, vec![step_b_ver]);
    assert_eq!(db_b.supported_version(), step_b_ver);
    let receipt_b = out_b.backup.expect("backup B");
    assert_eq!(
        receipt_b.from_version, step_a_ver,
        "must back up concurrently observed step A before step B DDL"
    );
    let backup_conn =
        Connection::open_with_flags(&receipt_b.path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .expect("open step A backup");
    let label: String = backup_conn
        .query_row("SELECT label FROM step_v3 WHERE id = 7", [], |row| {
            row.get(0)
        })
        .expect("backup must contain concurrent row");
    assert_eq!(label, "concurrent-v3");
    backup_conn.close().expect("close backup conn");

    db_b.with_write_tx(|tx| {
        tx.execute("INSERT INTO step_v4 (id) VALUES (99)", [])?;
        Ok(())
    })
    .expect("post-skip write on upgraded handle");
    let _ = db_b_path;
    db_b.close().expect("close B");
}

#[test]
fn write_transaction_rolls_back_atomically_on_error() {
    let dir = tempdir().expect("tempdir");
    let mut db = open_ocx_db(OpenOptions::for_home(dir.path())).expect("open");

    let res: Result<(), StoreError> = db.with_write_tx(|tx| {
        tx.execute(
            "INSERT INTO cache_doc (namespace, doc_key, content_json, updated_at_ms)
             VALUES ('ns', 'k1', '{}', 1700000000000)",
            [],
        )?;
        Err(StoreError::CorruptDatabase("abort tx".to_string()))
    });
    assert!(res.is_err());

    let count: i64 = db
        .connection()
        .query_row("SELECT COUNT(*) FROM cache_doc", [], |row| row.get(0))
        .expect("count");
    assert_eq!(
        count, 0,
        "rolled-back write transaction must persist zero rows"
    );
}

#[test]
fn dual_language_parity_between_rust_and_bun_sqlite() {
    let bun_bin = find_bun_binary()
        .expect("bun binary is required for dual-language ocx.db parity verification");
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("native")
        .parent()
        .expect("repo root");
    let dir = tempdir().expect("tempdir");

    // Direction 1: Rust creates ocx.db -> Bun opens, verifies, writes state_doc, backs up -> Rust verifies and reads.
    let rust_home = dir.path().join("rust-first");
    let mut rust_db = open_ocx_db(OpenOptions::for_home(&rust_home)).expect("rust open");
    rust_db
        .with_write_tx(|tx| {
            tx.execute(
                "INSERT INTO state_doc
                   (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
                 VALUES ('parity', 'from-rust', 1, 1, '{\"origin\":\"rust\"}', 'sha-rust', 1700000000001, 'rust')",
                [],
            )?;
            Ok(())
        })
        .expect("rust insert");
    rust_db.close().expect("rust close");

    let bun_home = dir.path().join("bun-first");
    let wal_refusal_home = dir.path().join("wal-refusal");
    let rust_db_path = ocx_db_path(&rust_home);
    let bun_db_path = ocx_db_path(&bun_home);
    let wal_refusal_path = ocx_db_path(&wal_refusal_home);

    // Import src/state/db/* directly (zero node_modules dependency, runs cleanly in Rust CI jobs).
    let script = r#"
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { openOcxDb } from "./src/state/db/open.ts";
import { verifyOcxDbPath } from "./src/state/db/verify.ts";
import { OCX_CURRENT_SCHEMA_VERSION, withWriteTransaction } from "./src/state/db/connection.ts";
import { createVerifiedOcxDbBackup } from "./src/state/db/backup.ts";

const [rustPath, bunPath, walPath] = process.argv.slice(1);
const sha = p => createHash("sha256").update(readFileSync(p)).digest("hex");

const report = verifyOcxDbPath(rustPath);
if (!report.ok) throw new Error("Bun failed to verify Rust DB: " + JSON.stringify(report.issues));
const rHandle = openOcxDb({ path: rustPath });
const rustRow = rHandle.db.query("SELECT payload_json FROM state_doc WHERE store_id = 'parity' AND doc_key = 'from-rust'").get();
if (!rustRow || rustRow.payload_json !== '{"origin":"rust"}') throw new Error("Rust row missing in Bun");
withWriteTransaction(rHandle, db => {
  db.query(
    `INSERT INTO state_doc (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
     VALUES ('parity', 'from-bun', 1, 1, '{"origin":"bun"}', 'sha-bun', 1700000000002, 'ts')`
  ).run();
});
const backup = createVerifiedOcxDbBackup(rHandle, {
  fromVersion: OCX_CURRENT_SCHEMA_VERSION,
  toVersion: OCX_CURRENT_SCHEMA_VERSION,
  nowUnixMs: 1700000000003,
});
if (!backup.quickCheckOk) throw new Error("Bun backup quick_check failed");
rHandle.close();

const bHandle = openOcxDb({ path: bunPath, homeId: "bun-home-1" });
withWriteTransaction(bHandle, db => {
  db.query(
    `INSERT INTO state_doc (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
     VALUES ('parity', 'created-by-bun', 1, 1, '{"origin":"bun-init"}', 'sha-bun-init', 1700000000004, 'ts')`
  ).run();
});
bHandle.close();

// Create a Bun DB upgraded to schema 9 in an uncheckpointed WAL for Rust to refuse with 0-byte change.
const wHandle = openOcxDb({ path: walPath });
wHandle.close();
const writer = new Database(walPath);
writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE; UPDATE ocx_meta SET value = '9' WHERE key = 'schema_version'; PRAGMA user_version = 9; COMMIT;");
const holder = new Database(walPath, { readonly: true });
holder.query("PRAGMA user_version").get();
writer.close();
holder.close();
const beforeDb = sha(walPath);
const beforeWal = sha(walPath + "-wal");
let refused = false;
try { openOcxDb({ path: walPath }); } catch { refused = true; }
if (!refused) throw new Error("Bun failed to refuse newer WAL DB");
if (sha(walPath) !== beforeDb || sha(walPath + "-wal") !== beforeWal) throw new Error("Bun mutated refused DB");
"#;

    #[expect(
        clippy::disallowed_methods,
        reason = "Integration test invokes local Bun runtime to verify Rust/TS SQLite parity"
    )]
    let output = std::process::Command::new(&bun_bin)
        .current_dir(repo_root)
        .arg("-e")
        .arg(script)
        .arg(&rust_db_path)
        .arg(&bun_db_path)
        .arg(&wal_refusal_path)
        .output()
        .expect("run bun parity script");
    assert!(
        output.status.success(),
        "Bun parity script failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    // Rust verifies Bun's write on rust-first DB and reads the row Bun wrote.
    let rust_reverify = verify_database_path(&rust_db_path).expect("rust reverify");
    assert!(rust_reverify.ok, "issues: {:?}", rust_reverify.issues);
    let reopened = open_ocx_db(OpenOptions::for_home(&rust_home)).expect("rust reopen");
    let bun_payload: String = reopened
        .connection()
        .query_row(
            "SELECT payload_json FROM state_doc WHERE store_id = 'parity' AND doc_key = 'from-bun'",
            [],
            |row| row.get(0),
        )
        .expect("read bun row from rust");
    assert_eq!(bun_payload, "{\"origin\":\"bun\"}");
    reopened.close().expect("close reopened");

    // Direction 2: Rust opens and verifies the DB created from scratch by Bun.
    let bun_verify = verify_database_path(&bun_db_path).expect("rust verify bun db");
    assert!(bun_verify.ok, "bun db issues: {:?}", bun_verify.issues);
    assert_eq!(bun_verify.migrations.len(), 2);
    assert_eq!(bun_verify.migrations[0].applied_by_engine, "ts");
    assert_eq!(bun_verify.migrations[1].applied_by_engine, "ts");
    let bun_opened = open_ocx_db(OpenOptions::for_home(&bun_home)).expect("rust open bun db");
    let created_payload: String = bun_opened
        .connection()
        .query_row(
            "SELECT payload_json FROM state_doc WHERE store_id = 'parity' AND doc_key = 'created-by-bun'",
            [],
            |row| row.get(0),
        )
        .expect("read bun-init row");
    assert_eq!(created_payload, "{\"origin\":\"bun-init\"}");
    bun_opened.close().expect("close bun_opened");

    // Cross-language WAL refusal: Rust refuses Bun-upgraded WAL DB with zero byte change.
    let wal_file = wal_path(&wal_refusal_path);
    let db_sha_before = sha256_file(&wal_refusal_path).expect("db sha");
    let wal_sha_before = sha256_file(&wal_file).expect("wal sha");
    let refusal = open_ocx_db(OpenOptions::for_home(&wal_refusal_home))
        .err()
        .expect("rust must refuse Bun-upgraded WAL DB");
    assert!(matches!(
        refusal,
        StoreError::NewerSchemaVersion {
            found_version: 9,
            ..
        }
    ));
    assert_eq!(
        db_sha_before,
        sha256_file(&wal_refusal_path).expect("db sha after")
    );
    assert_eq!(
        wal_sha_before,
        sha256_file(&wal_file).expect("wal sha after")
    );
}

fn upgrade_in_uncheckpointed_wal(db_path: &Path, new_version: i32) {
    let writer = Connection::open(db_path).expect("writer");
    writer
        .execute_batch(&format!(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             BEGIN IMMEDIATE;
             UPDATE ocx_meta SET value = '{new_version}' WHERE key = 'schema_version';
             UPDATE ocx_meta SET value = '{new_version}' WHERE key = 'min_reader_version';
             PRAGMA user_version = {new_version};
             COMMIT;"
        ))
        .expect("upgrade in WAL");

    let holder = Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("holder");
    let _: i32 = holder
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .expect("holder read");
    drop(writer);
    drop(holder);
}

fn find_bun_binary() -> Option<PathBuf> {
    if let Some(path_os) = std::env::var_os("PATH") {
        let exe = if cfg!(windows) { "bun.exe" } else { "bun" };
        for entry in std::env::split_paths(&path_os) {
            let candidate = entry.join(exe);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        let candidate = PathBuf::from(home).join(".bun").join("bin").join("bun");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}
