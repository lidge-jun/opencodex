//! Cross-engine exclusive home ownership (`home-lease.sqlite` + `spend-ledger-owner.sqlite`).
//!
//! Implements the U-20a single-writer protocol from `src/runtime/home-lease.ts`,
//! `src/runtime/writer-epoch.ts`, and `src/lib/spend-ledger-owner.ts` so TypeScript
//! and Rust engines mutually exclude each other with zero byte mutation by the loser.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use rusqlite::{Connection, Error as SqliteError, ErrorCode, OpenFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::errors::{BindError, HostError};
use crate::identity::{
    HolderLiveness, RUNTIME_ENGINE, RuntimeIdentity, current_boot_id, observe_holder_liveness,
    self_owner_scope, self_start_identity,
};
use crate::security::{ensure_private_home_dir, generate_uuid_v4, write_secret_file_atomic};

pub const HOME_LEASE_FILENAME: &str = "home-lease.sqlite";
pub const HOME_LEASE_DESCRIPTOR_FILENAME: &str = "home-lease.json";
pub const SPEND_LEDGER_OWNER_FILENAME: &str = "spend-ledger-owner.sqlite";
pub const FENCE_DATABASE_FILENAME: &str = "config-mutation.sqlite";
pub const STATE_MANIFEST_FILENAME: &str = "state-manifest.json";
pub const HOME_LEASE_WAIT_MS: u64 = 5_000;

const POLL_MS: u64 = 25;
const MAX_DESCRIPTOR_BYTES: u64 = 16 * 1024;
const MAX_WRITER_EPOCH: i64 = (1i64 << 48) - 1;
const SQLITE_SIDECARS: &[&str] = &["-journal", "-wal", "-shm"];

/// Process-local registry of currently held canonical home directories so two
/// `start_server` calls inside one process fail immediately without touching SQLite.
fn active_homes() -> &'static Mutex<HashSet<PathBuf>> {
    static ACTIVE: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeLeaseHolder {
    pub role: String,
    pub engine: String,
    pub pid: u32,
    #[serde(default)]
    pub start_id: Option<String>,
    #[serde(default)]
    pub boot_id: Option<String>,
    #[serde(default)]
    pub owner_scope: Value,
}

impl HomeLeaseHolder {
    pub fn current_server() -> Self {
        Self {
            role: "server".to_owned(),
            engine: RUNTIME_ENGINE.to_owned(),
            pid: std::process::id(),
            start_id: self_start_identity(),
            boot_id: current_boot_id(),
            owner_scope: self_owner_scope(),
        }
    }

    fn same_process(&self, other: &Self) -> bool {
        self.pid == other.pid && self.start_id == other.start_id && self.boot_id == other.boot_id
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeLeaseDescriptor {
    pub schema: u32,
    pub home_id: String,
    pub role: String,
    pub engine: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub build_sha: Option<String>,
    #[serde(default)]
    pub boot_id: Option<String>,
    pub pid: u32,
    #[serde(default)]
    pub start_id: Option<String>,
    pub writer_epoch: i64,
    #[serde(default)]
    pub state_read: BTreeMap<String, [u32; 2]>,
    #[serde(default)]
    pub owner_scope: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine_switch_blocked: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub released: Option<bool>,
}

impl HomeLeaseDescriptor {
    fn for_holder(holder: &HomeLeaseHolder, home_id: String, writer_epoch: i64) -> Self {
        let identity = RuntimeIdentity::current();
        let mut state_read = BTreeMap::new();
        state_read.insert("config".to_owned(), [1, 2]);
        state_read.insert("auth".to_owned(), [1, 1]);
        Self {
            schema: 1,
            home_id,
            role: holder.role.clone(),
            engine: holder.engine.clone(),
            version: identity.version.clone(),
            build_sha: identity.optional_build_sha().map(str::to_owned),
            boot_id: holder.boot_id.clone(),
            pid: holder.pid,
            start_id: holder.start_id.clone(),
            writer_epoch,
            state_read,
            owner_scope: holder.owner_scope.clone(),
            engine_switch_blocked: None,
            released: None,
        }
    }

    fn as_holder(&self) -> HomeLeaseHolder {
        HomeLeaseHolder {
            role: self.role.clone(),
            engine: self.engine.clone(),
            pid: self.pid,
            start_id: self.start_id.clone(),
            boot_id: self.boot_id.clone(),
            owner_scope: self.owner_scope.clone(),
        }
    }
}

/// Non-cloneable proof of exclusive writer ownership over an `$OPENCODEX_HOME`.
///
/// Holds an open `BEGIN EXCLUSIVE` transaction on `home-lease.sqlite` AND an open
/// `BEGIN IMMEDIATE` transaction on `spend-ledger-owner.sqlite` until dropped or
/// explicitly released.
pub struct WriterLease {
    home_dir: PathBuf,
    canonical_home: PathBuf,
    home_id: String,
    writer_epoch: i64,
    holder: HomeLeaseHolder,
    home_db: Option<Connection>,
    spend_db: Option<Connection>,
    released: bool,
}

impl std::fmt::Debug for WriterLease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WriterLease")
            .field("home_dir", &self.home_dir)
            .field("home_id", &self.home_id)
            .field("writer_epoch", &self.writer_epoch)
            .field("released", &self.released)
            .finish()
    }
}

