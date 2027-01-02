use crate::error::CredentialError;
use crate::fs_atomic::{
    PathPresence, assert_private_sqlite_path, ensure_private_dir, prepare_private_sqlite_file,
    sync_parent_dir,
};
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CREDENTIAL_ENGINE_FILENAME: &str = "credential-engine.sqlite";
const FENCE_DATABASE_FILENAME: &str = "config-mutation.sqlite";
const OWNERSHIP_BUSY_TIMEOUT_MS: u32 = 1_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineKind {
    Ts,
    Rust,
    Custom(String),
}

impl EngineKind {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Ts => "ts",
            Self::Rust => "rust",
            Self::Custom(name) => name.as_str(),
        }
    }
}

impl From<&str> for EngineKind {
    fn from(value: &str) -> Self {
        match value {
            "ts" => Self::Ts,
            "rust" => Self::Rust,
            other => Self::Custom(other.to_owned()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnershipClaim {
    pub engine: String,
    pub generation: u64,
    pub expected_writer_epoch: Option<u64>,
}

impl OwnershipClaim {
    pub fn new(engine: impl Into<String>, generation: u64) -> Self {
        Self {
            engine: engine.into(),
            generation,
            expected_writer_epoch: None,
        }
    }

    pub fn with_writer_epoch(mut self, writer_epoch: u64) -> Self {
        self.expected_writer_epoch = Some(writer_epoch);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnershipProof {
    pub(crate) engine: String,
    pub(crate) generation: u64,
}

impl OwnershipProof {
    pub fn engine(&self) -> &str {
        &self.engine
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }
}

/// Keeps SQLite shared read locks held on `credential-engine.sqlite` (and `config-mutation.sqlite`
/// when `expected_writer_epoch` is set) across an atomic store rename so no engine takeover can
/// commit concurrently.
#[derive(Debug)]
pub struct HeldOwnershipGuard {
    proof: OwnershipProof,
    engine_conn: Option<Connection>,
    fence_conn: Option<Connection>,
}

impl HeldOwnershipGuard {
    pub fn proof(&self) -> &OwnershipProof {
        &self.proof
    }
}

impl Drop for HeldOwnershipGuard {
    fn drop(&mut self) {
        if let Some(conn) = self.fence_conn.take() {
            let _ = conn.execute_batch("ROLLBACK");
            drop(conn);
        }
        if let Some(conn) = self.engine_conn.take() {
            let _ = conn.execute_batch("ROLLBACK");
            drop(conn);
        }
    }
}

pub fn credential_engine_path(home: &Path) -> PathBuf {
    home.join(CREDENTIAL_ENGINE_FILENAME)
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_sqlite_busy(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

fn read_only_err(
    expected: &OwnershipClaim,
    actual_engine: Option<String>,
    actual_generation: Option<u64>,
    reason: impl Into<String>,
) -> CredentialError {
    CredentialError::ReadOnly {
        expected_engine: expected.engine.clone(),
        expected_generation: expected.generation,
        actual_engine,
        actual_generation,
        reason: reason.into(),
    }
}

pub fn initialize_or_claim_ownership(
    home: &Path,
    engine: &str,
    generation: u64,
) -> Result<(), CredentialError> {
    if engine.is_empty() {
        return Err(CredentialError::InvalidInput(
            "engine name must not be empty".to_owned(),
        ));
    }
    ensure_private_dir(home)?;
    let path = credential_engine_path(home);
    let created = prepare_private_sqlite_file(&path)?;
    let conn =
        Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|err| {
            CredentialError::Sqlite(format!("open {CREDENTIAL_ENGINE_FILENAME}: {err}"))
        })?;
    conn.execute_batch(&format!(
        "PRAGMA busy_timeout={OWNERSHIP_BUSY_TIMEOUT_MS}; \
         PRAGMA synchronous=FULL;"
    ))
    .map_err(|err| CredentialError::Sqlite(format!("init {CREDENTIAL_ENGINE_FILENAME}: {err}")))?;
    let mode: String = conn
        .query_row("PRAGMA journal_mode=DELETE;", [], |row| row.get(0))
        .map_err(|err| {
            CredentialError::Sqlite(format!(
                "set journal_mode {CREDENTIAL_ENGINE_FILENAME}: {err}"
            ))
        })?;
    if !mode.eq_ignore_ascii_case("delete") {
        return Err(CredentialError::Sqlite(format!(
            "{CREDENTIAL_ENGINE_FILENAME} requires rollback-journal mode, got {mode}"
        )));
    }
    conn.execute_batch(
        "BEGIN IMMEDIATE; \
         CREATE TABLE IF NOT EXISTS engine_ownership ( \
           singleton INTEGER PRIMARY KEY CHECK (singleton = 1), \
           engine TEXT NOT NULL, \
           generation INTEGER NOT NULL, \
           updated_at INTEGER NOT NULL \
         );",
    )
    .map_err(|err| CredentialError::Sqlite(format!("begin {CREDENTIAL_ENGINE_FILENAME}: {err}")))?;

    let generation_i64 = i64::try_from(generation).map_err(|_| {
        let _ = conn.execute_batch("ROLLBACK");
        CredentialError::InvalidInput("ownership generation overflows i64".to_owned())
    })?;

    let existing: Option<(String, i64)> = conn
        .query_row(
            "SELECT engine, generation FROM engine_ownership WHERE singleton = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|err| {
            let _ = conn.execute_batch("ROLLBACK");
            CredentialError::Sqlite(format!("read current generation: {err}"))
        })?;
    if let Some((prev_engine, prev_gen)) = existing {
        if generation_i64 < prev_gen {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(CredentialError::InvalidInput(format!(
                "ownership generation must not regress ({generation_i64} < {prev_gen})"
            )));
        }
        if generation_i64 == prev_gen && prev_engine != engine {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(CredentialError::InvalidInput(format!(
                "different engine ({engine}) cannot reuse generation {prev_gen} held by {prev_engine}"
            )));
        }
    }

    conn.execute(
        "INSERT INTO engine_ownership (singleton, engine, generation, updated_at) \
         VALUES (1, ?1, ?2, ?3) \
         ON CONFLICT(singleton) DO UPDATE SET \
           engine = excluded.engine, \
           generation = excluded.generation, \
           updated_at = excluded.updated_at",
        rusqlite::params![engine, generation_i64, now_epoch_ms()],
    )
    .map_err(|err| {
        let _ = conn.execute_batch("ROLLBACK");
        CredentialError::Sqlite(format!("claim {CREDENTIAL_ENGINE_FILENAME}: {err}"))
    })?;
    conn.execute_batch("COMMIT").map_err(|err| {
        CredentialError::Sqlite(format!("commit {CREDENTIAL_ENGINE_FILENAME}: {err}"))
    })?;
    if created {
        sync_parent_dir(&path)?;
    }
    Ok(())
}

pub fn read_current_owner(home: &Path) -> Result<Option<OwnershipClaim>, CredentialError> {
    let path = credential_engine_path(home);
    if assert_private_sqlite_path(&path)? == PathPresence::Absent {
        return Ok(None);
    }
    let conn =
        Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|err| {
            CredentialError::Sqlite(format!("open {CREDENTIAL_ENGINE_FILENAME}: {err}"))
        })?;
    conn.execute_batch(&format!(
        "PRAGMA busy_timeout={OWNERSHIP_BUSY_TIMEOUT_MS}; BEGIN DEFERRED;"
    ))
    .map_err(|err| {
        CredentialError::Sqlite(format!("begin read {CREDENTIAL_ENGINE_FILENAME}: {err}"))
    })?;

    let has_table: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'engine_ownership'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| {
            let _ = conn.execute_batch("ROLLBACK");
            CredentialError::Sqlite(format!("inspect ownership table: {err}"))
        })?;

    if has_table.is_none() {
        let _ = conn.execute_batch("ROLLBACK");
        return Ok(None);
    }

    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT engine, generation FROM engine_ownership WHERE singleton = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|err| {
            let _ = conn.execute_batch("ROLLBACK");
            CredentialError::Sqlite(format!("query ownership row: {err}"))
        })?;
    let _ = conn.execute_batch("ROLLBACK");

    match row {
        None => Ok(None),
        Some((engine, gen_i64)) => {
            let generation =
                u64::try_from(gen_i64).map_err(|_| CredentialError::StoreUnreadable {
                    path: path.display().to_string(),
                    message: "negative ownership generation".to_owned(),
                })?;
            Ok(Some(OwnershipClaim::new(engine, generation)))
        }
    }
}

pub fn hold_shared_ownership(
    home: &Path,
    expected: &OwnershipClaim,
) -> Result<HeldOwnershipGuard, CredentialError> {
    let path = credential_engine_path(home);
    match assert_private_sqlite_path(&path) {
        Ok(PathPresence::Absent) => {
            return Err(read_only_err(
                expected,
                None,
                None,
                "credential-engine.sqlite does not exist",
            ));
        }
        Ok(PathPresence::RegularFile) => {}
        Err(err) => {
            return Err(read_only_err(
                expected,
                None,
                None,
                format!("unsafe ownership database path: {err}"),
            ));
        }
    }

    let conn =
        Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|err| {
            read_only_err(
                expected,
                None,
                None,
                format!("failed to open {CREDENTIAL_ENGINE_FILENAME}: {err}"),
            )
        })?;

    if let Err(err) = conn.execute_batch(&format!(
        "PRAGMA busy_timeout={OWNERSHIP_BUSY_TIMEOUT_MS}; BEGIN DEFERRED;"
    )) {
        return Err(read_only_err(
            expected,
            None,
            None,
            if is_sqlite_busy(&err) {
                "ownership lease database is busy".to_owned()
            } else {
                format!("failed to start shared read transaction: {err}")
            },
        ));
    }

    match conn.query_row("PRAGMA journal_mode;", [], |row| row.get::<_, String>(0)) {
        Ok(mode) if mode.eq_ignore_ascii_case("wal") => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(read_only_err(
                expected,
                None,
                None,
                "ownership lease database is in WAL mode; rollback-journal mode is required",
            ));
        }
        Ok(_) => {}
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(read_only_err(
                expected,
                None,
                None,
                if is_sqlite_busy(&err) {
                    "ownership lease database is busy".to_owned()
                } else {
                    format!("failed to inspect ownership journal_mode: {err}")
                },
            ));
        }
    }

