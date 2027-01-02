//! Version-checked database open that refuses newer or foreign databases with zero byte mutation.
#![forbid(unsafe_code)]

use std::fs::OpenOptions as FsOpenOptions;
use std::path::{Path, PathBuf};

use ocx_platform::{
    ensure_not_symlink, ensure_private_dir, file_size, journal_path, ocx_db_backup_dir,
    ocx_db_path, set_private_file_permissions, shm_path, sqlite_file_uri, wal_path,
};
use rusqlite::{Connection, OpenFlags};

use crate::conn::{
    ConnectionVersionState, OcxDb, assert_connection_version_supported,
    assert_version_state_supported, close_connection_without_checkpoint, configure_connection,
    read_connection_version_state, read_sqlite_without_writing, reserve_reader_descriptors,
};
use crate::migrate::{MigrationOptions, migrate_to_latest};
use crate::{CURRENT_SCHEMA_VERSION, EngineKind, StoreError};

#[derive(Debug, Clone)]
pub struct OpenOptions {
    pub path: PathBuf,
    pub backup_dir: PathBuf,
    pub read_only: bool,
    pub auto_migrate: bool,
    pub supported_version: i32,
    pub engine: EngineKind,
    pub app_version: String,
    pub home_id: Option<String>,
}

impl OpenOptions {
    pub fn for_home(home: &Path) -> Self {
        Self {
            path: ocx_db_path(home),
            backup_dir: ocx_db_backup_dir(home),
            read_only: false,
            auto_migrate: true,
            supported_version: CURRENT_SCHEMA_VERSION,
            engine: EngineKind::Rust,
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            home_id: None,
        }
    }

    pub fn for_path(path: PathBuf, backup_dir: PathBuf) -> Self {
        Self {
            path,
            backup_dir,
            read_only: false,
            auto_migrate: true,
            supported_version: CURRENT_SCHEMA_VERSION,
            engine: EngineKind::Rust,
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            home_id: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VersionProbe {
    MissingOrEmpty,
    Existing(ConnectionVersionState),
}

/// Probe `ocx.db` version through SQLite read-only URI without modifying DB or WAL bytes.
pub fn probe_database_version(path: &Path) -> Result<VersionProbe, StoreError> {
    check_storage_paths_safe(path)?;
    match file_size(path)? {
        None | Some(0) => Ok(VersionProbe::MissingOrEmpty),
        Some(_) => {
            let state = read_sqlite_without_writing(path, read_connection_version_state)?;
            Ok(VersionProbe::Existing(state))
        }
    }
}

pub fn open_ocx_db(options: OpenOptions) -> Result<OcxDb, StoreError> {
    reserve_reader_descriptors();
    check_storage_paths_safe(&options.path)?;
    let probe = probe_database_version(&options.path)?;
    if let VersionProbe::Existing(ref state) = probe {
        assert_version_state_supported(state, options.supported_version)?;
    }

    if options.read_only {
        if matches!(probe, VersionProbe::MissingOrEmpty) {
            return Err(StoreError::DatabaseMissing(options.path));
        }
        let uri = sqlite_file_uri(&options.path, "mode=ro")?;
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(uri, flags)?;
        configure_connection(&conn, true)?;
        assert_connection_version_supported(&conn, options.supported_version)?;
        return Ok(OcxDb::new(
            conn,
            options.path,
            options.backup_dir,
            true,
            options.supported_version,
        ));
    }

    if let Some(parent) = options
        .path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
    {
        ensure_private_dir(parent)?;
    }
    ensure_private_db_file_exists(&options.path)?;

    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(&options.path, flags)?;

    // Defense-in-depth: verify version BEFORE mutating permissions or setting WAL/DDL.
    let setup_result = (|| -> Result<(), StoreError> {
        assert_connection_version_supported(&conn, options.supported_version)?;
        set_private_file_permissions(&options.path)?;
        configure_connection(&conn, false)?;
        Ok(())
    })();
    if let Err(err) = setup_result {
        close_connection_without_checkpoint(conn, &options.path);
        return Err(err);
    }

    let mut db = OcxDb::new(
        conn,
        options.path,
        options.backup_dir,
        false,
        options.supported_version,
    );

    if options.auto_migrate {
        let migrate_opts = MigrationOptions {
            engine: options.engine,
            app_version: options.app_version,
            home_id: options.home_id,
            now_unix_ms: None,
        };
        if let Err(err) = migrate_to_latest(&mut db, &migrate_opts) {
            db.close_without_checkpoint();
            return Err(err);
        }
    }

    Ok(db)
}

fn check_storage_paths_safe(db_path: &Path) -> Result<(), StoreError> {
    ensure_not_symlink(db_path)?;
    ensure_not_symlink(&wal_path(db_path))?;
    ensure_not_symlink(&shm_path(db_path))?;
    ensure_not_symlink(&journal_path(db_path))?;
    Ok(())
}

fn ensure_private_db_file_exists(path: &Path) -> Result<(), StoreError> {
    if file_size(path)?.is_some() {
        return Ok(());
    }
    let mut fs_opts = FsOpenOptions::new();
    fs_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        fs_opts.mode(0o600);
    }
    match fs_opts.open(path) {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(err) => Err(StoreError::Io(err)),
    }
}