impl WriterLease {
    /// Acquire `home-lease.sqlite` (U-20a) and then `spend-ledger-owner.sqlite`.
    /// On contention, returns immediately if a server is running and leaves zero
    /// byte mutations on disk.
    pub fn acquire(home_dir: &Path) -> Result<Self, HostError> {
        Self::acquire_with_wait(home_dir, HOME_LEASE_WAIT_MS)
    }

    pub fn acquire_with_wait(home_dir: &Path, wait_ms: u64) -> Result<Self, HostError> {
        if !home_dir.exists() {
            ensure_private_home_dir(home_dir)?;
        }
        let canonical_home = fs::canonicalize(home_dir)?;

        // In-process exclusivity check: never mutate disk when this process already owns the home.
        {
            let mut set = active_homes().lock().unwrap_or_else(|e| e.into_inner());
            if !set.insert(canonical_home.clone()) {
                return Err(HostError::Bind(BindError::HomeAlreadyLocked));
            }
        }
        let mut active_guard = InProcessHomeGuard::armed(canonical_home.clone());

        let holder = HomeLeaseHolder::current_server();
        let deadline = Instant::now() + Duration::from_millis(wait_ms);

        loop {
            match try_acquire_once(home_dir, &canonical_home, &holder) {
                Ok(lease) => {
                    active_guard.disarm();
                    return Ok(lease);
                }
                Err(AcquireAttemptError::HomeBusy) => {
                    if held_by_running_server(&canonical_home) || Instant::now() >= deadline {
                        return Err(HostError::Bind(BindError::HomeAlreadyLocked));
                    }
                }
                Err(AcquireAttemptError::SpendLedgerBusy) => {
                    return Err(HostError::Bind(BindError::SpendLedgerBusy));
                }
                Err(AcquireAttemptError::HolderRunning) => {
                    return Err(HostError::Bind(BindError::HomeHolderRunning));
                }
                Err(AcquireAttemptError::FenceWriterOpen) => {
                    if Instant::now() >= deadline {
                        return Err(HostError::Bind(BindError::HomeAlreadyLocked));
                    }
                }
                Err(AcquireAttemptError::Unavailable(detail)) => {
                    return Err(HostError::Bind(BindError::HomeLeaseUnavailable { detail }));
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(HostError::Bind(BindError::HomeAlreadyLocked));
            }
            std::thread::sleep(remaining.min(Duration::from_millis(POLL_MS)));
        }
    }

    pub fn home_id(&self) -> &str {
        &self.home_id
    }

    pub fn writer_epoch(&self) -> i64 {
        self.writer_epoch
    }

    pub fn home_dir(&self) -> &Path {
        &self.home_dir
    }

    pub fn release(mut self) {
        self.release_inner();
    }

    fn has_successor(&self) -> bool {
        if read_fence_epoch(&self.canonical_home).is_some_and(|epoch| epoch > self.writer_epoch) {
            return true;
        }
        read_home_lease_descriptor(&self.canonical_home).is_some_and(|desc| {
            desc.writer_epoch > self.writer_epoch && !desc.as_holder().same_process(&self.holder)
        })
    }

    fn release_inner(&mut self) {
        if self.released {
            return;
        }
        self.released = true;

        let superseded = self.has_successor();

        // 1. Release spend-ledger-owner.sqlite first (reverse acquisition order).
        if let Some(spend_db) = self.spend_db.take() {
            let _ = spend_db.execute_batch("ROLLBACK");
            drop(spend_db);
        }

        // 2. Remove home-lease.json only if not superseded and it still describes this holder.
        if !superseded
            && let Some(desc) = read_home_lease_descriptor(&self.canonical_home)
            && desc.as_holder().same_process(&self.holder)
        {
            let _ = fs::remove_file(self.canonical_home.join(HOME_LEASE_DESCRIPTOR_FILENAME));
        }

        // 3. Clear holder in home-lease.sqlite only if not superseded; otherwise rollback without mutating.
        if let Some(home_db) = self.home_db.take() {
            if !superseded {
                let _ = home_db.execute_batch(
                    "UPDATE home_lease SET holder = NULL WHERE singleton = 1; COMMIT",
                );
            } else {
                let _ = home_db.execute_batch("ROLLBACK");
            }
            drop(home_db);
        }

        active_homes()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.canonical_home);
    }
}

