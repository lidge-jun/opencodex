use crate::error::CredentialError;
use crate::fs_atomic::{
    PathPresence, assert_private_sqlite_path, ensure_private_dir, harden_file_0600, sync_parent_dir,
};
use crate::hash::is_credential_grant;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CREDENTIAL_RETIRED_FILENAME: &str = "credential-retired.sqlite";
const FORMAT_VERSION: i64 = 1;
const BUSY_WAIT_MS: u32 = 2_000;

pub fn retired_list_path(home: &Path) -> PathBuf {
    home.join(CREDENTIAL_RETIRED_FILENAME)
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn with_retired_db<T>(
    home: &Path,
    work: impl FnOnce(&Connection) -> Result<T, CredentialError>,
) -> Result<T, CredentialError> {
    ensure_private_dir(home)?;
    let path = retired_list_path(home);
    let created = assert_private_sqlite_path(&path)? == PathPresence::Absent;
    let conn = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )
    .map_err(|err| CredentialError::Retryable {
        code: "CREDENTIAL_RETIRED_LIST",
        message: format!("cannot open {CREDENTIAL_RETIRED_FILENAME}: {err}"),
    })?;
    harden_file_0600(&path)?;
    conn.execute_batch(&format!(
        "PRAGMA busy_timeout={BUSY_WAIT_MS}; \
         PRAGMA journal_mode=DELETE; \
         PRAGMA synchronous=EXTRA; \
         PRAGMA fullfsync=ON;"
    ))
    .map_err(|err| CredentialError::Retryable {
        code: "CREDENTIAL_RETIRED_LIST",
        message: format!("cannot configure {CREDENTIAL_RETIRED_FILENAME}: {err}"),
    })?;

    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|err| CredentialError::Retryable {
            code: "CREDENTIAL_RETIRED_LIST",
            message: format!("cannot read user_version: {err}"),
        })?;
    if version > FORMAT_VERSION {
        return Err(CredentialError::Retryable {
            code: "CREDENTIAL_RETIRED_LIST",
            message: "credential-retired.sqlite was written by a newer version".to_owned(),
        });
    }
    if version < FORMAT_VERSION {
        conn.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS retired \
             (hash TEXT PRIMARY KEY, successor TEXT, at INTEGER NOT NULL) WITHOUT ROWID; \
             PRAGMA user_version={FORMAT_VERSION};"
        ))
        .map_err(|err| CredentialError::Retryable {
            code: "CREDENTIAL_RETIRED_LIST",
            message: format!("cannot migrate retired table: {err}"),
        })?;
    }
    if created {
        sync_parent_dir(&path)?;
    }
    work(&conn)
}

fn lookup_successor(
    conn: &Connection,
    grant: &str,
) -> Result<Option<Option<String>>, CredentialError> {
    conn.query_row(
        "SELECT successor FROM retired WHERE hash = ?1",
        [grant],
        |row| row.get::<_, Option<String>>(0),
    )
    .optional()
    .map_err(|err| CredentialError::Retryable {
        code: "CREDENTIAL_RETIRED_LIST",
        message: format!("retired lookup failed: {err}"),
    })
}

pub fn retire_grant(
    home: &Path,
    grant: &str,
    successor: Option<&str>,
) -> Result<(), CredentialError> {
    if !is_credential_grant(grant) || successor.is_some_and(|s| !is_credential_grant(s)) {
        return Err(CredentialError::InvalidInput(
            "invalid credential grant".to_owned(),
        ));
    }
    with_retired_db(home, |conn| {
        conn.execute(
            "INSERT INTO retired (hash, successor, at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(hash) DO UPDATE SET successor = COALESCE(successor, excluded.successor)",
            rusqlite::params![grant, successor, now_epoch_ms()],
        )
        .map_err(|err| CredentialError::Retryable {
            code: "CREDENTIAL_RETIRED_LIST",
            message: format!("retire grant failed: {err}"),
        })?;
        Ok(())
    })
}

pub fn is_grant_retired(home: &Path, grant: &str) -> Result<bool, CredentialError> {
    if !is_credential_grant(grant) {
        return Err(CredentialError::InvalidInput(
            "invalid credential grant".to_owned(),
        ));
    }
    if assert_private_sqlite_path(&retired_list_path(home))? == PathPresence::Absent {
        return Ok(false);
    }
    with_retired_db(home, |conn| Ok(lookup_successor(conn, grant)?.is_some()))
}

pub fn grant_successor(home: &Path, grant: &str) -> Result<Option<String>, CredentialError> {
    if !is_credential_grant(grant) {
        return Err(CredentialError::InvalidInput(
            "invalid credential grant".to_owned(),
        ));
    }
    if assert_private_sqlite_path(&retired_list_path(home))? == PathPresence::Absent {
        return Ok(None);
    }
    with_retired_db(home, |conn| {
        let mut seen = HashSet::new();
        let mut current = grant.to_owned();
        while let Some(next_opt) = lookup_successor(conn, &current)? {
            seen.insert(current.clone());
            let Some(next) = next_opt else {
                return Ok(None);
            };
            if seen.contains(&next) {
                return Ok(None);
            }
            current = next;
        }
        Ok(if seen.is_empty() { None } else { Some(current) })
    })
}
