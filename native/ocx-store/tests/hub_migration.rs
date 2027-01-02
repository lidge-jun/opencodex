#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};

use ocx_platform::ocx_db_path;
use ocx_store::{
    CURRENT_SCHEMA_VERSION, EngineKind, MigrationOptions, OCX_SCHEMA_TABLES, OCX_SCHEMA_V1_TABLES,
    OpenOptions, StoreError, embedded_migrations, migrate_to_latest, migrate_with_plan,
    open_ocx_db, verify_database_path,
};
use rusqlite::params;
use tempfile::tempdir;

#[test]
fn migrates_v0_to_v1_to_v2_and_enforces_hub_schema_constraints() {
    let dir = tempdir().expect("tempdir");
    let migrations = embedded_migrations().expect("embedded migrations");
    assert_eq!(migrations.len(), 2);
    let v1_only = migrations[..1].to_vec();

    // Step 1: initialize only v1 (0 -> 1).
    let mut opts = OpenOptions::for_home(dir.path());
    opts.auto_migrate = false;
    let mut db = open_ocx_db(opts).expect("open raw");
    let mig_opts = MigrationOptions {
        engine: EngineKind::Rust,
        app_version: "2.100.0".to_string(),
        home_id: Some("hub-mig-home".to_string()),
        now_unix_ms: Some(1_700_000_010_000),
    };
    let out1 = migrate_with_plan(&mut db, &v1_only, &mig_opts, |_| Ok(())).expect("0 -> 1");
    assert_eq!(out1.from_version, 0);
    assert_eq!(out1.to_version, 1);
    assert_eq!(out1.applied_versions, vec![1]);
    assert!(out1.backup.is_none());

    // Step 2: upgrade 1 -> 2 with automatic verified v1 backup.
    let out2 = migrate_to_latest(&mut db, &mig_opts).expect("1 -> 2");
    assert_eq!(out2.from_version, 1);
    assert_eq!(out2.to_version, CURRENT_SCHEMA_VERSION);
    assert_eq!(out2.applied_versions, vec![2]);
    let v1_backup = out2.backup.expect("v1 backup before 1 -> 2");
    assert_eq!(v1_backup.from_version, 1);
    assert_eq!(v1_backup.to_version, 2);
    assert!(v1_backup.quick_check_ok);

    // Pre-migration v1 backup must verify cleanly against v1 table rules.
    let backup_report = verify_database_path(&v1_backup.path).expect("verify v1 backup");
    assert!(
        backup_report.ok,
        "v1 backup verify issues: {:?}",
        backup_report.issues
    );
    assert_eq!(backup_report.user_version, 1);
    let expected_v1: Vec<String> = OCX_SCHEMA_V1_TABLES
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    assert_eq!(backup_report.tables, expected_v1);

    // Verify hub_target is WITHOUT ROWID and STRICT.
    let (wr, strict): (i64, i64) = db
        .connection()
        .query_row(
            "SELECT wr, strict FROM pragma_table_list WHERE name = 'hub_target'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("pragma_table_list hub_target");
    assert_eq!(wr, 1, "hub_target must be WITHOUT ROWID");
    assert_eq!(strict, 1, "hub_target must be STRICT");

    // Verify open kind TEXT (custom future kind), UNIQUE(kind, name), ON DELETE RESTRICT, and 7 states.
    db.with_write_tx(|tx| {
        tx.execute(
            "INSERT INTO hub_item
               (id, kind, name, spec_json, secret_refs_json, content_sha256, created_at_ms, updated_at_ms, updated_by_engine)
             VALUES (?1, ?2, ?3, ?4, '[]', 'sha-1', 1700000010001, 1700000010001, 'rust')",
            params!["item-1", "custom_future_kind", "alpha", "{}"],
        )?;
        Ok(())
    })
    .expect("insert custom kind");

    let dup_err = db.with_write_tx(|tx| {
        tx.execute(
            "INSERT INTO hub_item
               (id, kind, name, spec_json, secret_refs_json, content_sha256, created_at_ms, updated_at_ms, updated_by_engine)
             VALUES (?1, ?2, ?3, ?4, '[]', 'sha-2', 1700000010002, 1700000010002, 'rust')",
            params!["item-2", "custom_future_kind", "alpha", "{}"],
        )?;
        Ok(())
    });
    assert!(
        matches!(dup_err, Err(StoreError::Sqlite(_))),
        "UNIQUE(kind, name) must reject duplicate"
    );

    let all_states = [
        "absent",
        "applied",
        "drifted",
        "foreign",
        "shadowed",
        "recovering",
        "unsupported",
    ];
    for (idx, state) in all_states.iter().enumerate() {
        db.with_write_tx(|tx| {
            tx.execute(
                "INSERT INTO hub_target
                   (item_id, client_id, profile_id, target_path, target_key, state, updated_at_ms, updated_by_engine)
                 VALUES (?1, ?2, 'default', '/tmp/client.json', 'k', ?3, 1700000010010, 'rust')",
                params!["item-1", format!("client-{idx}"), state],
            )?;
            Ok(())
        })
        .expect("valid hub_target state must succeed");
    }

    let bad_state = db.with_write_tx(|tx| {
        tx.execute(
            "INSERT INTO hub_target
               (item_id, client_id, profile_id, target_path, target_key, state, updated_at_ms, updated_by_engine)
             VALUES ('item-1', 'client-bad', 'default', '/tmp/client.json', 'k', 'unknown_state', 1700000010011, 'rust')",
            [],
        )?;
        Ok(())
    });
    assert!(
        matches!(bad_state, Err(StoreError::Sqlite(_))),
        "invalid hub_target state must be rejected"
    );

    let restrict_delete = db.with_write_tx(|tx| {
        tx.execute("DELETE FROM hub_item WHERE id = 'item-1'", [])?;
        Ok(())
    });
    assert!(
        matches!(restrict_delete, Err(StoreError::Sqlite(_))),
        "ON DELETE RESTRICT must block deleting hub_item with hub_target rows"
    );

    db.close().expect("close");
    let final_report = verify_database_path(&ocx_db_path(dir.path())).expect("verify v2");
    assert!(final_report.ok, "v2 issues: {:?}", final_report.issues);
    assert_eq!(final_report.user_version, 2);
    let expected_v2: Vec<String> = OCX_SCHEMA_TABLES.iter().map(|s| (*s).to_string()).collect();
    assert_eq!(final_report.tables, expected_v2);
}

#[test]
fn live_bidirectional_rust_and_bun_0_to_1_to_2_hub_parity() {
    let bun_bin = find_bun_binary().expect("bun binary required");
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("native")
        .parent()
        .expect("repo root");
    let dir = tempdir().expect("tempdir");

    // Direction A: Rust initializes v1 only -> Bun migrates 1 -> 2 and inserts hub_item/hub_target -> Rust reads.
    let rust_v1_home = dir.path().join("rust-v1-to-bun-v2");
    let v1_only = embedded_migrations().expect("migrations")[..1].to_vec();
    let mut r_db = open_ocx_db(OpenOptions {
        auto_migrate: false,
        ..OpenOptions::for_home(&rust_v1_home)
    })
    .expect("rust raw open");
    migrate_with_plan(
        &mut r_db,
        &v1_only,
        &MigrationOptions {
            engine: EngineKind::Rust,
            app_version: "2.100.0".to_string(),
            home_id: Some("parity-v1-to-v2".to_string()),
            now_unix_ms: Some(1_700_000_020_000),
        },
        |_| Ok(()),
    )
    .expect("rust init v1");
    r_db.close().expect("close rust v1");

    // Direction B: Bun initializes 0 -> 1 -> 2 and writes hub_item/hub_target -> Rust opens, verifies, and inserts target.
    let bun_v2_home = dir.path().join("bun-v2-to-rust");
    let rust_v1_path = ocx_db_path(&rust_v1_home);
    let bun_v2_path = ocx_db_path(&bun_v2_home);

    let script = r#"
import { openOcxDb } from "./src/state/db/open.ts";
import { verifyOcxDbPath } from "./src/state/db/verify.ts";
import { withWriteTransaction } from "./src/state/db/connection.ts";

const [rustV1Path, bunV2Path] = process.argv.slice(1);

// Upgrade Rust-created v1 DB to v2 via Bun.
const rHandle = openOcxDb({ path: rustV1Path, appVersion: "2.100.0" });
withWriteTransaction(rHandle, db => {
  db.query(
    `INSERT INTO hub_item
       (id, kind, name, spec_json, secret_refs_json, content_sha256, created_at_ms, updated_at_ms, updated_by_engine)
     VALUES ('hub-from-bun', 'mcp_server', 'github', '{"command":"npx"}', '[]', 'sha-bun-1', 1700000020010, 1700000020010, 'ts')`
  ).run();
  db.query(
    `INSERT INTO hub_target
       (item_id, client_id, profile_id, target_path, target_key, state, written_sha256, updated_at_ms, updated_by_engine)
     VALUES ('hub-from-bun', 'claude-code', 'default', '/tmp/claude.json', 'github', 'applied', 'sha-written-1', 1700000020011, 'ts')`
  ).run();
});
rHandle.close();
const rReport = verifyOcxDbPath(rustV1Path);
if (!rReport.ok || rReport.userVersion !== 2) {
  throw new Error("Bun failed v1->v2 verify: " + JSON.stringify(rReport));
}

// Create fresh 0 -> 1 -> 2 DB via Bun.
const bHandle = openOcxDb({ path: bunV2Path, homeId: "bun-v2-home", appVersion: "2.100.0" });
withWriteTransaction(bHandle, db => {
  db.query(
    `INSERT INTO hub_item
       (id, kind, name, spec_json, secret_refs_json, content_sha256, created_at_ms, updated_at_ms, updated_by_engine)
     VALUES ('hub-bun-init', 'instructions', 'global-rules', '{"body":"be precise"}', '[]', 'sha-bun-2', 1700000020020, 1700000020020, 'ts')`
  ).run();
});
bHandle.close();
"#;

    #[expect(
        clippy::disallowed_methods,
        reason = "Integration test invokes local Bun runtime to verify bidirectional 0->1->2 hub migration parity"
    )]
    let output = std::process::Command::new(&bun_bin)
        .current_dir(repo_root)
        .arg("-e")
        .arg(script)
        .arg(&rust_v1_path)
        .arg(&bun_v2_path)
        .output()
        .expect("run bun hub parity");
    assert!(
        output.status.success(),
        "Bun hub parity script failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    // Rust verifies upgraded DB (migration 1 by rust, migration 2 by ts) and reads Bun-written hub rows.
    let upgraded_report = verify_database_path(&rust_v1_path).expect("rust verify upgraded");
    assert!(
        upgraded_report.ok,
        "upgraded issues: {:?}",
        upgraded_report.issues
    );
    assert_eq!(upgraded_report.migrations.len(), 2);
    assert_eq!(upgraded_report.migrations[0].applied_by_engine, "rust");
    assert_eq!(upgraded_report.migrations[1].applied_by_engine, "ts");

    let reopened = open_ocx_db(OpenOptions::for_home(&rust_v1_home)).expect("reopen upgraded");
    let state: String = reopened
        .connection()
        .query_row(
            "SELECT state FROM hub_target WHERE item_id = 'hub-from-bun' AND client_id = 'claude-code'",
            [],
            |row| row.get(0),
        )
        .expect("read hub_target written by bun");
    assert_eq!(state, "applied");
    reopened.close().expect("close reopened");

    // Rust verifies and writes into Bun-created 0 -> 1 -> 2 DB.
    let bun_report = verify_database_path(&bun_v2_path).expect("rust verify bun v2");
    assert!(bun_report.ok, "bun v2 issues: {:?}", bun_report.issues);
    assert_eq!(bun_report.user_version, 2);
    let mut bun_db = open_ocx_db(OpenOptions::for_home(&bun_v2_home)).expect("rust open bun v2");
    bun_db
        .with_write_tx(|tx| {
            tx.execute(
                "INSERT INTO hub_target
                   (item_id, client_id, profile_id, target_path, target_key, state, shadowed_by_path, updated_at_ms, updated_by_engine)
                 VALUES ('hub-bun-init', 'codex', 'default', '/tmp/AGENTS.md', 'global-rules', 'shadowed', '/tmp/AGENTS.override.md', 1700000020030, 'rust')",
                [],
            )?;
            Ok(())
        })
        .expect("rust insert hub_target on bun db");
    bun_db.close().expect("close bun_db");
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
