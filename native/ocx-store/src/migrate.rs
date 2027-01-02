//! Schema migration runner with LF-normalized SHA-256 verification and backup-before-migrate.
#![forbid(unsafe_code)]

use std::path::Path;

use ocx_platform::{now_unix_ms, sha256_lf_normalized};
use rusqlite::{TransactionBehavior, params};
use serde::Deserialize;

use crate::backup::{BackupOptions, BackupReceipt, create_verified_backup_with_hook};
use crate::conn::{OcxDb, assert_connection_version_supported};
use crate::{
    CURRENT_SCHEMA_VERSION, EngineKind, MIN_READER_VERSION, OCX_APPLICATION_ID, StoreError,
};

const EMBEDDED_MANIFEST_JSON: &str = include_str!("../migrations/ocx/manifest.json");
const EMBEDDED_0001_INIT_SQL: &str = include_str!("../migrations/ocx/0001_init.sql");
const EMBEDDED_0002_HUB_SQL: &str = include_str!("../migrations/ocx/0002_hub.sql");

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManifestMigrationEntry {
    pub version: i32,
    pub name: String,
    pub file: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MigrationManifest {
    pub manifest_version: i32,
    pub database: String,
    pub application_id: i32,
    pub current_schema_version: i32,
    pub min_reader_version: i32,
    pub migrations: Vec<ManifestMigrationEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationEntry {
    pub version: i32,
    pub name: String,
    pub file: String,
    pub sha256: String,
    pub sql: String,
}

#[derive(Debug, Clone)]
pub struct MigrationOptions {
    pub engine: EngineKind,
    pub app_version: String,
    pub home_id: Option<String>,
    pub now_unix_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationOutcome {
    pub from_version: i32,
    pub to_version: i32,
    pub applied_versions: Vec<i32>,
    pub backup: Option<BackupReceipt>,
}

pub fn embedded_manifest() -> Result<MigrationManifest, StoreError> {
    let manifest: MigrationManifest = serde_json::from_str(EMBEDDED_MANIFEST_JSON)
        .map_err(|err| StoreError::InvalidManifest(err.to_string()))?;
    if manifest.application_id != OCX_APPLICATION_ID {
        return Err(StoreError::InvalidManifest(format!(
            "manifest applicationId {} != {}",
            manifest.application_id, OCX_APPLICATION_ID
        )));
    }
    if manifest.current_schema_version != CURRENT_SCHEMA_VERSION {
        return Err(StoreError::InvalidManifest(format!(
            "manifest currentSchemaVersion {} != {}",
            manifest.current_schema_version, CURRENT_SCHEMA_VERSION
        )));
    }
    Ok(manifest)
}

pub fn embedded_migrations() -> Result<Vec<MigrationEntry>, StoreError> {
    let manifest = embedded_manifest()?;
    let mut entries = Vec::with_capacity(manifest.migrations.len());
    for item in manifest.migrations {
        let sql = match item.file.as_str() {
            "0001_init.sql" => EMBEDDED_0001_INIT_SQL.to_string(),
            "0002_hub.sql" => EMBEDDED_0002_HUB_SQL.to_string(),
            other => {
                return Err(StoreError::InvalidManifest(format!(
                    "unknown embedded migration file: {other}"
                )));
            }
        };
        entries.push(MigrationEntry {
            version: item.version,
            name: item.name,
            file: item.file,
            sha256: item.sha256,
            sql,
        });
    }
    validate_migration_entries(&entries)?;
    Ok(entries)
}

pub fn validate_migration_entries(entries: &[MigrationEntry]) -> Result<(), StoreError> {
    let mut last_version = 0;
    for entry in entries {
        if entry.version <= last_version {
            return Err(StoreError::InvalidManifest(format!(
                "migrations must be strictly ascending: {} after {}",
                entry.version, last_version
            )));
        }
        let actual = sha256_lf_normalized(&entry.sql);
        if actual != entry.sha256 {
            return Err(StoreError::MigrationChecksumMismatch {
                version: entry.version,
                name: entry.name.clone(),
                expected: entry.sha256.clone(),
                actual,
            });
        }
        last_version = entry.version;
    }
    Ok(())
}

pub fn migrate_to_latest(
    db: &mut OcxDb,
    options: &MigrationOptions,
) -> Result<MigrationOutcome, StoreError> {
    let migrations = embedded_migrations()?;
    migrate_with_plan(db, &migrations, options, |_| Ok(()))
}

/// Apply pending migrations with mandatory pre-migration backup for existing databases.
pub fn migrate_with_plan<F>(
    db: &mut OcxDb,
    migrations: &[MigrationEntry],
    options: &MigrationOptions,
    after_backup_vacuum_hook: F,
) -> Result<MigrationOutcome, StoreError>
where
    F: FnOnce(&Path) -> Result<(), StoreError>,
{
    if db.is_read_only() {
        return Err(StoreError::ReadOnlyOperation);
    }
    validate_migration_entries(migrations)?;

    let target_version = migrations.last().map_or(0, |entry| entry.version);
    let initial_state = match assert_connection_version_supported(db.connection(), target_version) {
        Ok(state) => state,
        Err(err) => {
            db.mark_refused();
            return Err(err);
        }
    };
    let initial_from_version = initial_state.user_version;

    if initial_from_version == target_version {
        db.raise_supported_version(target_version);
        return Ok(MigrationOutcome {
            from_version: initial_from_version,
            to_version: target_version,
            applied_versions: Vec::new(),
            backup: None,
        });
    }

    let mut hook = Some(after_backup_vacuum_hook);
    let mut backup: Option<BackupReceipt> = None;
    let mut backup_taken_for_version: Option<i32> = None;

    if initial_from_version > 0 {
        let receipt = take_migration_backup(
            db,
            initial_from_version,
            target_version,
            options.now_unix_ms,
            &mut hook,
        )?;
        backup_taken_for_version = Some(initial_from_version);
        backup = Some(receipt);
    }

    let applied_at_ms = options.now_unix_ms.unwrap_or_else(now_unix_ms);
    let mut applied_versions = Vec::new();
    let mut expected_version = initial_from_version;

    for entry in migrations {
        if entry.version <= initial_from_version {
            continue;
        }
        loop {
            let tx = db
                .connection_mut()
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current = match assert_connection_version_supported(&tx, target_version) {
                Ok(state) => state,
                Err(err) => {
                    drop(tx);
                    db.mark_refused();
                    return Err(err);
                }
            };
            if current.user_version >= entry.version {
                tx.commit()?;
                db.raise_supported_version(current.user_version);
                break;
            }
            // If another writer initialized or upgraded the DB before our lock, back up BEFORE any DDL.
            let needs_backup = current.user_version > 0
                && current.user_version > expected_version
                && backup_taken_for_version.is_none_or(|ver| ver < current.user_version);
            if needs_backup {
                drop(tx);
                let receipt = take_migration_backup(
                    db,
                    current.user_version,
                    target_version,
                    options.now_unix_ms,
                    &mut hook,
                )?;
                backup_taken_for_version = Some(current.user_version);
                expected_version = current.user_version;
                backup = Some(receipt);
                continue;
            }

            let backup_path_str = backup
                .as_ref()
                .and_then(|receipt| receipt.path.to_str())
                .map(str::to_string);
            let normalized_sql = entry.sql.replace("\r\n", "\n");
            tx.execute_batch(&normalized_sql)?;

            upsert_meta(
                &tx,
                "schema_version",
                &entry.version.to_string(),
                applied_at_ms,
            )?;
            upsert_meta(
                &tx,
                "min_reader_version",
                &MIN_READER_VERSION.to_string(),
                applied_at_ms,
            )?;
            upsert_meta(
                &tx,
                "application_id",
                &OCX_APPLICATION_ID.to_string(),
                applied_at_ms,
            )?;
            insert_meta_if_absent(
                &tx,
                "created_at_ms",
                &applied_at_ms.to_string(),
                applied_at_ms,
            )?;
            insert_meta_if_absent(
                &tx,
                "created_by_engine",
                options.engine.as_str(),
                applied_at_ms,
            )?;
            upsert_meta(
                &tx,
                "updated_at_ms",
                &applied_at_ms.to_string(),
                applied_at_ms,
            )?;
            upsert_meta(
                &tx,
                "updated_by_engine",
                options.engine.as_str(),
                applied_at_ms,
            )?;
            if let Some(ref home_id) = options.home_id {
                insert_meta_if_absent(&tx, "home_id", home_id, applied_at_ms)?;
            }

            tx.execute(
                "INSERT INTO schema_migration
                   (version, name, sha256, applied_at_ms, applied_by_engine, app_version, backup_path)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    entry.version,
                    entry.name,
                    entry.sha256,
                    applied_at_ms,
                    options.engine.as_str(),
                    options.app_version,
                    backup_path_str,
                ],
            )?;

            tx.execute_batch(&format!("PRAGMA user_version = {};", entry.version))?;
            tx.commit()?;
            db.raise_supported_version(entry.version);
            expected_version = entry.version;
            applied_versions.push(entry.version);
            break;
        }
    }

    Ok(MigrationOutcome {
        from_version: initial_from_version,
        to_version: target_version,
        applied_versions,
        backup,
    })
}

fn take_migration_backup<F>(
    db: &OcxDb,
    from_version: i32,
    to_version: i32,
    now_ms: Option<i64>,
    hook: &mut Option<F>,
) -> Result<BackupReceipt, StoreError>
where
    F: FnOnce(&Path) -> Result<(), StoreError>,
{
    let backup_opts = BackupOptions {
        backup_dir: db.backup_dir().to_path_buf(),
        from_version,
        to_version,
        now_unix_ms: now_ms,
    };
    if let Some(callback) = hook.take() {
        create_verified_backup_with_hook(db.connection(), &backup_opts, callback)
    } else {
        create_verified_backup_with_hook(db.connection(), &backup_opts, |_| Ok(()))
    }
}

fn upsert_meta(
    conn: &rusqlite::Connection,
    key: &str,
    value: &str,
    updated_at_ms: i64,
) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO ocx_meta (key, value, updated_at_ms)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms",
        params![key, value, updated_at_ms],
    )?;
    Ok(())
}

fn insert_meta_if_absent(
    conn: &rusqlite::Connection,
    key: &str,
    value: &str,
    updated_at_ms: i64,
) -> Result<(), StoreError> {
    conn.execute(
        "INSERT OR IGNORE INTO ocx_meta (key, value, updated_at_ms)
         VALUES (?1, ?2, ?3)",
        params![key, value, updated_at_ms],
    )?;
    Ok(())
}
