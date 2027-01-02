//! Layer-2 crash-safe SQLite foundation for `ocx.db`.
#![forbid(unsafe_code)]

use std::fmt;
use std::io;
use std::path::PathBuf;

use ocx_platform::PlatformPathError;

pub mod backup;
pub mod conn;
pub mod migrate;
pub mod open;
pub mod verify;

pub const OCX_APPLICATION_ID: i32 = 1_329_813_572;
pub const CURRENT_SCHEMA_VERSION: i32 = 2;
pub const MIN_READER_VERSION: i32 = 1;
pub const OCX_SCHEMA_V1_TABLES: [&str; 8] = [
    "cache_doc",
    "ocx_meta",
    "outbox",
    "schema_migration",
    "state_doc",
    "store_conflict",
    "store_file",
    "store_state",
];
pub const OCX_SCHEMA_TABLES: [&str; 10] = [
    "cache_doc",
    "hub_item",
    "hub_target",
    "ocx_meta",
    "outbox",
    "schema_migration",
    "state_doc",
    "store_conflict",
    "store_file",
    "store_state",
];

pub const fn required_tables_for_version(user_version: i32) -> &'static [&'static str] {
    if user_version >= 2 {
        &OCX_SCHEMA_TABLES
    } else {
        &OCX_SCHEMA_V1_TABLES
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineKind {
    Ts,
    Rust,
}

impl EngineKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ts => "ts",
            Self::Rust => "rust",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorePhase {
    Legacy,
    Shadow,
    DualWrite,
    SqlitePrimary,
    SqliteOnly,
}

impl StorePhase {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::Shadow => "shadow",
            Self::DualWrite => "dual_write",
            Self::SqlitePrimary => "sqlite_primary",
            Self::SqliteOnly => "sqlite_only",
        }
    }
}

#[derive(Debug)]
pub enum StoreError {
    Io(io::Error),
    Path(PlatformPathError),
    Sqlite(rusqlite::Error),
    NewerSchemaVersion {
        found_version: i32,
        min_reader_version: Option<i32>,
        supported_version: i32,
    },
    ForeignDatabase {
        found_application_id: i32,
        expected_application_id: i32,
    },
    MigrationChecksumMismatch {
        version: i32,
        name: String,
        expected: String,
        actual: String,
    },
    InvalidManifest(String),
    BackupFailed(String),
    ReadOnlyOperation,
    DatabaseMissing(PathBuf),
    CorruptDatabase(String),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "storage I/O error: {err}"),
            Self::Path(err) => write!(f, "storage path error: {err}"),
            Self::Sqlite(err) => write!(f, "SQLite error: {err}"),
            Self::NewerSchemaVersion {
                found_version,
                min_reader_version,
                supported_version,
            } => write!(
                f,
                "ocx.db was written by a newer OpenCodex (schema version {found_version}, min_reader {min_reader_version:?}, supported up to {supported_version}); left unchanged"
            ),
            Self::ForeignDatabase {
                found_application_id,
                expected_application_id,
            } => write!(
                f,
                "database has unexpected application_id {found_application_id} (expected {expected_application_id}); left unchanged"
            ),
            Self::MigrationChecksumMismatch {
                version,
                name,
                expected,
                actual,
            } => write!(
                f,
                "migration {version} ({name}) SHA-256 mismatch: expected {expected}, actual {actual}"
            ),
            Self::InvalidManifest(msg) => write!(f, "invalid migration manifest: {msg}"),
            Self::BackupFailed(msg) => write!(f, "pre-migration backup failed: {msg}"),
            Self::ReadOnlyOperation => {
                write!(f, "write operation rejected on read-only connection")
            }
            Self::DatabaseMissing(path) => {
                write!(f, "database does not exist at {}", path.display())
            }
            Self::CorruptDatabase(msg) => write!(f, "database integrity check failed: {msg}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<io::Error> for StoreError {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

impl From<PlatformPathError> for StoreError {
    fn from(value: PlatformPathError) -> Self {
        Self::Path(value)
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Sqlite(value)
    }
}

pub use backup::{BackupOptions, BackupReceipt, create_verified_backup};
pub use conn::{OcxDb, configure_connection};
pub use migrate::{
    MigrationEntry, MigrationManifest, MigrationOptions, MigrationOutcome, embedded_manifest,
    embedded_migrations, migrate_to_latest, migrate_with_plan,
};
pub use open::{OpenOptions, VersionProbe, open_ocx_db, probe_database_version};
pub use verify::{VerifyReport, verify_database, verify_database_path};
