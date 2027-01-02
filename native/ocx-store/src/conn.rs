//! SQLite connection configuration, BEGIN IMMEDIATE write transactions, and safe WAL close.
#![forbid(unsafe_code)]

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use ocx_platform::{file_size, shm_path, sqlite_file_uri, wal_path};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};

use crate::{CURRENT_SCHEMA_VERSION, OCX_APPLICATION_ID, StoreError};

pub const BUSY_TIMEOUT_MS: u32 = 5_000;
pub const PROBE_BUSY_TIMEOUT_MS: u32 = 250;

#[cfg(unix)]
const RESERVED_READER_FDS: usize = 4;

fn reserved_fds() -> &'static Mutex<Vec<File>> {
    static RESERVED: OnceLock<Mutex<Vec<File>>> = OnceLock::new();
    RESERVED.get_or_init(|| Mutex::new(Vec::new()))
}

fn left_open_connections() -> &'static Mutex<Vec<(Connection, PathBuf)>> {
    static LEFT_OPEN: OnceLock<Mutex<Vec<(Connection, PathBuf)>>> = OnceLock::new();
    LEFT_OPEN.get_or_init(|| Mutex::new(Vec::new()))
}

pub(crate) fn reserve_reader_descriptors() {
    #[cfg(unix)]
    {
        let mut guard = reserved_fds()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while guard.len() < RESERVED_READER_FDS {
            match File::open("/dev/null") {
                Ok(fd) => guard.push(fd),
                Err(_) => break,
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionVersionState {
    pub application_id: i32,
    pub user_version: i32,
    pub has_schema_objects: bool,
    pub meta_schema_version: Option<i32>,
    pub meta_min_reader_version: Option<i32>,
}

pub struct OcxDb {
    conn: Option<Connection>,
    path: PathBuf,
    backup_dir: PathBuf,
    read_only: bool,
    supported_version: i32,
    refused: bool,
}

impl OcxDb {
    pub(crate) fn new(
        conn: Connection,
        path: PathBuf,
        backup_dir: PathBuf,
        read_only: bool,
        supported_version: i32,
    ) -> Self {
        Self {
            conn: Some(conn),
            path,
            backup_dir,
            read_only,
            supported_version,
            refused: false,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn backup_dir(&self) -> &Path {
        &self.backup_dir
    }

    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    pub fn supported_version(&self) -> i32 {
        self.supported_version
    }

    pub(crate) fn raise_supported_version(&mut self, version: i32) {
        if version > self.supported_version {
            self.supported_version = version;
        }
    }

    pub(crate) fn mark_refused(&mut self) {
        self.refused = true;
    }

    pub fn connection(&self) -> &Connection {
        self.conn.as_ref().expect("connection still open")
    }

    pub(crate) fn connection_mut(&mut self) -> &mut Connection {
        self.conn.as_mut().expect("connection still open")
    }

    /// Execute a write closure inside a `BEGIN IMMEDIATE` transaction, re-verifying version safety.
    pub fn with_write_tx<T, F>(&mut self, f: F) -> Result<T, StoreError>
    where
        F: FnOnce(&rusqlite::Transaction<'_>) -> Result<T, StoreError>,
    {
        if self.read_only {
            return Err(StoreError::ReadOnlyOperation);
        }
        let supported = self.supported_version;
        let tx = self
            .connection_mut()
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Err(err) = assert_connection_version_supported(&tx, supported) {
            drop(tx);
            self.refused = true;
            return Err(err);
        }
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    /// Execute a read-only closure inside a deferred read transaction.
    pub fn with_read_tx<T, F>(&mut self, f: F) -> Result<T, StoreError>
    where
        F: FnOnce(&rusqlite::Transaction<'_>) -> Result<T, StoreError>,
    {
        let tx = self
            .connection_mut()
            .transaction_with_behavior(TransactionBehavior::Deferred)?;
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn close(mut self) -> Result<(), StoreError> {
        if let Some(conn) = self.conn.take() {
            if !self.read_only && self.needs_checkpoint_guard(&conn) {
                close_connection_without_checkpoint(conn, &self.path);
                return Ok(());
            }
            conn.close().map_err(|(_, err)| StoreError::Sqlite(err))?;
        }
        Ok(())
    }

    /// Close a writable connection while a read-only sibling holds the DB so WAL is not checkpointed.
    pub fn close_without_checkpoint(mut self) {
        self.refused = true;
        if let Some(conn) = self.conn.take() {
            close_connection_without_checkpoint(conn, &self.path);
        }
    }

    fn needs_checkpoint_guard(&self, conn: &Connection) -> bool {
        if self.refused {
            return true;
        }
        assert_connection_version_supported(conn, self.supported_version).is_err()
    }
}

impl Drop for OcxDb {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            if !self.read_only && self.needs_checkpoint_guard(&conn) {
                close_connection_without_checkpoint(conn, &self.path);
            } else {
                let _ = conn.close();
            }
        }
    }
}

pub fn configure_connection(conn: &Connection, read_only: bool) -> Result<(), StoreError> {
    conn.execute_batch(&format!(
        "PRAGMA busy_timeout = {BUSY_TIMEOUT_MS};
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;"
    ))?;
    if !read_only {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;",
        )?;
    }
    Ok(())
}

pub fn read_connection_version_state(
    conn: &Connection,
) -> Result<ConnectionVersionState, StoreError> {
    let application_id: i32 = conn.query_row("PRAGMA application_id", [], |row| row.get(0))?;
    let user_version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;

    let has_schema_objects: bool = conn
        .query_row("SELECT 1 FROM sqlite_master LIMIT 1", [], |row| {
            row.get::<_, i64>(0)
        })
        .optional()?
        .is_some();

    let has_meta: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ocx_meta' LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;

    let (meta_schema_version, meta_min_reader_version) = if has_meta.is_some() {
        (
            read_meta_i32(conn, "schema_version")?,
            read_meta_i32(conn, "min_reader_version")?,
        )
    } else {
        (None, None)
    };

    Ok(ConnectionVersionState {
        application_id,
        user_version,
        has_schema_objects,
        meta_schema_version,
        meta_min_reader_version,
    })
}

fn read_meta_i32(conn: &Connection, key: &str) -> Result<Option<i32>, StoreError> {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM ocx_meta WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()?;
    match raw {
        None => Ok(None),
        Some(text) => text.trim().parse::<i32>().map(Some).map_err(|_| {
            StoreError::CorruptDatabase(format!("ocx_meta.{key} is not a valid integer: {text}"))
        }),
    }
}

pub fn assert_connection_version_supported(
    conn: &Connection,
    supported_version: i32,
) -> Result<ConnectionVersionState, StoreError> {
    let state = read_connection_version_state(conn)?;
    assert_version_state_supported(&state, supported_version)?;
    Ok(state)
}

pub fn assert_version_state_supported(
    state: &ConnectionVersionState,
    supported_version: i32,
) -> Result<(), StoreError> {
    let uninitialized_empty =
        state.application_id == 0 && state.user_version == 0 && !state.has_schema_objects;
    if !uninitialized_empty && state.application_id != OCX_APPLICATION_ID {
        return Err(StoreError::ForeignDatabase {
            found_application_id: state.application_id,
            expected_application_id: OCX_APPLICATION_ID,
        });
    }
    let effective_schema = state
        .meta_schema_version
        .map_or(state.user_version, |meta| meta.max(state.user_version));
    let min_reader = state.meta_min_reader_version;
    if effective_schema > supported_version
        || min_reader.is_some_and(|version| version > supported_version)
    {
        return Err(StoreError::NewerSchemaVersion {
            found_version: effective_schema,
            min_reader_version: min_reader,
            supported_version,
        });
    }
    Ok(())
}

/// Open a SQLite file read-only without mutating the main database or WAL bytes.
pub fn read_sqlite_without_writing<T, F>(path: &Path, mut read: F) -> Result<T, StoreError>
where
    F: FnMut(&Connection) -> Result<T, StoreError>,
{
    let wal_len = file_size(&wal_path(path))?;
    let shm_len = file_size(&shm_path(path))?;

    if wal_len.is_some() && shm_len.is_some() {
        return open_read_only_uri(path, "readonly_shm=1", read);
    }
    if wal_len.is_some_and(|len| len > 0) {
        return open_read_only_uri(path, "mode=ro", read);
    }
    match open_read_only_uri(path, "immutable=1", &mut read) {
        Ok(value) => Ok(value),
        Err(StoreError::Sqlite(err)) if is_corrupt_sqlite_error(&err) => {
            open_read_only_uri(path, "mode=ro", read)
        }
        Err(err) => Err(err),
    }
}

fn open_read_only_uri<T, F>(path: &Path, query: &str, read: F) -> Result<T, StoreError>
where
    F: FnOnce(&Connection) -> Result<T, StoreError>,
{
    let uri = sqlite_file_uri(path, query)?;
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_URI
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(uri, flags)?;
    conn.execute_batch(&format!("PRAGMA busy_timeout = {PROBE_BUSY_TIMEOUT_MS};"))?;
    let result = read(&conn);
    let _ = conn.close();
    result
}

fn is_corrupt_sqlite_error(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(code, _)
            if code.code == rusqlite::ErrorCode::DatabaseCorrupt
                || code.code == rusqlite::ErrorCode::NotADatabase
    )
}

fn try_close_behind_reader(conn: &mut Option<Connection>, path: &Path) -> bool {
    if file_size(path).ok().flatten().is_none() {
        if let Some(writable) = conn.take() {
            let _ = writable.close();
        }
        return true;
    }
    let result = read_sqlite_without_writing(path, |reader| {
        let _: Option<String> = reader
            .query_row("SELECT name FROM sqlite_master LIMIT 1", [], |row| {
                row.get(0)
            })
            .optional()?;
        if let Some(writable) = conn.take() {
            let _ = writable.close();
        }
        Ok(())
    });
    result.is_ok() && conn.is_none()
}

pub(crate) fn close_connection_without_checkpoint(conn: Connection, path: &Path) {
    let mut pending = {
        let mut guard = left_open_connections()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.push((conn, path.to_path_buf()));
        std::mem::take(&mut *guard)
    };

    let mut remaining = Vec::new();
    for (entry_conn, entry_path) in pending.drain(..) {
        let mut slot = Some(entry_conn);
        let mut closed = try_close_behind_reader(&mut slot, &entry_path);
        if !closed {
            let mut fds = reserved_fds()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !fds.is_empty() {
                fds.clear();
                drop(fds);
                closed = try_close_behind_reader(&mut slot, &entry_path);
                reserve_reader_descriptors();
            }
        }
        if !closed && let Some(still_open) = slot {
            remaining.push((still_open, entry_path));
        }
    }

    if !remaining.is_empty() {
        let mut guard = left_open_connections()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.extend(remaining);
    }
}

pub fn default_supported_version() -> i32 {
    CURRENT_SCHEMA_VERSION
}