    let has_table = match conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'engine_ownership'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()
    {
        Ok(found) => found.is_some(),
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(read_only_err(
                expected,
                None,
                None,
                if is_sqlite_busy(&err) {
                    "ownership lease database is busy".to_owned()
                } else {
                    format!("failed to read ownership schema: {err}")
                },
            ));
        }
    };

    if !has_table {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(read_only_err(
            expected,
            None,
            None,
            "engine_ownership table is missing",
        ));
    }

    let row = conn
        .query_row(
            "SELECT engine, generation FROM engine_ownership WHERE singleton = 1",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional();

    let (actual_engine, actual_gen_i64) = match row {
        Ok(Some(pair)) => pair,
        Ok(None) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(read_only_err(
                expected,
                None,
                None,
                "no active credential engine owner recorded",
            ));
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(read_only_err(
                expected,
                None,
                None,
                if is_sqlite_busy(&err) {
                    "ownership lease database is busy".to_owned()
                } else {
                    format!("failed to query ownership row: {err}")
                },
            ));
        }
    };

    let actual_generation = u64::try_from(actual_gen_i64).ok();
    if actual_engine != expected.engine || actual_generation != Some(expected.generation) {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(read_only_err(
            expected,
            Some(actual_engine),
            actual_generation,
            "engine or generation mismatch",
        ));
    }

    let fence_conn = match expected.expected_writer_epoch {
        Some(expected_epoch) => match hold_writer_epoch_fence(home, expected, expected_epoch) {
            Ok(conn_opt) => conn_opt,
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(err);
            }
        },
        None => None,
    };

    Ok(HeldOwnershipGuard {
        proof: OwnershipProof {
            engine: expected.engine.clone(),
            generation: expected.generation,
        },
        engine_conn: Some(conn),
        fence_conn,
    })
}