impl Drop for WriterLease {
    fn drop(&mut self) {
        self.release_inner();
    }
}

struct InProcessHomeGuard(Option<PathBuf>);

impl InProcessHomeGuard {
    fn armed(path: PathBuf) -> Self {
        Self(Some(path))
    }

    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for InProcessHomeGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            active_homes()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&path);
        }
    }
}

enum AcquireAttemptError {
    HomeBusy,
    SpendLedgerBusy,
    HolderRunning,
    FenceWriterOpen,
    Unavailable(String),
}

fn probe_existing_spend_owner_free(path: &Path) -> Result<(), AcquireAttemptError> {
    assert_private_sqlite_path_and_sidecars(path)?;
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(map_spend_sqlite_err)?;
    conn.execute_batch("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK")
        .map_err(map_spend_sqlite_err)?;
    Ok(())
}

fn try_acquire_once(
    home_dir: &Path,
    canonical_home: &Path,
    holder: &HomeLeaseHolder,
) -> Result<WriterLease, AcquireAttemptError> {
    let home_lease_path = canonical_home.join(HOME_LEASE_FILENAME);
    let spend_owner_path = canonical_home.join(SPEND_LEDGER_OWNER_FILENAME);

    assert_private_sqlite_path_and_sidecars(&home_lease_path)?;
    if !home_lease_path.exists() {
        // Pre-U-20 legacy server check: if spend-ledger-owner.sqlite already exists and is
        // locked, fail before creating home-lease.sqlite so the loser writes zero bytes
        // without ever unlinking a lock file.
        if spend_owner_path.exists() {
            probe_existing_spend_owner_free(&spend_owner_path)?;
        }
        create_private_empty_file(&home_lease_path)?;
    }

    // Step 1: Acquire EXCLUSIVE lock on home-lease.sqlite BEFORE touching journal or schema,
    // so a contended loser causes zero byte mutation on disk. Never unlink lock files.
    let home_db = open_and_lock_home_lease(&home_lease_path)?;

    // Step 2: Acquire IMMEDIATE lock on spend-ledger-owner.sqlite to block pre-U-20 legacy servers.
    let spend_db = match open_and_lock_spend_owner(&spend_owner_path) {
        Ok(conn) => conn,
        Err(err) => {
            let _ = home_db.execute_batch("ROLLBACK");
            drop(home_db);
            return Err(err);
        }
    };

    // Both SQLite locks are now exclusively held. Normalize home-lease.sqlite journal mode and claim epoch.
    match claim_home_lease_state(canonical_home, &home_db, holder) {
        Ok((home_id, writer_epoch)) => {
            let descriptor = HomeLeaseDescriptor::for_holder(holder, home_id.clone(), writer_epoch);
            publish_descriptor(canonical_home, &descriptor);
            Ok(WriterLease {
                home_dir: home_dir.to_path_buf(),
                canonical_home: canonical_home.to_path_buf(),
                home_id,
                writer_epoch,
                holder: holder.clone(),
                home_db: Some(home_db),
                spend_db: Some(spend_db),
                released: false,
            })
        }
        Err(err) => {
            let _ = spend_db.execute_batch("ROLLBACK");
            drop(spend_db);
            let _ = home_db.execute_batch("ROLLBACK");
            drop(home_db);
            Err(err)
        }
    }
}

