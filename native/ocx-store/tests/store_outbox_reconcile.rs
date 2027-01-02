#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};

use ocx_platform::{ocx_db_conflicts_dir, ocx_db_path};
use ocx_store::{
    EngineKind, EnqueueMirrorWriteOptions, LogicalStorePhase, OpenOptions, ReconcileAction,
    ReconcileConflictPolicy, ReconcileStoreOptions, SetStorePhaseOptions, StoreError, StorePhase,
    enqueue_mirror_write, flush_mirror_outbox, get_active_mirror_outbox_on_conn,
    get_store_file_on_conn, get_store_state_on_conn, list_open_conflicts_on_conn,
    mark_outbox_dirty_for_restore_on_conn, open_ocx_db, reconcile_store, reconcile_store_with_hook,
    set_store_phase,
};
use tempfile::tempdir;

#[test]
fn phase_machine_enforces_transitions_and_refuses_credential_stores() {
    let dir = tempdir().expect("tempdir");
    let mut db = open_ocx_db(OpenOptions::for_home(dir.path())).expect("open");

    assert!(
        get_store_state_on_conn(db.connection(), "companion-settings")
            .expect("read")
            .is_none()
    );

    let err = set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::DbOnly,
        &SetStorePhaseOptions::default(),
    )
    .expect_err("direct legacy -> db_only must fail");
    assert!(matches!(err, StoreError::InvalidStorePhase(_)));

    let secret_err = set_store_phase(
        &mut db,
        "auth",
        LogicalStorePhase::Shadow,
        &SetStorePhaseOptions::default(),
    )
    .expect_err("credential store must be refused");
    assert!(matches!(secret_err, StoreError::SecretStoreRefused(_)));

    let s1 = set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::Shadow,
        &SetStorePhaseOptions::default(),
    )
    .expect("legacy -> shadow");
    assert_eq!(s1.previous_phase, LogicalStorePhase::Legacy);
    assert_eq!(s1.state.phase, LogicalStorePhase::Shadow);
    assert_eq!(s1.state.db_phase, StorePhase::Shadow);

    let s2 = set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::Db,
        &SetStorePhaseOptions::default(),
    )
    .expect("shadow -> db");
    assert_eq!(s2.state.phase, LogicalStorePhase::Db);
    assert_eq!(s2.state.db_phase, StorePhase::SqlitePrimary);

    let s3 = set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::DbOnly,
        &SetStorePhaseOptions::default(),
    )
    .expect("db -> db_only");
    assert_eq!(s3.state.db_phase, StorePhase::SqliteOnly);

    db.close().expect("close");
}