pub fn verify_shared_ownership(
    home: &Path,
    expected: &OwnershipClaim,
) -> Result<OwnershipProof, CredentialError> {
    let guard = hold_shared_ownership(home, expected)?;
    Ok(guard.proof().clone())
}

fn hold_writer_epoch_fence(
    home: &Path,
    expected: &OwnershipClaim,
    expected_epoch: u64,
) -> Result<Option<Connection>, CredentialError> {
    let fence_path = home.join(FENCE_DATABASE_FILENAME);
    match assert_private_sqlite_path(&fence_path) {
        Ok(PathPresence::Absent) => {
            return Err(read_only_err(
                expected,
                Some(expected.engine.clone()),
                Some(expected.generation),
                "writer epoch fence database is absent",
            ));
        }
        Ok(PathPresence::RegularFile) => {}
        Err(err) => {
            return Err(read_only_err(
                expected,
                Some(expected.engine.clone()),
                Some(expected.generation),
                format!("writer epoch fence path invalid: {err}"),
            ));
        }
    }

    let conn = Connection::open_with_flags(&fence_path, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|err| {
            read_only_err(
                expected,
                Some(expected.engine.clone()),
                Some(expected.generation),
                format!("writer epoch fence unavailable: {err}"),
            )
        })?;
    if let Err(err) = conn.execute_batch(&format!(
        "PRAGMA busy_timeout={OWNERSHIP_BUSY_TIMEOUT_MS}; BEGIN DEFERRED;"
    )) {
        return Err(read_only_err(
            expected,
            Some(expected.engine.clone()),
            Some(expected.generation),
            if is_sqlite_busy(&err) {
                "writer epoch fence is busy".to_owned()
            } else {
                format!("writer epoch fence begin failed: {err}")
            },
        ));
    }

    match conn.query_row("PRAGMA journal_mode;", [], |row| row.get::<_, String>(0)) {
        Ok(mode) if mode.eq_ignore_ascii_case("wal") => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(read_only_err(
                expected,
                Some(expected.engine.clone()),
                Some(expected.generation),
                "writer epoch fence is in WAL mode; rollback-journal mode is required",
            ));
        }
        Ok(_) => {}
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(read_only_err(
                expected,
                Some(expected.engine.clone()),
                Some(expected.generation),
                if is_sqlite_busy(&err) {
                    "writer epoch fence is busy".to_owned()
                } else {
                    format!("writer epoch fence journal_mode check failed: {err}")
                },
            ));
        }
    }

    let has_table = match conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'home_writer_epoch'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()
    {
        Ok(found) => found.is_some(),
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(read_only_err(
                expected,
                Some(expected.engine.clone()),
                Some(expected.generation),
                if is_sqlite_busy(&err) {
                    "writer epoch fence is busy".to_owned()
                } else {
                    format!("writer epoch fence unreadable: {err}")
                },
            ));
        }
    };

    if !has_table {
        return Ok(Some(conn));
    }

    let published: Option<i64> = conn
        .query_row(
            "SELECT value FROM home_writer_epoch WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| {
            let _ = conn.execute_batch("ROLLBACK");
            read_only_err(
                expected,
                Some(expected.engine.clone()),
                Some(expected.generation),
                if is_sqlite_busy(&err) {
                    "writer epoch fence is busy".to_owned()
                } else {
                    format!("writer epoch query failed: {err}")
                },
            )
        })?;
    if let Some(value) = published
        && u64::try_from(value).is_ok_and(|published_u64| published_u64 > expected_epoch)
    {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(read_only_err(
            expected,
            Some(expected.engine.clone()),
            Some(expected.generation),
            format!("writer epoch superseded ({value} > {expected_epoch})"),
        ));
    }
    Ok(Some(conn))
}
