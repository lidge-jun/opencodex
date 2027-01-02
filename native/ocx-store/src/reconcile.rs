//! Crash-safe mirror reconciliation distinguishing self-interrupted writes from external edits.
#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use ocx_platform::{
    atomic_write_private, backup_timestamp_slug, ensure_no_symlink_components, ensure_private_dir,
    now_unix_ms, ocx_db_conflicts_dir,
};
use rusqlite::params;
use serde_json::json;

use crate::outbox::{
    EnqueueMirrorWriteOptions, OutboxEntry, claim_mirror_outbox_on_conn,
    enqueue_mirror_write_on_conn, get_active_mirror_outbox_on_conn,
    list_active_mirror_outbox_on_conn, mark_outbox_done_if_matching_on_conn,
};
use crate::stores::{
    LogicalStorePhase, NewStoreConflict, StoreFileRecord, assert_store_allowed_in_ocx_db,
    get_state_doc_on_conn, get_store_file_on_conn, get_store_state_on_conn,
    read_file_snapshot_if_present_under, record_store_conflict_on_conn, upsert_store_file_on_conn,
    validate_store_rel_path,
};
use crate::{EngineKind, OcxDb, StoreError};

static CONFLICT_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReconcileConflictPolicy {
    DbWinsWithBackup,
    Halt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReconcileAction {
    InSync,
    NoopDbOnly,
    ObservedLegacy,
    RecoveredSelfInterruptedWrite,
    CompletedPendingMirror,
    FlushedDirtyMirror,
    ConflictBackedUpAndReapplied,
    ConflictHalted,
    RestoredMissingMirror,
    MissingMirrorNoDoc,
    SupersededByNewerWrite,
}

impl ReconcileAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InSync => "in_sync",
            Self::NoopDbOnly => "noop_db_only",
            Self::ObservedLegacy => "observed_legacy",
            Self::RecoveredSelfInterruptedWrite => "recovered_self_interrupted_write",
            Self::CompletedPendingMirror => "completed_pending_mirror",
            Self::FlushedDirtyMirror => "flushed_dirty_mirror",
            Self::ConflictBackedUpAndReapplied => "conflict_backed_up_and_reapplied",
            Self::ConflictHalted => "conflict_halted",
            Self::RestoredMissingMirror => "restored_missing_mirror",
            Self::MissingMirrorNoDoc => "missing_mirror_no_doc",
            Self::SupersededByNewerWrite => "superseded_by_newer_write",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ReconcileStoreOptions {
    pub home_dir: PathBuf,
    pub store_id: String,
    pub rel_path: String,
    pub conflicts_dir: Option<PathBuf>,
    pub conflict_policy: ReconcileConflictPolicy,
    pub engine: EngineKind,
    pub now_unix_ms: Option<i64>,
}

impl ReconcileStoreOptions {
    pub fn new(
        home_dir: impl Into<PathBuf>,
        store_id: impl Into<String>,
        rel_path: impl Into<String>,
    ) -> Self {
        Self {
            home_dir: home_dir.into(),
            store_id: store_id.into(),
            rel_path: rel_path.into(),
            conflicts_dir: None,
            conflict_policy: ReconcileConflictPolicy::DbWinsWithBackup,
            engine: EngineKind::Rust,
            now_unix_ms: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconcileResult {
    pub store_id: String,
    pub rel_path: String,
    pub action: ReconcileAction,
    pub outbox_id: Option<i64>,
    pub conflict_id: Option<i64>,
    pub conflict_backup_path: Option<PathBuf>,
    pub committed_sha256: Option<String>,
}

fn sanitize_segment(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_underscore = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
            prev_underscore = false;
        } else if !prev_underscore {
            out.push('_');
            prev_underscore = true;
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "store".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn write_conflict_backup(
    conflicts_dir: &Path,
    conflicts_root: Option<&Path>,
    store_id: &str,
    bytes: &[u8],
    now: i64,
) -> Result<PathBuf, StoreError> {
    if let Some(root) = conflicts_root {
        ensure_no_symlink_components(root, conflicts_dir)?;
    }
    ensure_private_dir(conflicts_dir)?;
    let seq = CONFLICT_SEQ.fetch_add(1, Ordering::Relaxed);
    let stamp = backup_timestamp_slug(now);
    let pid = std::process::id();
    let filename = format!(
        "{}.{stamp}.{pid}.{seq}.conflict",
        sanitize_segment(store_id)
    );
    let path = conflicts_dir.join(filename);
    atomic_write_private(&path, bytes)?;
    Ok(path)
}

fn commit_mirror_receipt(
    db: &mut OcxDb,
    record: &StoreFileRecord,
    outbox_guard: Option<(i64, &str)>,
    now: i64,
    engine: EngineKind,
) -> Result<bool, StoreError> {
    db.with_write_tx(|tx| {
        if let Some((id, expected_payload_json)) = outbox_guard
            && !mark_outbox_done_if_matching_on_conn(tx, id, expected_payload_json, now)?
        {
            return Ok(false);
        }
        upsert_store_file_on_conn(tx, record)?;
        tx.execute(
            "UPDATE store_state
             SET legacy_sha256 = ?1, updated_at_ms = ?2, updated_by_engine = ?3
             WHERE store_id = ?4",
            params![record.sha256, now, engine.as_str(), record.store_id],
        )?;
        Ok(true)
    })
}

fn write_and_snapshot<F>(
    root: &Path,
    path: &Path,
    body: &str,
    after_atomic_write: F,
) -> Result<crate::stores::FileSnapshot, StoreError>
where
    F: FnOnce(&Path) -> Result<(), StoreError>,
{
    ensure_no_symlink_components(root, path)?;
    atomic_write_private(path, body.as_bytes())?;
    after_atomic_write(path)?;
    read_file_snapshot_if_present_under(Some(root), path)?.ok_or_else(|| {
        StoreError::InvalidStorePath(format!(
            "written mirror file vanished at {}",
            path.display()
        ))
    })
}

fn is_self_authored_digest(
    disk_sha: &str,
    base_sha: Option<&str>,
    prior_pending: &[String],
) -> bool {
    base_sha.is_some_and(|base| base == disk_sha) || prior_pending.iter().any(|p| p == disk_sha)
}

struct ReconcileContext<'a> {
    home_dir: &'a Path,
    absolute_path: &'a Path,
    normalized_rel_path: &'a str,
    conflicts_dir: &'a Path,
    conflicts_root: Option<&'a Path>,
    conflict_policy: ReconcileConflictPolicy,
    engine: EngineKind,
    now: i64,
}

fn reconcile_active_outbox<F>(
    db: &mut OcxDb,
    outbox: OutboxEntry,
    ctx: &ReconcileContext<'_>,
    after_atomic_write: F,
) -> Result<ReconcileResult, StoreError>
where
    F: FnOnce(&Path) -> Result<(), StoreError>,
{
    let Some(active) =
        db.with_write_tx(|tx| claim_mirror_outbox_on_conn(tx, outbox.id, ctx.now))?
    else {
        return Ok(ReconcileResult {
            store_id: outbox.payload.store_id,
            rel_path: ctx.normalized_rel_path.to_string(),
            action: ReconcileAction::SupersededByNewerWrite,
            outbox_id: None,
            conflict_id: None,
            conflict_backup_path: None,
            committed_sha256: None,
        });
    };
    let payload = &active.payload;
    let disk = read_file_snapshot_if_present_under(Some(ctx.home_dir), ctx.absolute_path)?;

    if payload.dirty {
        let written = write_and_snapshot(
            ctx.home_dir,
            ctx.absolute_path,
            &payload.pending_body,
            after_atomic_write,
        )?;
        let committed = commit_mirror_receipt(
            db,
            &StoreFileRecord {
                store_id: payload.store_id.clone(),
                rel_path: ctx.normalized_rel_path.to_string(),
                sha256: written.sha256.clone(),
                byte_len: written.byte_len,
                mtime_ms: written.mtime_ms,
                observed_at_ms: ctx.now,
            },
            Some((active.id, &active.payload_json)),
            ctx.now,
            ctx.engine,
        )?;
        return Ok(ReconcileResult {
            store_id: payload.store_id.clone(),
            rel_path: ctx.normalized_rel_path.to_string(),
            action: if committed {
                ReconcileAction::FlushedDirtyMirror
            } else {
                ReconcileAction::SupersededByNewerWrite
            },
            outbox_id: Some(active.id),
            conflict_id: None,
            conflict_backup_path: None,
            committed_sha256: committed.then_some(written.sha256),
        });
    }

    // Self-interrupted mirror write: rename landed before DB commit; finalize without conflict or loop.
    if let Some(ref snap) = disk
        && snap.sha256 == payload.pending_sha256
    {
        let committed = commit_mirror_receipt(
            db,
            &StoreFileRecord {
                store_id: payload.store_id.clone(),
                rel_path: ctx.normalized_rel_path.to_string(),
                sha256: snap.sha256.clone(),
                byte_len: snap.byte_len,
                mtime_ms: snap.mtime_ms,
                observed_at_ms: ctx.now,
            },
            Some((active.id, &active.payload_json)),
            ctx.now,
            ctx.engine,
        )?;
        return Ok(ReconcileResult {
            store_id: payload.store_id.clone(),
            rel_path: ctx.normalized_rel_path.to_string(),
            action: if committed {
                ReconcileAction::RecoveredSelfInterruptedWrite
            } else {
                ReconcileAction::SupersededByNewerWrite
            },
            outbox_id: Some(active.id),
            conflict_id: None,
            conflict_backup_path: None,
            committed_sha256: committed.then(|| snap.sha256.clone()),
        });
    }

    let self_authored = match &disk {
        None => true,
        Some(snap) => is_self_authored_digest(
            &snap.sha256,
            payload.base_sha256.as_deref(),
            &payload.prior_pending_sha256s,
        ),
    };

    if self_authored {
        let written = write_and_snapshot(
            ctx.home_dir,
            ctx.absolute_path,
            &payload.pending_body,
            after_atomic_write,
        )?;
        let committed = commit_mirror_receipt(
            db,
            &StoreFileRecord {
                store_id: payload.store_id.clone(),
                rel_path: ctx.normalized_rel_path.to_string(),
                sha256: written.sha256.clone(),
                byte_len: written.byte_len,
                mtime_ms: written.mtime_ms,
                observed_at_ms: ctx.now,
            },
            Some((active.id, &active.payload_json)),
            ctx.now,
            ctx.engine,
        )?;
        return Ok(ReconcileResult {
            store_id: payload.store_id.clone(),
            rel_path: ctx.normalized_rel_path.to_string(),
            action: if committed {
                ReconcileAction::CompletedPendingMirror
            } else {
                ReconcileAction::SupersededByNewerWrite
            },
            outbox_id: Some(active.id),
            conflict_id: None,
            conflict_backup_path: None,
            committed_sha256: committed.then_some(written.sha256),
        });
    }

    let disk_snap = disk.expect("disk snapshot exists when self_authored is false");
    let backup_path = write_conflict_backup(
        ctx.conflicts_dir,
        ctx.conflicts_root,
        &payload.store_id,
        &disk_snap.bytes,
        ctx.now,
    )?;
    let detail = json!({
        "base_sha256": payload.base_sha256,
        "conflict_backup_path": backup_path.display().to_string(),
        "outbox_id": active.id,
    })
    .to_string();
    let conflict_id = db.with_write_tx(|tx| {
        record_store_conflict_on_conn(
            tx,
            &NewStoreConflict {
                store_id: &payload.store_id,
                entity_key: ctx.normalized_rel_path,
                conflict_kind: "external_edit_during_mirror",
                expected_generation: Some(payload.generation),
                observed_generation: None,
                local_sha256: Some(&payload.pending_sha256),
                remote_sha256: Some(&disk_snap.sha256),
                detail_json: &detail,
                detected_at_ms: ctx.now,
            },
        )
    })?;

    if ctx.conflict_policy == ReconcileConflictPolicy::Halt {
        return Ok(ReconcileResult {
            store_id: payload.store_id.clone(),
            rel_path: ctx.normalized_rel_path.to_string(),
            action: ReconcileAction::ConflictHalted,
            outbox_id: Some(active.id),
            conflict_id: Some(conflict_id),
            conflict_backup_path: Some(backup_path),
            committed_sha256: None,
        });
    }

    let written = write_and_snapshot(
        ctx.home_dir,
        ctx.absolute_path,
        &payload.pending_body,
        after_atomic_write,
    )?;
    let committed = commit_mirror_receipt(
        db,
        &StoreFileRecord {
            store_id: payload.store_id.clone(),
            rel_path: ctx.normalized_rel_path.to_string(),
            sha256: written.sha256.clone(),
            byte_len: written.byte_len,
            mtime_ms: written.mtime_ms,
            observed_at_ms: ctx.now,
        },
        Some((active.id, &active.payload_json)),
        ctx.now,
        ctx.engine,
    )?;
    Ok(ReconcileResult {
        store_id: payload.store_id.clone(),
        rel_path: ctx.normalized_rel_path.to_string(),
        action: if committed {
            ReconcileAction::ConflictBackedUpAndReapplied
        } else {
            ReconcileAction::SupersededByNewerWrite
        },
        outbox_id: Some(active.id),
        conflict_id: Some(conflict_id),
        conflict_backup_path: Some(backup_path),
        committed_sha256: committed.then_some(written.sha256),
    })
}

pub fn reconcile_store(
    db: &mut OcxDb,
    options: &ReconcileStoreOptions,
) -> Result<ReconcileResult, StoreError> {
    reconcile_store_with_hook(db, options, |_| Ok(()))
}

pub fn reconcile_store_with_hook<F>(
    db: &mut OcxDb,
    options: &ReconcileStoreOptions,
    after_atomic_write: F,
) -> Result<ReconcileResult, StoreError>
where
    F: FnOnce(&Path) -> Result<(), StoreError>,
{
    assert_store_allowed_in_ocx_db(&options.store_id)?;
    let (normalized_rel_path, absolute_path) =
        validate_store_rel_path(&options.home_dir, &options.rel_path)?;
    let (conflicts_dir, conflicts_root) = match &options.conflicts_dir {
        Some(custom) => (custom.clone(), None),
        None => (
            ocx_db_conflicts_dir(&options.home_dir),
            Some(options.home_dir.as_path()),
        ),
    };
    let now = options.now_unix_ms.unwrap_or_else(now_unix_ms);

    let state = get_store_state_on_conn(db.connection(), &options.store_id)?;
    let phase = state
        .as_ref()
        .map_or(LogicalStorePhase::Legacy, |row| row.phase);
    let active_outbox =
        get_active_mirror_outbox_on_conn(db.connection(), &options.store_id, &normalized_rel_path)?;

    if phase == LogicalStorePhase::DbOnly {
        return Ok(ReconcileResult {
            store_id: options.store_id.clone(),
            rel_path: normalized_rel_path,
            action: ReconcileAction::NoopDbOnly,
            outbox_id: None,
            conflict_id: None,
            conflict_backup_path: None,
            committed_sha256: None,
        });
    }

    let ctx = ReconcileContext {
        home_dir: &options.home_dir,
        absolute_path: &absolute_path,
        normalized_rel_path: &normalized_rel_path,
        conflicts_dir: &conflicts_dir,
        conflicts_root,
        conflict_policy: options.conflict_policy,
        engine: options.engine,
        now,
    };

    if let Some(outbox) = active_outbox
        && phase == LogicalStorePhase::Db
    {
        return reconcile_active_outbox(db, outbox, &ctx, after_atomic_write);
    }

    let disk = read_file_snapshot_if_present_under(Some(&options.home_dir), &absolute_path)?;

    if matches!(phase, LogicalStorePhase::Legacy | LogicalStorePhase::Shadow) {
        if let Some(ref snap) = disk {
            let _ = commit_mirror_receipt(
                db,
                &StoreFileRecord {
                    store_id: options.store_id.clone(),
                    rel_path: normalized_rel_path.clone(),
                    sha256: snap.sha256.clone(),
                    byte_len: snap.byte_len,
                    mtime_ms: snap.mtime_ms,
                    observed_at_ms: now,
                },
                None,
                now,
                options.engine,
            )?;
        }
        return Ok(ReconcileResult {
            store_id: options.store_id.clone(),
            rel_path: normalized_rel_path,
            action: ReconcileAction::ObservedLegacy,
            outbox_id: None,
            conflict_id: None,
            conflict_backup_path: None,
            committed_sha256: disk.map(|s| s.sha256),
        });
    }

    let recorded_file =
        get_store_file_on_conn(db.connection(), &options.store_id, &normalized_rel_path)?;
    let doc = get_state_doc_on_conn(db.connection(), &options.store_id, &normalized_rel_path)?;
    let expected_sha = recorded_file
        .as_ref()
        .map(|f| f.sha256.clone())
        .or_else(|| state.as_ref().and_then(|s| s.legacy_sha256.clone()))
        .or_else(|| state.as_ref().and_then(|s| s.sqlite_sha256.clone()));

    if let (Some(snap), Some(expected)) = (&disk, &expected_sha)
        && snap.sha256 == *expected
    {
        if doc.as_ref().is_none_or(|d| d.content_sha256 == snap.sha256) {
            return Ok(ReconcileResult {
                store_id: options.store_id.clone(),
                rel_path: normalized_rel_path,
                action: ReconcileAction::InSync,
                outbox_id: None,
                conflict_id: None,
                conflict_backup_path: None,
                committed_sha256: Some(snap.sha256.clone()),
            });
        }
        let doc_ref = doc.expect("checked Some above");
        let enqueued = db.with_write_tx(|tx| {
            let mut opts = EnqueueMirrorWriteOptions::new(
                &options.store_id,
                &normalized_rel_path,
                &doc_ref.payload_json,
            );
            opts.dirty = Some(false);
            opts.reason = Some("catchup_unmirrored_doc".to_string());
            opts.engine = options.engine;
            opts.now_unix_ms = Some(now);
            opts.persist_state_doc = false;
            enqueue_mirror_write_on_conn(tx, &opts)
        })?;
        return reconcile_active_outbox(db, enqueued, &ctx, after_atomic_write);
    }

    let Some(disk_snap) = disk else {
        let Some(doc) = doc else {
            return Ok(ReconcileResult {
                store_id: options.store_id.clone(),
                rel_path: normalized_rel_path,
                action: ReconcileAction::MissingMirrorNoDoc,
                outbox_id: None,
                conflict_id: None,
                conflict_backup_path: None,
                committed_sha256: None,
            });
        };
        let enqueued = db.with_write_tx(|tx| {
            let mut opts = EnqueueMirrorWriteOptions::new(
                &options.store_id,
                &normalized_rel_path,
                &doc.payload_json,
            );
            opts.dirty = Some(false);
            opts.reason = Some("restore_missing_mirror".to_string());
            opts.engine = options.engine;
            opts.now_unix_ms = Some(now);
            opts.persist_state_doc = false;
            enqueue_mirror_write_on_conn(tx, &opts)
        })?;
        let mut completed = reconcile_active_outbox(db, enqueued, &ctx, after_atomic_write)?;
        if completed.action != ReconcileAction::SupersededByNewerWrite {
            completed.action = ReconcileAction::RestoredMissingMirror;
        }
        return Ok(completed);
    };

    let backup_path = write_conflict_backup(
        &conflicts_dir,
        conflicts_root,
        &options.store_id,
        &disk_snap.bytes,
        now,
    )?;
    let detail = json!({
        "conflict_backup_path": backup_path.display().to_string(),
        "expected_sha256": expected_sha,
    })
    .to_string();
    let local_sha = doc
        .as_ref()
        .map(|d| d.content_sha256.as_str())
        .or(expected_sha.as_deref());
    let conflict_id = db.with_write_tx(|tx| {
        record_store_conflict_on_conn(
            tx,
            &NewStoreConflict {
                store_id: &options.store_id,
                entity_key: &normalized_rel_path,
                conflict_kind: "external_edit",
                expected_generation: state.as_ref().map(|s| s.generation),
                observed_generation: None,
                local_sha256: local_sha,
                remote_sha256: Some(&disk_snap.sha256),
                detail_json: &detail,
                detected_at_ms: now,
            },
        )
    })?;

    if options.conflict_policy == ReconcileConflictPolicy::Halt || doc.is_none() {
        return Ok(ReconcileResult {
            store_id: options.store_id.clone(),
            rel_path: normalized_rel_path,
            action: ReconcileAction::ConflictHalted,
            outbox_id: None,
            conflict_id: Some(conflict_id),
            conflict_backup_path: Some(backup_path),
            committed_sha256: None,
        });
    }

    let doc = doc.expect("checked Some above");
    let written = write_and_snapshot(
        &options.home_dir,
        &absolute_path,
        &doc.payload_json,
        after_atomic_write,
    )?;
    let _ = commit_mirror_receipt(
        db,
        &StoreFileRecord {
            store_id: options.store_id.clone(),
            rel_path: normalized_rel_path.clone(),
            sha256: written.sha256.clone(),
            byte_len: written.byte_len,
            mtime_ms: written.mtime_ms,
            observed_at_ms: now,
        },
        None,
        now,
        options.engine,
    )?;
    Ok(ReconcileResult {
        store_id: options.store_id.clone(),
        rel_path: normalized_rel_path,
        action: ReconcileAction::ConflictBackedUpAndReapplied,
        outbox_id: None,
        conflict_id: Some(conflict_id),
        conflict_backup_path: Some(backup_path),
        committed_sha256: Some(written.sha256),
    })
}

pub fn flush_mirror_outbox(
    db: &mut OcxDb,
    home_dir: &Path,
    store_id: Option<&str>,
    conflict_policy: ReconcileConflictPolicy,
    engine: EngineKind,
    now_unix_ms: Option<i64>,
) -> Result<Vec<ReconcileResult>, StoreError> {
    let entries = list_active_mirror_outbox_on_conn(db.connection(), store_id)?;
    let mut results = Vec::with_capacity(entries.len());
    for entry in entries {
        let mut opts =
            ReconcileStoreOptions::new(home_dir, entry.payload.store_id, entry.payload.rel_path);
        opts.conflict_policy = conflict_policy;
        opts.engine = engine;
        opts.now_unix_ms = now_unix_ms;
        results.push(reconcile_store(db, &opts)?);
    }
    Ok(results)
}