fn open_and_lock_home_lease(path: &Path) -> Result<Connection, AcquireAttemptError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(map_home_sqlite_err)?;
    conn.execute_batch("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE")
        .map_err(map_home_sqlite_err)?;
    Ok(conn)
}

fn open_and_lock_spend_owner(path: &Path) -> Result<Connection, AcquireAttemptError> {
    assert_private_sqlite_path_and_sidecars(path)?;
    if !path.exists() {
        create_private_empty_file(path)?;
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(map_spend_sqlite_err)?;
    conn.execute_batch("PRAGMA locking_mode = NORMAL; PRAGMA busy_timeout = 0; BEGIN IMMEDIATE")
        .map_err(map_spend_sqlite_err)?;
    Ok(conn)
}

fn claim_home_lease_state(
    canonical_home: &Path,
    home_db: &Connection,
    holder: &HomeLeaseHolder,
) -> Result<(String, i64), AcquireAttemptError> {
    // Ensure DELETE journal mode (propagating any SQLite error rather than swallowing it).
    let journal_mode: String = home_db
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .map_err(map_home_sqlite_err)?;
    if !journal_mode.eq_ignore_ascii_case("delete") {
        home_db
            .execute_batch("COMMIT; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE")
            .map_err(map_home_sqlite_err)?;
    }

    home_db
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS home_lease (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                home_id TEXT NOT NULL,
                writer_epoch INTEGER NOT NULL,
                holder TEXT
            )",
        )
        .map_err(map_home_sqlite_err)?;

    let previous = read_lease_record(home_db).map_err(map_home_sqlite_err)?;
    if let Some(prev_holder) = &previous.holder
        && !prev_holder.same_process(holder)
        && observe_holder_liveness(
            prev_holder.pid,
            prev_holder.start_id.as_deref(),
            Some(&prev_holder.owner_scope),
            false,
        ) == HolderLiveness::Running
    {
        return Err(AcquireAttemptError::HolderRunning);
    }

    let unlocked = read_home_lease_descriptor(canonical_home);
    let unlocked_claim = unlocked
        .as_ref()
        .filter(|d| d.engine_switch_blocked.is_some());
    if let Some(claim) = unlocked_claim
        && !claim.as_holder().same_process(holder)
        && observe_holder_liveness(
            claim.pid,
            claim.start_id.as_deref(),
            Some(&claim.owner_scope),
            claim.released.unwrap_or(false),
        ) == HolderLiveness::Running
    {
        return Err(AcquireAttemptError::HolderRunning);
    }

    let base_epoch = previous
        .writer_epoch
        .max(unlocked_claim.map_or(0, |d| d.writer_epoch));
    let writer_epoch = claim_next_epoch(canonical_home, base_epoch, POLL_MS)?;

    let home_id = resolve_home_id(canonical_home, &previous, unlocked.as_ref())
        .map_err(|err| AcquireAttemptError::Unavailable(err.to_string()))?;
    let holder_json = serde_json::to_string(holder)
        .map_err(|err| AcquireAttemptError::Unavailable(err.to_string()))?;

    home_db
        .execute(
            "INSERT INTO home_lease (singleton, home_id, writer_epoch, holder) VALUES (1, ?1, ?2, ?3)
             ON CONFLICT (singleton) DO UPDATE SET
               home_id = excluded.home_id,
               writer_epoch = excluded.writer_epoch,
               holder = excluded.holder",
            params![home_id, writer_epoch, holder_json],
        )
        .map_err(map_home_sqlite_err)?;

    // Commit the lease record while keeping EXCLUSIVE locking mode and opening a fresh
    // EXCLUSIVE transaction so other engines/processes immediately receive SQLITE_BUSY.
    home_db
        .execute_batch("COMMIT; BEGIN EXCLUSIVE")
        .map_err(map_home_sqlite_err)?;

    Ok((home_id, writer_epoch))
}

