//! Durable per-task advisor consultation budget with non-sliding 24h windows.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Non-sliding budget window duration (24 hours in milliseconds).
pub const ADVISOR_BUDGET_WINDOW_MS: i64 = 86_400_000;
/// Maximum number of concurrently live tasks tracked in one budget file.
pub const ADVISOR_BUDGET_MAX_LIVE_TASKS: usize = 512;
/// Default budget filename inside `$OPENCODEX_HOME`.
pub const ADVISOR_BUDGET_FILENAME: &str = "advisor-budget.sqlite";

const MAX_BUDGET_FILE_BYTES: u64 = 2 * 1024 * 1024;
const SQLITE_MAGIC: &[u8] = b"SQLite format 3\0";
const LEDGER_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetDenyReason {
    Exhausted,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetReservation {
    Ok { used: u32 },
    Denied { reason: BudgetDenyReason },
}

impl BudgetReservation {
    pub fn is_ok(self) -> bool {
        matches!(self, Self::Ok { .. })
    }
}

/// Persistent per-task advisor consultation budget authority.
pub trait AdvisorTaskBudget: Send + Sync {
    /// Reserve one consultation BEFORE dispatch. Never refunded on failure.
    fn reserve(&self, task: &str, limit: u32, now_ms: i64) -> BudgetReservation;

    /// Read-only probe: true only when the live allowance is already spent.
    /// Missing, unreadable, symlinked, or locked budgets return `false` so
    /// visibility never fails closed; `reserve` stays authoritative.
    fn exhausted(&self, task: &str, limit: u32, now_ms: i64) -> bool;
}

/// Domain-separated SHA-256 task key matching `src/advisor/budget.ts`.
/// Only digests, counts, and expiry timestamps reach disk.
pub fn budget_task_key(task: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"advisor-budget\0");
    hasher.update(task.as_bytes());
    hex_encode(&hasher.finalize())
}

pub fn default_budget_path(config_dir: &Path) -> PathBuf {
    config_dir.join(ADVISOR_BUDGET_FILENAME)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct BudgetTaskEntry {
    used: u32,
    expires: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedBudgetLedger {
    version: u32,
    tasks: BTreeMap<String, BudgetTaskEntry>,
}

impl Default for PersistedBudgetLedger {
    fn default() -> Self {
        Self {
            version: LEDGER_VERSION,
            tasks: BTreeMap::new(),
        }
    }
}

/// File-backed budget store with lazy open (zero disk I/O until `reserve`).
#[derive(Debug, Clone)]
pub struct FileAdvisorTaskBudget {
    path: PathBuf,
}

impl FileAdvisorTaskBudget {
    /// Construct a handle without touching the filesystem.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

fn process_budget_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

struct LockFileGuard {
    _file: File,
}

impl LockFileGuard {
    /// Acquire a kernel-managed non-blocking advisory lock so process crashes
    /// (`SIGKILL`/OOM) release the lock automatically instead of leaving a stale lockfile.
    fn acquire(budget_path: &Path) -> io::Result<Self> {
        let mut lock_os = budget_path.as_os_str().to_os_string();
        lock_os.push(".lock");
        let lock_path = PathBuf::from(lock_os);
        if let Ok(meta) = fs::symlink_metadata(&lock_path)
            && !is_safe_regular_file(&meta)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "budget lock path is not an unlinked regular file",
            ));
        }
        let mut opts = OpenOptions::new();
        opts.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&lock_path)?;
        let fd_meta = file.metadata()?;
        if !is_safe_regular_file(&fd_meta) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "budget lock changed to unsafe type during open",
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            let path_meta = fs::symlink_metadata(&lock_path)?;
            if !is_safe_regular_file(&path_meta)
                || fd_meta.dev() != path_meta.dev()
                || fd_meta.ino() != path_meta.ino()
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "budget lock replaced during open",
                ));
            }
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.try_lock().map_err(|_| {
            io::Error::new(
                io::ErrorKind::WouldBlock,
                "budget lock is held by another process",
            )
        })?;
        Ok(Self { _file: file })
    }
}

