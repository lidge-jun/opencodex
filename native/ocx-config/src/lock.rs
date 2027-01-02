use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, ErrorCode, OpenFlags};

pub const CONFIG_MUTATION_DB_FILENAME: &str = "config-mutation.sqlite";
pub const CONFIG_MUTATION_COMMIT_WAIT_MS: u64 = 2_000;

const CREATE_CONFIG_GENERATION: &str = "
  CREATE TABLE IF NOT EXISTS config_generation (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    value INTEGER NOT NULL CHECK (value >= 0)
  );
  INSERT OR IGNORE INTO config_generation (singleton, value) VALUES (1, 0);
";

const SELECT_CONFIG_GENERATION: &str = "SELECT value FROM config_generation WHERE singleton = 1";

const BUMP_CONFIG_GENERATION: &str =
    "UPDATE config_generation SET value = value + 1 WHERE singleton = 1 AND value = ?1";

#[derive(Debug)]
pub enum ConfigLockError {
    Busy { message: String },
    Database { message: String },
    Io(io::Error),
}

impl ConfigLockError {
    pub fn is_busy(&self) -> bool {
        matches!(self, Self::Busy { .. })
    }

    pub fn http_status(&self) -> u16 {
        match self {
            Self::Busy { .. } => 503,
            Self::Database { .. } | Self::Io(_) => 500,
        }
    }

    pub fn retry_after_secs(&self) -> Option<u32> {
        match self {
            Self::Busy { .. } => Some(1),
            Self::Database { .. } | Self::Io(_) => None,
        }
    }

    pub fn retry_after_header(&self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Busy { .. } => Some(("Retry-After", "1")),
            Self::Database { .. } | Self::Io(_) => None,
        }
    }
}

impl fmt::Display for ConfigLockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy { message } | Self::Database { message } => write!(f, "{message}"),
            Self::Io(err) => write!(f, "config mutation lock IO error: {err}"),
        }
    }
}

impl std::error::Error for ConfigLockError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            Self::Busy { .. } | Self::Database { .. } => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GenerationObservation {
    Absent,
    Ready(u64),
    Unavailable { busy: bool },
}

/// Cross-process SQLite write transaction lock compatible with `src/config/mutation-lock.ts`.
/// Acquisition uses `busy_timeout = 0` so contention fails immediately with 503 + `Retry-After: 1`.
pub struct ConfigMutationLock {
    conn: Connection,
    db_path: PathBuf,
    open: bool,
}