#[test]
fn crash_after_rename_recovers_without_conflict_or_self_merge_loop() {
    let dir = tempdir().expect("tempdir");
    let mut db = open_ocx_db(OpenOptions::for_home(dir.path())).expect("open");

    set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::Shadow,
        &SetStorePhaseOptions::default(),
    )
    .expect("shadow");
    set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::Db,
        &SetStorePhaseOptions::default(),
    )
    .expect("db");

    let body_v1 = "{\"theme\":\"dark\"}\n";
    enqueue_mirror_write(
        &mut db,
        &EnqueueMirrorWriteOptions::new("companion-settings", "companion.json", body_v1),
    )
    .expect("enqueue v1");

    let r1 = reconcile_store(
        &mut db,
        &ReconcileStoreOptions::new(dir.path(), "companion-settings", "companion.json"),
    )
    .expect("reconcile v1");
    assert_eq!(r1.action, ReconcileAction::CompletedPendingMirror);
    assert_eq!(
        fs::read_to_string(dir.path().join("companion.json")).expect("read v1"),
        body_v1
    );

    let body_v2 = "{\"theme\":\"light\"}\n";
    let first = enqueue_mirror_write(
        &mut db,
        &EnqueueMirrorWriteOptions::new("companion-settings", "companion.json", "{\"tmp\":1}\n"),
    )
    .expect("enqueue interim");
    let coalesced = enqueue_mirror_write(
        &mut db,
        &EnqueueMirrorWriteOptions::new("companion-settings", "companion.json", body_v2),
    )
    .expect("coalesce v2");
    assert_eq!(coalesced.id, first.id);

    let crash = reconcile_store_with_hook(
        &mut db,
        &ReconcileStoreOptions::new(dir.path(), "companion-settings", "companion.json"),
        |_| {
            Err(StoreError::Io(std::io::Error::other(
                "simulated crash after atomic rename",
            )))
        },
    );
    assert!(crash.is_err());
    assert_eq!(
        fs::read_to_string(dir.path().join("companion.json")).expect("read v2"),
        body_v2
    );

    let recovered = reconcile_store(
        &mut db,
        &ReconcileStoreOptions::new(dir.path(), "companion-settings", "companion.json"),
    )
    .expect("recover");
    assert_eq!(
        recovered.action,
        ReconcileAction::RecoveredSelfInterruptedWrite
    );
    assert!(recovered.conflict_id.is_none());
    assert!(recovered.conflict_backup_path.is_none());
    assert!(!ocx_db_conflicts_dir(dir.path()).exists());
    assert!(
        list_open_conflicts_on_conn(db.connection(), None)
            .expect("conflicts")
            .is_empty()
    );
    assert!(
        get_active_mirror_outbox_on_conn(db.connection(), "companion-settings", "companion.json")
            .expect("outbox")
            .is_none()
    );

    let steady = reconcile_store(
        &mut db,
        &ReconcileStoreOptions::new(dir.path(), "companion-settings", "companion.json"),
    )
    .expect("steady");
    assert_eq!(steady.action, ReconcileAction::InSync);

    // Crash after writing v3, then enqueue v4 before reconcile: must NOT raise a false conflict.
    let body_v3 = "{\"theme\":\"v3\"}\n";
    let body_v4 = "{\"theme\":\"v4\"}\n";
    enqueue_mirror_write(
        &mut db,
        &EnqueueMirrorWriteOptions::new("companion-settings", "companion.json", body_v3),
    )
    .expect("enqueue v3");
    let crash_v3 = reconcile_store_with_hook(
        &mut db,
        &ReconcileStoreOptions::new(dir.path(), "companion-settings", "companion.json"),
        |_| Err(StoreError::Io(std::io::Error::other("crash after v3"))),
    );
    assert!(crash_v3.is_err());

    enqueue_mirror_write(
        &mut db,
        &EnqueueMirrorWriteOptions::new("companion-settings", "companion.json", body_v4),
    )
    .expect("enqueue v4 over processing v3");

    let resolved_v4 = reconcile_store(
        &mut db,
        &ReconcileStoreOptions::new(dir.path(), "companion-settings", "companion.json"),
    )
    .expect("reconcile v4");
    assert_eq!(resolved_v4.action, ReconcileAction::CompletedPendingMirror);
    assert!(resolved_v4.conflict_id.is_none());
    assert_eq!(
        fs::read_to_string(dir.path().join("companion.json")).expect("read v4"),
        body_v4
    );
    assert!(
        list_open_conflicts_on_conn(db.connection(), None)
            .expect("conflicts")
            .is_empty()
    );
    db.close().expect("close");
}

#[test]
fn external_edit_creates_0600_conflict_backup_and_dirty_restore_overwrites_newer_mirror() {
    let dir = tempdir().expect("tempdir");
    let mut db = open_ocx_db(OpenOptions::for_home(dir.path())).expect("open");

    set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::Shadow,
        &SetStorePhaseOptions::default(),
    )
    .expect("shadow");
    set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::Db,
        &SetStorePhaseOptions::default(),
    )
    .expect("db");

    let body_v1 = "{\"theme\":\"v1\"}\n";
    enqueue_mirror_write(
        &mut db,
        &EnqueueMirrorWriteOptions::new("companion-settings", "companion.json", body_v1),
    )
    .expect("enqueue v1");
    flush_mirror_outbox(
        &mut db,
        dir.path(),
        None,
        ReconcileConflictPolicy::DbWinsWithBackup,
        EngineKind::Rust,
        None,
    )
    .expect("flush v1");

    let external = "{\"theme\":\"external-edit\"}\n";
    fs::write(dir.path().join("companion.json"), external).expect("external edit");

    let res = reconcile_store(
        &mut db,
        &ReconcileStoreOptions::new(dir.path(), "companion-settings", "companion.json"),
    )
    .expect("reconcile external");
    assert_eq!(res.action, ReconcileAction::ConflictBackedUpAndReapplied);
    let backup = res.conflict_backup_path.expect("backup path");
    assert_eq!(fs::read_to_string(&backup).expect("read backup"), external);
    assert_eq!(
        fs::read_to_string(dir.path().join("companion.json")).expect("read reapplied"),
        body_v1
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file_mode = fs::metadata(&backup).expect("meta").permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600);
    }

    // Mark outbox dirty (simulating post-restore) and verify newer legacy edit is overwritten without conflict.
    fs::write(
        dir.path().join("companion.json"),
        "{\"theme\":\"newer-legacy\"}\n",
    )
    .expect("write newer legacy");
    db.with_write_tx(|tx| {
        mark_outbox_dirty_for_restore_on_conn(
            tx,
            EngineKind::Rust,
            1_700_000_123_000,
            "post_restore",
        )
    })
    .expect("mark dirty");

    let flushed = flush_mirror_outbox(
        &mut db,
        dir.path(),
        None,
        ReconcileConflictPolicy::DbWinsWithBackup,
        EngineKind::Rust,
        None,
    )
    .expect("flush dirty");
    assert_eq!(flushed.len(), 1);
    assert_eq!(flushed[0].action, ReconcileAction::FlushedDirtyMirror);
    assert_eq!(
        fs::read_to_string(dir.path().join("companion.json")).expect("read restored"),
        body_v1
    );
    db.close().expect("close");
}