impl AdvisorTaskBudget for FileAdvisorTaskBudget {
    fn exhausted(&self, task: &str, limit: u32, now_ms: i64) -> bool {
        if limit == 0 {
            return true;
        }
        let Ok(meta) = fs::symlink_metadata(&self.path) else {
            return false;
        };
        if !is_safe_regular_file(&meta) || meta.len() > MAX_BUDGET_FILE_BYTES {
            return false;
        }
        let Ok(ledger) = read_verified_ledger(&self.path, &meta) else {
            return false;
        };
        let key = budget_task_key(task);
        ledger
            .tasks
            .get(&key)
            .is_some_and(|entry| entry.expires > now_ms && entry.used >= limit)
    }

    fn reserve(&self, task: &str, limit: u32, now_ms: i64) -> BudgetReservation {
        if limit == 0 {
            return BudgetReservation::Denied {
                reason: BudgetDenyReason::Exhausted,
            };
        }
        let _guard = process_budget_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match self.reserve_locked(task, limit, now_ms) {
            Ok(res) => res,
            Err(_) => BudgetReservation::Denied {
                reason: BudgetDenyReason::Unavailable,
            },
        }
    }
}

impl FileAdvisorTaskBudget {
    fn reserve_locked(&self, task: &str, limit: u32, now_ms: i64) -> io::Result<BudgetReservation> {
        let parent = self
            .path
            .parent()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "budget path has no dir"))?;
        ensure_private_dir(parent)?;

        // Reject existing symlinks / hardlinks / non-regular targets before acquiring or mutating.
        if let Ok(meta) = fs::symlink_metadata(&self.path)
            && !is_safe_regular_file(&meta)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "budget file is not an unlinked regular file",
            ));
        }

        let _file_lock = LockFileGuard::acquire(&self.path)?;

        let mut ledger = match fs::symlink_metadata(&self.path) {
            Ok(meta) => {
                if !is_safe_regular_file(&meta) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "budget file changed to unsafe type",
                    ));
                }
                if meta.len() == 0 {
                    PersistedBudgetLedger::default()
                } else {
                    read_verified_ledger(&self.path, &meta)?
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => PersistedBudgetLedger::default(),
            Err(err) => return Err(err),
        };

        // Prune expired windows (expires <= now_ms).
        ledger.tasks.retain(|_, entry| entry.expires > now_ms);

        let key = budget_task_key(task);
        if let Some(current) = ledger.tasks.get(&key)
            && current.used >= limit
        {
            return Ok(BudgetReservation::Denied {
                reason: BudgetDenyReason::Exhausted,
            });
        }

        // Never evict a live task to make room: that would reset its spending limit.
        if !ledger.tasks.contains_key(&key) && ledger.tasks.len() >= ADVISOR_BUDGET_MAX_LIVE_TASKS {
            return Ok(BudgetReservation::Denied {
                reason: BudgetDenyReason::Unavailable,
            });
        }

        let new_used = if let Some(entry) = ledger.tasks.get_mut(&key) {
            // Non-sliding 24h window: preserve original `expires`, monotonically bump `used`.
            entry.used = entry.used.saturating_add(1);
            entry.used
        } else {
            let expires = now_ms.saturating_add(ADVISOR_BUDGET_WINDOW_MS);
            ledger
                .tasks
                .insert(key, BudgetTaskEntry { used: 1, expires });
            1
        };

        write_atomic_private(&self.path, &ledger)?;
        Ok(BudgetReservation::Ok { used: new_used })
    }
}

/// In-memory task budget for tests and ephemeral runtimes (never touches disk).
#[derive(Debug, Default)]
pub struct MemoryAdvisorTaskBudget {
    tasks: Mutex<BTreeMap<String, BudgetTaskEntry>>,
}