struct LeaseRecord {
    home_id: Option<String>,
    writer_epoch: i64,
    holder: Option<HomeLeaseHolder>,
}

fn read_lease_record(conn: &Connection) -> Result<LeaseRecord, SqliteError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'home_lease'",
            [],
            |row| row.get(0),
        )
        .ok();
    if exists.is_none() {
        return Ok(LeaseRecord {
            home_id: None,
            writer_epoch: 0,
            holder: None,
        });
    }
    let row = conn.query_row(
        "SELECT home_id, writer_epoch, holder FROM home_lease WHERE singleton = 1",
        [],
        |row| {
            let home_id: Option<String> = row.get(0).ok();
            let writer_epoch: i64 = row.get(1).unwrap_or(0);
            let holder_str: Option<String> = row.get(2).ok().flatten();
            Ok((home_id, writer_epoch, holder_str))
        },
    );
    match row {
        Ok((home_id, writer_epoch, holder_str)) => {
            let holder = holder_str
                .as_deref()
                .and_then(|s| serde_json::from_str::<HomeLeaseHolder>(s).ok());
            Ok(LeaseRecord {
                home_id: home_id.filter(|id| is_home_id(id)),
                writer_epoch: if is_writer_epoch(writer_epoch) {
                    writer_epoch
                } else {
                    0
                },
                holder,
            })
        }
        Err(SqliteError::QueryReturnedNoRows) => Ok(LeaseRecord {
            home_id: None,
            writer_epoch: 0,
            holder: None,
        }),
        Err(err) => Err(err),
    }
}

