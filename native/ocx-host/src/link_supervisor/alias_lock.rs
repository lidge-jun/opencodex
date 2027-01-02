use std::collections::HashSet;
use std::fmt;
use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::ensure_private_dir;

pub const ALIAS_LOCK_WAIT_MS: u64 = 120_000;
pub const ALIAS_LOCK_POLL_MS: u64 = 250;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AliasLockErrorCode {
    LinkAliasLockBusy,
    LinkAliasLockFailed,
    LinkAliasLockAborted,
}

impl AliasLockErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LinkAliasLockBusy => "link_alias_lock_busy",
            Self::LinkAliasLockFailed => "link_alias_lock_failed",
            Self::LinkAliasLockAborted => "link_alias_lock_aborted",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AliasLockError {
    pub code: AliasLockErrorCode,
    pub detail: Option<String>,
}

impl AliasLockError {
    pub fn new(code: AliasLockErrorCode) -> Self {
        Self { code, detail: None }
    }

    pub fn with_detail(code: AliasLockErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: Some(detail.into()),
        }
    }
}

impl fmt::Display for AliasLockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.detail {
            Some(detail) => write!(f, "{}: {detail}", self.code.as_str()),
            None => f.write_str(self.code.as_str()),
        }
    }
}

impl std::error::Error for AliasLockError {}

pub fn alias_lock_path(alias: &str, lock_dir: &Path) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(alias.to_lowercase().as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    lock_dir.join(format!("{hex}.lock"))
}

fn process_locks() -> &'static Mutex<HashSet<PathBuf>> {
    static LOCKS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn normalize_lock_key(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn open_private_lock_file(path: &Path, lock_dir: &Path) -> io::Result<File> {
    ensure_private_dir(lock_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(super::O_NOFOLLOW)
            .open(path)?;
        let lstat = fs::symlink_metadata(path)?;
        let fstat = file.metadata()?;
        if lstat.file_type().is_symlink()
            || !lstat.file_type().is_file()
            || !fstat.file_type().is_file()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "alias lock file must be a regular file",
            ));
        }
        if fstat.dev() != lstat.dev() || fstat.ino() != lstat.ino() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "alias lock file changed during open",
            ));
        }
        if fstat.nlink() != 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "alias lock file must not be hard-linked",
            ));
        }
        if fstat.uid() != super::current_euid()? {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "alias lock file is owned by another user",
            ));
        }
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        Ok(file)
    }
    #[cfg(not(unix))]
    {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.file_type().is_file() => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "alias lock file must be a regular file",
                ));
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(path)
    }
}

/// Exclusive per-alias lock guard. Releases both the OS lock and in-process guard on drop
/// or explicit `release()`. Deliberately never unlinks the `.lock` inode to avoid lock-inode races.
pub struct AliasLockGuard {
    file: Option<File>,
    key: PathBuf,
    held: bool,
}

impl AliasLockGuard {
    pub fn release(&mut self) {
        if !self.held {
            return;
        }
        self.held = false;
        if let Some(file) = self.file.take() {
            let _ = file.unlock();
        }
        let mut guard = process_locks().lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&self.key);
    }

    pub fn is_held(&self) -> bool {
        self.held
    }
}

impl Drop for AliasLockGuard {
    fn drop(&mut self) {
        self.release();
    }
}

pub fn try_acquire_alias_lock(
    alias: &str,
    lock_dir: &Path,
) -> Result<Option<AliasLockGuard>, AliasLockError> {
    let path = alias_lock_path(alias, lock_dir);
    let file = open_private_lock_file(&path, lock_dir).map_err(|err| {
        AliasLockError::with_detail(AliasLockErrorCode::LinkAliasLockFailed, err.to_string())
    })?;
    let key = normalize_lock_key(&path);
    {
        let mut guard = process_locks().lock().unwrap_or_else(|e| e.into_inner());
        if !guard.insert(key.clone()) {
            return Ok(None);
        }
    }
    match file.try_lock() {
        Ok(()) => Ok(Some(AliasLockGuard {
            file: Some(file),
            key,
            held: true,
        })),
        Err(TryLockError::WouldBlock) => {
            let mut guard = process_locks().lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&key);
            Ok(None)
        }
        Err(TryLockError::Error(err)) => {
            let mut guard = process_locks().lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&key);
            Err(AliasLockError::with_detail(
                AliasLockErrorCode::LinkAliasLockFailed,
                err.to_string(),
            ))
        }
    }
}

