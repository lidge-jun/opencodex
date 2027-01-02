use crate::error::CredentialError;
use crate::fs_atomic::{
    assert_private_sqlite_path, ensure_private_dir, harden_file_0600, open_private_rw_file,
};
use crate::hash::is_credential_grant;
use rusqlite::{Connection, ErrorCode, OpenFlags};
use std::fs::{File, TryLockError};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

pub const DEFAULT_LOCK_TIMEOUT: Duration = Duration::from_secs(60);
pub const DEFAULT_STORE_LOCK_TIMEOUT: Duration = Duration::from_secs(30);
const LEASE_DIRECTORY: &str = "credential-lease";
const POLL_MIN_MS: u64 = 15;
const POLL_MAX_MS: u64 = 75;

pub fn credential_lease_sqlite_path(home: &Path, grant: &str) -> Result<PathBuf, CredentialError> {
    if !is_credential_grant(grant) {
        return Err(CredentialError::InvalidInput(
            "invalid credential grant".to_owned(),
        ));
    }
    Ok(home.join(LEASE_DIRECTORY).join(format!("{grant}.sqlite")))
}

pub fn credential_bundle_lock_path(home: &Path, grant: &str) -> Result<PathBuf, CredentialError> {
    if !is_credential_grant(grant) {
        return Err(CredentialError::InvalidInput(
            "invalid credential grant".to_owned(),
        ));
    }
    Ok(home.join(LEASE_DIRECTORY).join(format!("{grant}.lock")))
}

fn store_lock_path(home: &Path, store_name: &str) -> PathBuf {
    home.join(LEASE_DIRECTORY)
        .join(format!("store-{store_name}.lock"))
}

#[derive(Debug)]
pub struct BundleLock {
    grant: String,
    os_file: Option<File>,
    sqlite_conn: Option<Connection>,
}

impl BundleLock {
    pub fn grant(&self) -> &str {
        &self.grant
    }

    pub fn release(mut self) {
        self.release_inner();
    }

    fn release_inner(&mut self) {
        if let Some(conn) = self.sqlite_conn.take() {
            let _ = conn.execute_batch("ROLLBACK");
            drop(conn);
        }
        // Never unlink the OS lock file so concurrent contenders share the same inode.
        if let Some(file) = self.os_file.take() {
            let _ = file.unlock();
            drop(file);
        }
    }
}

impl Drop for BundleLock {
    fn drop(&mut self) {
        self.release_inner();
    }
}

/// OS-released exclusive store lock serializing read-modify-write mutations on `auth.json`
/// or `codex-accounts.json` across concurrent grants and processes.
#[derive(Debug)]
pub struct StoreLock {
    os_file: Option<File>,
}

impl Drop for StoreLock {
    fn drop(&mut self) {
        if let Some(file) = self.os_file.take() {
            let _ = file.unlock();
            drop(file);
        }
    }
}

pub fn acquire_store_lock(
    home: &Path,
    store_name: &str,
    timeout: Duration,
) -> Result<StoreLock, CredentialError> {
    ensure_private_dir(&home.join(LEASE_DIRECTORY))?;
    let path = store_lock_path(home, store_name);
    let started = Instant::now();
    let mut poll_ms = POLL_MIN_MS;
    loop {
        let file = open_private_rw_file(&path)?;
        match file.try_lock() {
            Ok(()) => {
                return Ok(StoreLock {
                    os_file: Some(file),
                });
            }
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(err)) => {
                return Err(CredentialError::Io(format!(
                    "store lock {}: {err}",
                    path.display()
                )));
            }
        }
        let elapsed = started.elapsed();
        if elapsed >= timeout {
            return Err(CredentialError::Retryable {
                code: "CREDENTIAL_STORE_LOCK_BUSY",
                message: format!(
                    "store lock for {store_name} timed out after {}ms",
                    elapsed.as_millis()
                ),
            });
        }
        let remaining = timeout.saturating_sub(elapsed);
        thread::sleep(remaining.min(Duration::from_millis(poll_ms)));
        poll_ms = (poll_ms + 10).min(POLL_MAX_MS);
    }
}

