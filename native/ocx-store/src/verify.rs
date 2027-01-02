//! Read-only integrity, STRICT schema, and migration checksum verification for `ocx.db`.
#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use ocx_platform::{ensure_not_symlink, file_size, journal_path, shm_path, wal_path};
use rusqlite::Connection;
use serde::Serialize;

use crate::conn::{read_connection_version_state, read_sqlite_without_writing};
use crate::migrate::{MigrationEntry, embedded_migrations};
use crate::{OCX_APPLICATION_ID, StoreError, required_tables_for_version};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedMigrationRecord {
    pub version: i32,
    pub name: String,
    pub sha256: String,
    pub applied_by_engine: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyReport {
    pub ok: bool,
    pub application_id: i32,
    pub user_version: i32,
    pub schema_version: Option<i32>,
    pub min_reader_version: Option<i32>,
    pub journal_mode: String,
    pub quick_check: Vec<String>,
    pub tables: Vec<String>,
    pub strict_tables: Vec<String>,
    pub migrations: Vec<AppliedMigrationRecord>,
    pub issues: Vec<String>,
}

pub fn verify_database_path(path: &Path) -> Result<VerifyReport, StoreError> {
    ensure_not_symlink(path)?;
    ensure_not_symlink(&wal_path(path))?;
    ensure_not_symlink(&shm_path(path))?;
    ensure_not_symlink(&journal_path(path))?;
    if file_size(path)?.unwrap_or(0) == 0 {
        return Err(StoreError::DatabaseMissing(path.to_path_buf()));
    }
    let expected = embedded_migrations()?;
    read_sqlite_without_writing(path, |conn| verify_database(conn, &expected))
}

pub fn verify_database(
    conn: &Connection,
    expected_migrations: &[MigrationEntry],
) -> Result<VerifyReport, StoreError> {
    let mut issues = Vec::new();
    let state = read_connection_version_state(conn)?;

    if state.application_id != OCX_APPLICATION_ID {
        issues.push(format!(
            "application_id is {} (expected {})",
            state.application_id, OCX_APPLICATION_ID
        ));
    }
    if state.user_version < 1 {
        issues.push(format!(
            "user_version is {} (expected >= 1)",
            state.user_version
        ));
    }
    if state.meta_schema_version != Some(state.user_version) {
        issues.push(format!(
            "ocx_meta.schema_version {:?} disagrees with PRAGMA user_version {}",
            state.meta_schema_version, state.user_version
        ));
    }
    if state
        .meta_min_reader_version
        .is_none_or(|version| version < 1)
    {
        issues.push(format!(
            "ocx_meta.min_reader_version {:?} is missing or < 1",
            state.meta_min_reader_version
        ));
    }

    let journal_mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    let quick_check = run_quick_check(conn)?;
    if quick_check != ["ok"] {
        issues.push(format!("PRAGMA quick_check reported: {quick_check:?}"));
    }

    let inspected = inspect_tables(conn)?;
    let tables = inspected.tables;
    let strict_tables = inspected.strict_tables;
    let without_rowid_tables = inspected.without_rowid_tables;
    let table_set: BTreeSet<&str> = tables.iter().map(String::as_str).collect();
    let strict_set: BTreeSet<&str> = strict_tables.iter().map(String::as_str).collect();
    let without_rowid_set: BTreeSet<&str> =
        without_rowid_tables.iter().map(String::as_str).collect();
    for required in required_tables_for_version(state.user_version) {
        if !table_set.contains(required) {
            issues.push(format!("missing required table: {required}"));
        } else if !strict_set.contains(required) {
            issues.push(format!("table {required} is not declared STRICT"));
        }
    }
    if state.user_version >= 2
        && table_set.contains("hub_target")
        && !without_rowid_set.contains("hub_target")
    {
        issues.push("table hub_target is not declared WITHOUT ROWID".to_string());
    }

    let migrations = if table_set.contains("schema_migration") {
        read_applied_migrations(conn)?
    } else {
        Vec::new()
    };

    let expected_by_version: BTreeMap<i32, &MigrationEntry> = expected_migrations
        .iter()
        .map(|entry| (entry.version, entry))
        .collect();
    let applied_by_version: BTreeMap<i32, &AppliedMigrationRecord> = migrations
        .iter()
        .map(|record| (record.version, record))
        .collect();

    for expected in expected_migrations {
        if expected.version <= state.user_version {
            match applied_by_version.get(&expected.version) {
                None => issues.push(format!(
                    "missing schema_migration ledger row for version {}",
                    expected.version
                )),
                Some(applied) => {
                    if applied.sha256 != expected.sha256 {
                        issues.push(format!(
                            "migration {} checksum {} != expected {}",
                            expected.version, applied.sha256, expected.sha256
                        ));
                    }
                    if applied.name != expected.name {
                        issues.push(format!(
                            "migration {} name {} != expected {}",
                            expected.version, applied.name, expected.name
                        ));
                    }
                }
            }
        }
    }

    for applied in &migrations {
        if let Some(expected) = expected_by_version.get(&applied.version)
            && applied.sha256 != expected.sha256
        {
            // Already recorded above when version <= user_version.
            if applied.version > state.user_version {
                issues.push(format!(
                    "migration {} checksum {} != expected {}",
                    applied.version, applied.sha256, expected.sha256
                ));
            }
        }
    }

    Ok(VerifyReport {
        ok: issues.is_empty(),
        application_id: state.application_id,
        user_version: state.user_version,
        schema_version: state.meta_schema_version,
        min_reader_version: state.meta_min_reader_version,
        journal_mode,
        quick_check,
        tables,
        strict_tables,
        migrations,
        issues,
    })
}

fn run_quick_check(conn: &Connection) -> Result<Vec<String>, StoreError> {
    let mut stmt = conn.prepare("PRAGMA quick_check")?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

struct InspectedTables {
    tables: Vec<String>,
    strict_tables: Vec<String>,
    without_rowid_tables: Vec<String>,
}

fn inspect_tables(conn: &Connection) -> Result<InspectedTables, StoreError> {
    // PRAGMA table_list columns: schema, name, type, ncol, wr, strict
    let mut stmt = conn.prepare("PRAGMA table_list")?;
    let mut tables = Vec::new();
    let mut strict_tables = Vec::new();
    let mut without_rowid_tables = Vec::new();
    let rows = stmt.query_map([], |row| {
        let schema: String = row.get(0)?;
        let name: String = row.get(1)?;
        let kind: String = row.get(2)?;
        let wr: i64 = row.get(4)?;
        let strict: i64 = row.get(5)?;
        Ok((schema, name, kind, wr, strict))
    })?;
    for row in rows {
        let (schema, name, kind, wr, strict) = row?;
        if schema != "main" || kind != "table" || name.starts_with("sqlite_") {
            continue;
        }
        tables.push(name.clone());
        if wr == 1 {
            without_rowid_tables.push(name.clone());
        }
        if strict == 1 {
            strict_tables.push(name);
        }
    }
    tables.sort();
    strict_tables.sort();
    without_rowid_tables.sort();
    Ok(InspectedTables {
        tables,
        strict_tables,
        without_rowid_tables,
    })
}

fn read_applied_migrations(conn: &Connection) -> Result<Vec<AppliedMigrationRecord>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT version, name, sha256, applied_by_engine
         FROM schema_migration
         ORDER BY version ASC",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(AppliedMigrationRecord {
                version: row.get(0)?,
                name: row.get(1)?,
                sha256: row.get(2)?,
                applied_by_engine: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}