#[test]
fn live_cross_language_rust_bun_outbox_and_reconcile_parity() {
    let Some(bun_bin) = find_bun_binary() else {
        eprintln!("skipping cross-language outbox parity test: bun not found on PATH");
        return;
    };

    let dir = tempdir().expect("tempdir");
    let home = dir.path();
    let db_path = ocx_db_path(home);

    // Phase 1: Rust transitions store -> db, enqueues mirror write, and simulates crash right after rename.
    let mut db = open_ocx_db(OpenOptions::for_home(home)).expect("open rust");
    set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::Shadow,
        &SetStorePhaseOptions::default(),
    )
    .expect("shadow");
    set_store_phase(
        &mut db,
        "companion-settings",
        LogicalStorePhase::Db,
        &SetStorePhaseOptions::default(),
    )
    .expect("db");

    let rust_body = "{\"origin\":\"rust\",\"step\":1}\n";
    enqueue_mirror_write(
        &mut db,
        &EnqueueMirrorWriteOptions::new("companion-settings", "companion.json", rust_body),
    )
    .expect("rust enqueue");
    let crash = reconcile_store_with_hook(
        &mut db,
        &ReconcileStoreOptions::new(home, "companion-settings", "companion.json"),
        |_| Err(StoreError::Io(std::io::Error::other("crash before commit"))),
    );
    assert!(crash.is_err());
    db.close().expect("close rust");

    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("native")
        .parent()
        .expect("repo root");

    // Phase 2: Bun opens Rust's ocx.db, recovers the self-interrupted write with zero conflicts,
    // then enqueues a Bun write and introduces a genuine external edit for Rust to reconcile.
    let script = r#"
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  enqueueMirrorWrite,
  getActiveMirrorOutboxOnDb,
  listOpenConflictsOnDb,
  ocxDbPathForHome,
  openOcxDb,
  reconcileStore,
} from "./src/index.ts";

const home = process.argv[1];
const handle = openOcxDb({ path: ocxDbPathForHome(home) });

const rec = reconcileStore(handle, {
  homeDir: home,
  storeId: "companion-settings",
  relPath: "companion.json",
});
if (rec.action !== "recovered_self_interrupted_write") {
  throw new Error("expected recovered_self_interrupted_write, got " + rec.action);
}
if (listOpenConflictsOnDb(handle.db).length !== 0) {
  throw new Error("expected zero conflicts after self-interrupted write recovery");
}
if (getActiveMirrorOutboxOnDb(handle.db, "companion-settings", "companion.json") !== null) {
  throw new Error("expected active outbox cleared after recovery");
}

const bunBody = '{"origin":"bun","step":2}\n';
enqueueMirrorWrite(handle, {
  storeId: "companion-settings",
  relPath: "companion.json",
  pendingBody: bunBody,
});
writeFileSync(join(home, "companion.json"), '{"origin":"external"}\n', "utf8");
handle.close();
"#;

    #[expect(
        clippy::disallowed_methods,
        reason = "Integration test invokes local Bun runtime to verify Rust/TS outbox parity"
    )]
    let output = std::process::Command::new(&bun_bin)
        .current_dir(repo_root)
        .arg("-e")
        .arg(script)
        .arg(home)
        .output()
        .expect("run bun outbox parity script");
    assert!(
        output.status.success(),
        "Bun outbox parity script failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    // Phase 3: Rust opens Bun's updated DB and reconciles the external edit against Bun's pending write.
    let mut reopened = open_ocx_db(OpenOptions::for_home(home)).expect("reopen rust");
    let rust_reconcile = reconcile_store(
        &mut reopened,
        &ReconcileStoreOptions::new(home, "companion-settings", "companion.json"),
    )
    .expect("rust reconcile bun outbox");
    assert_eq!(
        rust_reconcile.action,
        ReconcileAction::ConflictBackedUpAndReapplied
    );
    let conflict_backup = rust_reconcile
        .conflict_backup_path
        .expect("conflict backup");
    assert_eq!(
        fs::read_to_string(&conflict_backup).expect("read backup"),
        "{\"origin\":\"external\"}\n"
    );
    assert_eq!(
        fs::read_to_string(home.join("companion.json")).expect("read bun body"),
        "{\"origin\":\"bun\",\"step\":2}\n"
    );
    assert!(
        get_store_file_on_conn(
            reopened.connection(),
            "companion-settings",
            "companion.json"
        )
        .expect("store_file")
        .is_some()
    );
    assert_eq!(
        list_open_conflicts_on_conn(reopened.connection(), Some("companion-settings"))
            .expect("conflicts")
            .len(),
        1
    );
    reopened.close().expect("close reopened");
    assert!(db_path.exists());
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