/// Mirror `claimNextEpoch` in `src/runtime/writer-epoch.ts` on `config-mutation.sqlite`.
fn claim_next_epoch(
    canonical_home: &Path,
    lease_epoch: i64,
    wait_ms: u64,
) -> Result<i64, AcquireAttemptError> {
    let path = canonical_home.join(FENCE_DATABASE_FILENAME);
    assert_private_sqlite_path_and_sidecars(&path)?;
    if !path.exists() {
        create_private_empty_file(&path)?;
    }
    let conn = match Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(c) => c,
        Err(err) if is_sqlite_busy(&err) => return Err(AcquireAttemptError::FenceWriterOpen),
        Err(err) if is_sqlite_not_a_db(&err) => return next_writer_epoch(lease_epoch, 0),
        Err(err) => return Err(AcquireAttemptError::Unavailable(err.to_string())),
    };

    enum FenceStepError {
        Sqlite(SqliteError),
        EpochOverflow,
    }

    let setup = (|| -> Result<i64, FenceStepError> {
        conn.execute_batch(&format!("PRAGMA busy_timeout = {wait_ms}"))
            .map_err(FenceStepError::Sqlite)?;
        let mode: String = conn
            .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
            .map_err(FenceStepError::Sqlite)?;
        if mode.eq_ignore_ascii_case("wal") {
            return Err(FenceStepError::Sqlite(SqliteError::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                None,
            )));
        }
        conn.execute_batch("BEGIN IMMEDIATE")
            .map_err(FenceStepError::Sqlite)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS config_generation (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                value INTEGER NOT NULL CHECK (value >= 0)
            );
            INSERT OR IGNORE INTO config_generation (singleton, value) VALUES (1, 0);
            CREATE TABLE IF NOT EXISTS home_writer_epoch (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                value INTEGER NOT NULL
            );",
        )
        .map_err(FenceStepError::Sqlite)?;
        let fence_epoch: i64 = conn
            .query_row(
                "SELECT value FROM home_writer_epoch WHERE singleton = 1",
                [],
                |row| row.get(0),
            )
            .ok()
            .filter(|&v| is_writer_epoch(v))
            .unwrap_or(0);
        let next = lease_epoch.max(fence_epoch).saturating_add(1);
        if !is_writer_epoch(next) {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(FenceStepError::EpochOverflow);
        }
        conn.execute(
            "INSERT INTO home_writer_epoch (singleton, value) VALUES (1, ?1)
             ON CONFLICT (singleton) DO UPDATE SET value = max(value, excluded.value)",
            params![next],
        )
        .map_err(FenceStepError::Sqlite)?;
        conn.execute_batch("COMMIT")
            .map_err(FenceStepError::Sqlite)?;
        Ok(next)
    })();

    match setup {
        Ok(next) => Ok(next),
        Err(FenceStepError::EpochOverflow) => Err(AcquireAttemptError::Unavailable(
            "home writer epoch reached its limit".to_owned(),
        )),
        Err(FenceStepError::Sqlite(err)) if is_sqlite_busy(&err) => {
            Err(AcquireAttemptError::FenceWriterOpen)
        }
        Err(FenceStepError::Sqlite(err)) if is_sqlite_not_a_db(&err) => {
            next_writer_epoch(lease_epoch, 0)
        }
        Err(FenceStepError::Sqlite(err)) => Err(AcquireAttemptError::Unavailable(err.to_string())),
    }
}

fn read_fence_epoch(canonical_home: &Path) -> Option<i64> {
    let path = canonical_home.join(FENCE_DATABASE_FILENAME);
    if !path.exists() {
        return None;
    }
    let conn = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.execute_batch("PRAGMA busy_timeout = 50");
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'home_writer_epoch'",
            [],
            |row| row.get(0),
        )
        .ok();
    exists?;
    conn.query_row(
        "SELECT value FROM home_writer_epoch WHERE singleton = 1",
        [],
        |row| row.get::<_, i64>(0),
    )
    .ok()
    .filter(|&v| is_writer_epoch(v))
}

fn next_writer_epoch(a: i64, b: i64) -> Result<i64, AcquireAttemptError> {
    let next = a.max(b).saturating_add(1);
    if is_writer_epoch(next) {
        Ok(next)
    } else {
        Err(AcquireAttemptError::Unavailable(
            "home writer epoch reached its limit".to_owned(),
        ))
    }
}

fn is_writer_epoch(value: i64) -> bool {
    (1..=MAX_WRITER_EPOCH).contains(&value)
}