impl MemoryAdvisorTaskBudget {
    pub fn new() -> Self {
        Self::default()
    }
}

impl AdvisorTaskBudget for MemoryAdvisorTaskBudget {
    fn reserve(&self, task: &str, limit: u32, now_ms: i64) -> BudgetReservation {
        if limit == 0 {
            return BudgetReservation::Denied {
                reason: BudgetDenyReason::Exhausted,
            };
        }
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.retain(|_, entry| entry.expires > now_ms);
        let key = budget_task_key(task);
        if let Some(entry) = tasks.get(&key)
            && entry.used >= limit
        {
            return BudgetReservation::Denied {
                reason: BudgetDenyReason::Exhausted,
            };
        }
        if !tasks.contains_key(&key) && tasks.len() >= ADVISOR_BUDGET_MAX_LIVE_TASKS {
            return BudgetReservation::Denied {
                reason: BudgetDenyReason::Unavailable,
            };
        }
        let used = if let Some(entry) = tasks.get_mut(&key) {
            entry.used = entry.used.saturating_add(1);
            entry.used
        } else {
            tasks.insert(
                key,
                BudgetTaskEntry {
                    used: 1,
                    expires: now_ms.saturating_add(ADVISOR_BUDGET_WINDOW_MS),
                },
            );
            1
        };
        BudgetReservation::Ok { used }
    }

    fn exhausted(&self, task: &str, limit: u32, now_ms: i64) -> bool {
        if limit == 0 {
            return true;
        }
        let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let key = budget_task_key(task);
        tasks
            .get(&key)
            .is_some_and(|entry| entry.expires > now_ms && entry.used >= limit)
    }
}

fn is_safe_regular_file(meta: &fs::Metadata) -> bool {
    if !meta.file_type().is_file() || meta.file_type().is_symlink() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return false;
        }
    }
    true
}

fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let meta = fs::symlink_metadata(dir)?;
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "budget directory must be a real directory",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn read_verified_ledger(
    path: &Path,
    expected_meta: &fs::Metadata,
) -> io::Result<PersistedBudgetLedger> {
    if expected_meta.len() > MAX_BUDGET_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "budget file exceeds size cap",
        ));
    }
    let file = File::open(path)?;
    let fd_meta = file.metadata()?;
    if !is_safe_regular_file(&fd_meta) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "budget file changed during open",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fd_meta.dev() != expected_meta.dev() || fd_meta.ino() != expected_meta.ino() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "budget file replaced during open",
            ));
        }
    }
    let mut raw = Vec::new();
    file.take(MAX_BUDGET_FILE_BYTES + 1).read_to_end(&mut raw)?;
    if raw.len() as u64 > MAX_BUDGET_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "budget file exceeds size cap",
        ));
    }
    if raw.starts_with(SQLITE_MAGIC) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "budget file is a legacy SQLite binary database",
        ));
    }
    let ledger: PersistedBudgetLedger = serde_json::from_slice(&raw)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    if ledger.version != LEDGER_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported budget ledger version",
        ));
    }
    Ok(ledger)
}

fn write_atomic_private(path: &Path, ledger: &PersistedBudgetLedger) -> io::Result<()> {
    let encoded = serde_json::to_vec(ledger)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    let mut nonce = [0u8; 8];
    getrandom::fill(&mut nonce).map_err(|err| io::Error::other(format!("CSPRNG failed: {err}")))?;
    let suffix = format!(".{}.{}.tmp", std::process::id(), hex_encode(&nonce));
    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(suffix);
    let tmp_path = PathBuf::from(tmp_os);

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = (|| -> io::Result<()> {
        let mut file = opts.open(&tmp_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(&encoded)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    // Re-check destination is not a symlink right before rename.
    if let Ok(meta) = fs::symlink_metadata(path)
        && !is_safe_regular_file(&meta)
    {
        let _ = fs::remove_file(&tmp_path);
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "destination changed to unsafe file before rename",
        ));
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