fn is_sqlite_busy(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

fn try_acquire_once(home: &Path, grant: &str) -> Result<Option<BundleLock>, CredentialError> {
    let lease_dir = home.join(LEASE_DIRECTORY);
    ensure_private_dir(&lease_dir)?;

    let lock_path = credential_bundle_lock_path(home, grant)?;
    let os_file = open_private_rw_file(&lock_path)?;
    match os_file.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Ok(None),
        Err(TryLockError::Error(err)) => {
            return Err(CredentialError::Io(format!(
                "os lock {}: {err}",
                lock_path.display()
            )));
        }
    }

    let sqlite_path = credential_lease_sqlite_path(home, grant)?;
    if let Err(err) = assert_private_sqlite_path(&sqlite_path) {
        let _ = os_file.unlock();
        return Err(err);
    }
    let conn = match Connection::open_with_flags(
        &sqlite_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    ) {
        Ok(conn) => conn,
        Err(err) => {
            let _ = os_file.unlock();
            if is_sqlite_busy(&err) {
                return Ok(None);
            }
            return Err(CredentialError::Sqlite(format!(
                "open lease sqlite {}: {err}",
                sqlite_path.display()
            )));
        }
    };
    if let Err(err) = harden_file_0600(&sqlite_path) {
        drop(conn);
        let _ = os_file.unlock();
        return Err(err);
    }

    if let Err(err) = conn.execute_batch("PRAGMA busy_timeout=0;") {
        drop(conn);
        let _ = os_file.unlock();
        if is_sqlite_busy(&err) {
            return Ok(None);
        }
        return Err(CredentialError::Sqlite(format!(
            "lease pragma busy_timeout: {err}"
        )));
    }

    let journal_mode: Result<String, rusqlite::Error> =
        conn.query_row("PRAGMA journal_mode=DELETE;", [], |row| row.get(0));
    match journal_mode {
        Ok(mode) if mode.eq_ignore_ascii_case("delete") => {}
        Ok(other) => {
            drop(conn);
            let _ = os_file.unlock();
            return Err(CredentialError::Sqlite(format!(
                "credential lease requires rollback-journal mode, got {other}"
            )));
        }
        Err(err) => {
            drop(conn);
            let _ = os_file.unlock();
            if is_sqlite_busy(&err) {
                return Ok(None);
            }
            return Err(CredentialError::Sqlite(format!(
                "lease pragma journal_mode: {err}"
            )));
        }
    }

    if let Err(err) = conn.execute_batch("BEGIN EXCLUSIVE;") {
        drop(conn);
        let _ = os_file.unlock();
        if is_sqlite_busy(&err) {
            return Ok(None);
        }
        return Err(CredentialError::Sqlite(format!(
            "lease BEGIN EXCLUSIVE: {err}"
        )));
    }

    Ok(Some(BundleLock {
        grant: grant.to_owned(),
        os_file: Some(os_file),
        sqlite_conn: Some(conn),
    }))
}

pub fn try_acquire_bundle_lock(
    home: &Path,
    grant: &str,
) -> Result<Option<BundleLock>, CredentialError> {
    try_acquire_once(home, grant)
}

pub fn acquire_bundle_lock(
    home: &Path,
    grant: &str,
    timeout: Duration,
) -> Result<BundleLock, CredentialError> {
    let started = Instant::now();
    let mut poll_ms = POLL_MIN_MS;
    loop {
        if let Some(lock) = try_acquire_once(home, grant)? {
            return Ok(lock);
        }
        let elapsed = started.elapsed();
        if elapsed >= timeout {
            return Err(CredentialError::LockTimeout {
                grant: grant.to_owned(),
                waited_ms: elapsed.as_millis() as u64,
            });
        }
        let remaining = timeout.saturating_sub(elapsed);
        let sleep_for = remaining.min(Duration::from_millis(poll_ms));
        thread::sleep(sleep_for);
        poll_ms = (poll_ms + 10).min(POLL_MAX_MS);
    }
}