impl ConfigMutationLock {
    pub fn acquire(home_dir: &Path) -> Result<Self, ConfigLockError> {
        ensure_private_dir(home_dir).map_err(ConfigLockError::Io)?;
        let db_path = home_dir.join(CONFIG_MUTATION_DB_FILENAME);

        let conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(classify_sqlite_error)?;

        chmod_if_drifted_private(&db_path);

        // Immediate failure on contention: never wait or block on another writer.
        conn.busy_timeout(Duration::ZERO)
            .map_err(classify_sqlite_error)?;
        conn.execute_batch("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;")
            .map_err(classify_sqlite_error)?;

        let guard = Self {
            conn,
            db_path,
            open: true,
        };

        // Bound COMMIT wait for transient readers while new writers still fail immediately.
        guard
            .conn
            .busy_timeout(Duration::from_millis(CONFIG_MUTATION_COMMIT_WAIT_MS))
            .map_err(classify_sqlite_error)?;
        guard
            .conn
            .execute_batch(&format!(
                "PRAGMA busy_timeout = {CONFIG_MUTATION_COMMIT_WAIT_MS};"
            ))
            .map_err(classify_sqlite_error)?;
        guard
            .conn
            .execute_batch(CREATE_CONFIG_GENERATION)
            .map_err(classify_sqlite_error)?;

        Ok(guard)
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn read_generation(&self) -> Result<u64, ConfigLockError> {
        read_generation_from_conn(&self.conn)
    }

    pub fn bump_generation(&self) -> Result<u64, ConfigLockError> {
        let current = self.read_generation()?;
        let current_i64 = i64::try_from(current).map_err(|_| ConfigLockError::Database {
            message: "config generation overflow".to_owned(),
        })?;
        let changes = self
            .conn
            .execute(BUMP_CONFIG_GENERATION, [current_i64])
            .map_err(classify_sqlite_error)?;
        if changes != 1 {
            return Err(ConfigLockError::Database {
                message: "config generation changed inside its owning transaction".to_owned(),
            });
        }
        Ok(current + 1)
    }

    pub fn commit(mut self) -> Result<(), ConfigLockError> {
        if !self.open {
            return Ok(());
        }
        self.conn
            .execute_batch("COMMIT;")
            .map_err(classify_sqlite_error)?;
        self.open = false;
        Ok(())
    }

    pub fn rollback(mut self) {
        if self.open {
            let _ = self.conn.execute_batch("ROLLBACK;");
            self.open = false;
        }
    }
}

impl Drop for ConfigMutationLock {
    fn drop(&mut self) {
        if self.open {
            let _ = self.conn.execute_batch("ROLLBACK;");
            self.open = false;
        }
    }
}

pub fn with_config_mutation_lock<T, E, F>(home_dir: &Path, f: F) -> Result<T, E>
where
    E: From<ConfigLockError>,
    F: FnOnce(&ConfigMutationLock) -> Result<T, E>,
{
    let lock = ConfigMutationLock::acquire(home_dir)?;
    let value = f(&lock)?;
    lock.commit()?;
    Ok(value)
}

/// Read-only generation observation matching `observeConfigGenerationAtPath()` in `src/codex/generation.ts`.
pub fn observe_generation(home_dir: &Path) -> GenerationObservation {
    let db_path = home_dir.join(CONFIG_MUTATION_DB_FILENAME);
    match fs::metadata(&db_path) {
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => return GenerationObservation::Absent,
        Err(_) => return GenerationObservation::Unavailable { busy: false },
    }
    let conn = match Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(conn) => conn,
        Err(err) => {
            return GenerationObservation::Unavailable {
                busy: is_sqlite_busy(&err),
            };
        }
    };
    let _ = conn.busy_timeout(Duration::ZERO);
    if let Err(err) = conn.query_row("PRAGMA schema_version", [], |row| row.get::<_, i64>(0)) {
        return GenerationObservation::Unavailable {
            busy: is_sqlite_busy(&err),
        };
    }
    match read_generation_from_conn(&conn) {
        Ok(value) => GenerationObservation::Ready(value),
        Err(err) => GenerationObservation::Unavailable {
            busy: err.is_busy(),
        },
    }
}

fn read_generation_from_conn(conn: &Connection) -> Result<u64, ConfigLockError> {
    let value: i64 = conn
        .query_row(SELECT_CONFIG_GENERATION, [], |row| row.get(0))
        .map_err(classify_sqlite_error)?;
    u64::try_from(value).map_err(|_| ConfigLockError::Database {
        message: "config generation singleton is negative".to_owned(),
    })
}

fn is_sqlite_busy(err: &rusqlite::Error) -> bool {
    match err {
        rusqlite::Error::SqliteFailure(ffi, msg) => {
            matches!(
                ffi.code,
                ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked
            ) || msg.as_deref().is_some_and(|text| {
                let lower = text.to_ascii_lowercase();
                lower.contains("database is locked") || lower.contains("database table is locked")
            })
        }
        _ => false,
    }
}

fn classify_sqlite_error(err: rusqlite::Error) -> ConfigLockError {
    if is_sqlite_busy(&err) {
        ConfigLockError::Busy {
            message: "Config mutation already in progress".to_owned(),
        }
    } else {
        ConfigLockError::Database {
            message: format!("Could not acquire config mutation transaction: {err}"),
        }
    }
}

fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    if !dir.exists() {
        fs::create_dir_all(dir)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(dir)
            && (meta.permissions().mode() & 0o777) != 0o700
        {
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
        }
    }
    Ok(())
}

fn chmod_if_drifted_private(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path)
            && (meta.permissions().mode() & 0o777) != 0o600
        {
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}
