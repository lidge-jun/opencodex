//! Atomic `VACUUM INTO` backups verified with `PRAGMA quick_check` prior to schema migrations.
#![forbid(unsafe_code)]

use std::fs::{self, OpenOptions as FsOpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use ocx_platform::{
    backup_timestamp_slug, ensure_not_symlink, ensure_private_dir, now_unix_ms,
    set_private_file_permissions, sha256_file, sync_dir,
};
use rusqlite::Connection;

use crate::conn::{read_connection_version_state, read_sqlite_without_writing};
use crate::{OCX_APPLICATION_ID, StoreError};

static BACKUP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct BackupOptions {
    pub backup_dir: PathBuf,
    pub from_version: i32,
    pub to_version: i32,
    pub now_unix_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupReceipt {
    pub path: PathBuf,
    pub sha256: String,
    pub byte_len: u64,
    pub from_version: i32,
    pub to_version: i32,
    pub quick_check_ok: bool,
}

pub fn create_verified_backup(
    conn: &Connection,
    options: &BackupOptions,
) -> Result<BackupReceipt, StoreError> {
    create_verified_backup_with_hook(conn, options, |_| Ok(()))
}

/// Create and verify an atomic `VACUUM INTO` backup with an optional hook for fault injection tests.
pub fn create_verified_backup_with_hook<F>(
    conn: &Connection,
    options: &BackupOptions,
    after_vacuum_hook: F,
) -> Result<BackupReceipt, StoreError>
where
    F: FnOnce(&Path) -> Result<(), StoreError>,
{
    ensure_not_symlink(&options.backup_dir)
        .map_err(|err| StoreError::BackupFailed(format!("unsafe backup dir: {err}")))?;
    ensure_private_dir(&options.backup_dir)
        .map_err(|err| StoreError::BackupFailed(format!("cannot create backup dir: {err}")))?;

    let timestamp = backup_timestamp_slug(options.now_unix_ms.unwrap_or_else(now_unix_ms));
    let pid = std::process::id();
    let seq = BACKUP_SEQ.fetch_add(1, Ordering::Relaxed);
    let stem = format!(
        "ocx.v{}-to-v{}.{timestamp}.{pid}.{seq}",
        options.from_version, options.to_version
    );
    let temp_path = options.backup_dir.join(format!(".{stem}.sqlite.tmp"));
    let final_path = options.backup_dir.join(format!("{stem}.sqlite"));

    let temp_str = temp_path
        .to_str()
        .ok_or_else(|| StoreError::BackupFailed("backup path is not valid UTF-8".to_string()))?;

    let source_state = read_connection_version_state(conn)?;

    let staged_result = (|| -> Result<BackupReceipt, StoreError> {
        ensure_not_symlink(&temp_path)
            .map_err(|err| StoreError::BackupFailed(format!("unsafe staged backup path: {err}")))?;
        conn.execute("VACUUM INTO ?1", [temp_str])
            .map_err(|err| StoreError::BackupFailed(format!("VACUUM INTO failed: {err}")))?;

        set_private_file_permissions(&temp_path)
            .map_err(|err| StoreError::BackupFailed(format!("chmod backup failed: {err}")))?;

        after_vacuum_hook(&temp_path)?;

        verify_backup_file(
            &temp_path,
            options.from_version,
            source_state.application_id,
        )?;

        // Windows FlushFileBuffers requires GENERIC_WRITE, so open read+write for sync_all.
        let file = FsOpenOptions::new()
            .read(true)
            .write(true)
            .open(&temp_path)
            .map_err(|err| StoreError::BackupFailed(format!("open staged backup failed: {err}")))?;
        file.sync_all().map_err(|err| {
            StoreError::BackupFailed(format!("fsync staged backup failed: {err}"))
        })?;
        let byte_len = file
            .metadata()
            .map_err(|err| StoreError::BackupFailed(format!("stat staged backup failed: {err}")))?
            .len();
        drop(file);

        let sha256 = sha256_file(&temp_path)
            .map_err(|err| StoreError::BackupFailed(format!("hash staged backup failed: {err}")))?;

        fs::rename(&temp_path, &final_path)
            .map_err(|err| StoreError::BackupFailed(format!("rename backup failed: {err}")))?;
        sync_dir(&options.backup_dir)
            .map_err(|err| StoreError::BackupFailed(format!("sync backup dir failed: {err}")))?;

        Ok(BackupReceipt {
            path: final_path,
            sha256,
            byte_len,
            from_version: options.from_version,
            to_version: options.to_version,
            quick_check_ok: true,
        })
    })();

    if staged_result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    staged_result
}

fn verify_backup_file(
    path: &Path,
    expected_user_version: i32,
    expected_application_id: i32,
) -> Result<(), StoreError> {
    read_sqlite_without_writing(path, |reader| {
        let mut stmt = reader.prepare("PRAGMA quick_check")?;
        let rows: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        if rows != ["ok"] {
            return Err(StoreError::BackupFailed(format!(
                "backup PRAGMA quick_check failed: {rows:?}"
            )));
        }

        let state = read_connection_version_state(reader)?;
        if state.user_version != expected_user_version {
            return Err(StoreError::BackupFailed(format!(
                "backup user_version {} does not match source {}",
                state.user_version, expected_user_version
            )));
        }
        let expected_app = if expected_application_id == 0 {
            OCX_APPLICATION_ID
        } else {
            expected_application_id
        };
        if (expected_application_id != 0 || expected_user_version >= 1)
            && state.application_id != expected_app
        {
            return Err(StoreError::BackupFailed(format!(
                "backup application_id {} does not match expected {}",
                state.application_id, expected_app
            )));
        }
        Ok(())
    })
    .map_err(|err| match err {
        StoreError::BackupFailed(_) => err,
        other => StoreError::BackupFailed(format!("backup verification failed: {other}")),
    })
}