fn is_home_id(value: &str) -> bool {
    (8..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn read_manifest_home_id(home: &Path) -> Option<String> {
    let text = fs::read_to_string(home.join(STATE_MANIFEST_FILENAME)).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    val.get("homeId")
        .and_then(Value::as_str)
        .filter(|id| is_home_id(id))
        .map(str::to_owned)
}

fn resolve_home_id(
    home: &Path,
    recorded: &LeaseRecord,
    descriptor: Option<&HomeLeaseDescriptor>,
) -> io::Result<String> {
    if let Some(id) = read_manifest_home_id(home) {
        return Ok(id);
    }
    if let Some(id) = &recorded.home_id {
        return Ok(id.clone());
    }
    if let Some(desc) = descriptor
        && is_home_id(&desc.home_id)
    {
        return Ok(desc.home_id.clone());
    }
    generate_uuid_v4()
}

pub fn read_home_lease_descriptor(home: &Path) -> Option<HomeLeaseDescriptor> {
    let path = home.join(HOME_LEASE_DESCRIPTOR_FILENAME);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.file_type().is_file()
        || meta.file_type().is_symlink()
        || meta.len() > MAX_DESCRIPTOR_BYTES
    {
        return None;
    }
    let text = fs::read_to_string(&path).ok()?;
    let desc = serde_json::from_str::<HomeLeaseDescriptor>(&text).ok()?;
    if desc.schema != 1 || !is_home_id(&desc.home_id) || !is_writer_epoch(desc.writer_epoch) {
        return None;
    }
    Some(desc)
}

fn publish_descriptor(home: &Path, descriptor: &HomeLeaseDescriptor) {
    let Ok(mut text) = serde_json::to_string_pretty(descriptor) else {
        return;
    };
    text.push('\n');
    let target = home.join(HOME_LEASE_DESCRIPTOR_FILENAME);
    if write_secret_file_atomic(home, &target, &text).is_err() {
        let _ = fs::remove_file(&target);
    }
}

fn held_by_running_server(home: &Path) -> bool {
    let Some(desc) = read_home_lease_descriptor(home) else {
        return false;
    };
    desc.role == "server"
        && observe_holder_liveness(
            desc.pid,
            desc.start_id.as_deref(),
            Some(&desc.owner_scope),
            desc.released.unwrap_or(false),
        ) == HolderLiveness::Running
}

fn create_private_empty_file(path: &Path) -> Result<(), AcquireAttemptError> {
    #[cfg(unix)]
    let res = {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)
    };
    #[cfg(not(unix))]
    let res = OpenOptions::new().create_new(true).write(true).open(path);

    match res {
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(AcquireAttemptError::Unavailable(err.to_string())),
    }
    // Recheck after create/AlreadyExists (matches TS preparePrivateSqliteDatabase TOCTOU guard).
    assert_private_entry_or_missing(path)?;
    if !path.exists() {
        return Err(AcquireAttemptError::Unavailable(
            "SQLite storage path disappeared after creation".to_owned(),
        ));
    }
    Ok(())
}

fn assert_private_sqlite_path_and_sidecars(db_path: &Path) -> Result<(), AcquireAttemptError> {
    assert_private_entry_or_missing(db_path)?;
    for suffix in SQLITE_SIDECARS {
        let mut os = db_path.as_os_str().to_os_string();
        os.push(suffix);
        assert_private_entry_or_missing(Path::new(&os))?;
    }
    Ok(())
}

fn assert_private_entry_or_missing(path: &Path) -> Result<(), AcquireAttemptError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(AcquireAttemptError::Unavailable(err.to_string())),
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(AcquireAttemptError::Unavailable(
            "SQLite storage path is not a private regular file".to_owned(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(AcquireAttemptError::Unavailable(
                "SQLite storage path has unexpected hard links".to_owned(),
            ));
        }
        #[cfg(target_os = "linux")]
        if let Ok(self_meta) = fs::metadata("/proc/self")
            && meta.uid() != self_meta.uid()
        {
            return Err(AcquireAttemptError::Unavailable(
                "SQLite storage path is owned by another user".to_owned(),
            ));
        }
    }
    Ok(())
}

fn is_sqlite_busy(err: &SqliteError) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

fn is_sqlite_not_a_db(err: &SqliteError) -> bool {
    matches!(err.sqlite_error_code(), Some(ErrorCode::NotADatabase))
}

fn map_home_sqlite_err(err: SqliteError) -> AcquireAttemptError {
    if is_sqlite_busy(&err) {
        AcquireAttemptError::HomeBusy
    } else {
        AcquireAttemptError::Unavailable(err.to_string())
    }
}

fn map_spend_sqlite_err(err: SqliteError) -> AcquireAttemptError {
    if is_sqlite_busy(&err) {
        AcquireAttemptError::SpendLedgerBusy
    } else {
        AcquireAttemptError::Unavailable(err.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::WriterLease;

    #[test]
    fn writer_lease_is_send_and_not_copy() {
        fn assert_send<T: Send>() {}
        assert_send::<WriterLease>();
    }
}