#[derive(Debug, Clone)]
pub struct AliasLockOptions {
    pub lock_dir: PathBuf,
    pub wait_ms: u64,
    pub poll_ms: u64,
    pub cancel: Option<CancellationToken>,
}

impl AliasLockOptions {
    pub fn new(lock_dir: impl Into<PathBuf>) -> Self {
        Self {
            lock_dir: lock_dir.into(),
            wait_ms: ALIAS_LOCK_WAIT_MS,
            poll_ms: ALIAS_LOCK_POLL_MS,
            cancel: None,
        }
    }
}

pub async fn acquire_alias_lock(
    alias: &str,
    options: &AliasLockOptions,
) -> Result<AliasLockGuard, AliasLockError> {
    let path = alias_lock_path(alias, &options.lock_dir);
    // Validate directory & lock path up front, failing immediately on symlink/permission errors.
    open_private_lock_file(&path, &options.lock_dir).map_err(|err| {
        AliasLockError::with_detail(AliasLockErrorCode::LinkAliasLockFailed, err.to_string())
    })?;
    let start = tokio::time::Instant::now();
    let deadline = start + Duration::from_millis(options.wait_ms);
    let poll = Duration::from_millis(options.poll_ms.max(1));
    loop {
        if options
            .cancel
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return Err(AliasLockError::new(
                AliasLockErrorCode::LinkAliasLockAborted,
            ));
        }
        if let Some(lock) = try_acquire_alias_lock(alias, &options.lock_dir)? {
            return Ok(lock);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(AliasLockError::new(AliasLockErrorCode::LinkAliasLockBusy));
        }
        if let Some(cancel) = &options.cancel {
            tokio::select! {
                _ = cancel.cancelled() => {
                    return Err(AliasLockError::new(AliasLockErrorCode::LinkAliasLockAborted));
                }
                _ = tokio::time::sleep(poll) => {}
            }
        } else {
            tokio::time::sleep(poll).await;
        }
    }
}

pub async fn acquire_alias_lock_with_clock<N, S, F, A>(
    alias: &str,
    lock_dir: &Path,
    wait_ms: u64,
    poll_ms: u64,
    mut now: N,
    mut sleep: S,
    mut is_aborted: A,
) -> Result<AliasLockGuard, AliasLockError>
where
    N: FnMut() -> u64,
    S: FnMut(u64) -> F,
    F: Future<Output = ()>,
    A: FnMut() -> bool,
{
    let path = alias_lock_path(alias, lock_dir);
    open_private_lock_file(&path, lock_dir).map_err(|err| {
        AliasLockError::with_detail(AliasLockErrorCode::LinkAliasLockFailed, err.to_string())
    })?;
    let deadline = now().saturating_add(wait_ms);
    loop {
        if is_aborted() {
            return Err(AliasLockError::new(
                AliasLockErrorCode::LinkAliasLockAborted,
            ));
        }
        if let Some(lock) = try_acquire_alias_lock(alias, lock_dir)? {
            return Ok(lock);
        }
        if now() >= deadline {
            return Err(AliasLockError::new(AliasLockErrorCode::LinkAliasLockBusy));
        }
        sleep(poll_ms).await;
        if is_aborted() {
            return Err(AliasLockError::new(
                AliasLockErrorCode::LinkAliasLockAborted,
            ));
        }
    }
}

pub async fn with_alias_lock<T, Fut, F>(
    alias: &str,
    options: &AliasLockOptions,
    action: F,
) -> Result<T, AliasLockError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = T>,
{
    let mut lock = acquire_alias_lock(alias, options).await?;
    let result = action().await;
    lock.release();
    Ok(result)
}
