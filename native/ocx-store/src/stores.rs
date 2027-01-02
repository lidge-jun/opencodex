//! Transactional `store_state`, `store_file`, `state_doc`, and `store_conflict` helpers.
#![forbid(unsafe_code)]

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use ocx_platform::{ensure_no_symlink_components, ensure_not_symlink, now_unix_ms, sha256_bytes};
use rusqlite::{Connection, OptionalExtension, params};

use crate::{EngineKind, OcxDb, StoreError, StorePhase};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogicalStorePhase {
    Legacy,
    Shadow,
    Db,
    DbOnly,
}

impl LogicalStorePhase {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::Shadow => "shadow",
            Self::Db => "db",
            Self::DbOnly => "db_only",
        }
    }

    pub const fn to_db_phase(self) -> StorePhase {
        match self {
            Self::Legacy => StorePhase::Legacy,
            Self::Shadow => StorePhase::Shadow,
            Self::Db => StorePhase::SqlitePrimary,
            Self::DbOnly => StorePhase::SqliteOnly,
        }
    }

    pub fn from_db_str(raw: &str) -> Result<Self, StoreError> {
        match raw.trim() {
            "legacy" => Ok(Self::Legacy),
            "shadow" => Ok(Self::Shadow),
            "db" | "dual_write" | "sqlite_primary" => Ok(Self::Db),
            "db_only" | "sqlite_only" => Ok(Self::DbOnly),
            other => Err(StoreError::InvalidStorePhase(format!(
                "unknown store phase: {other}"
            ))),
        }
    }

    pub const fn can_transition_to(self, next: Self) -> bool {
        matches!(
            (self, next),
            (Self::Legacy, Self::Legacy | Self::Shadow)
                | (Self::Shadow, Self::Legacy | Self::Shadow | Self::Db)
                | (
                    Self::Db,
                    Self::Legacy | Self::Shadow | Self::Db | Self::DbOnly
                )
                | (Self::DbOnly, Self::Db | Self::DbOnly)
        )
    }
}

pub fn parse_db_phase(raw: &str) -> Result<StorePhase, StoreError> {
    match raw {
        "legacy" => Ok(StorePhase::Legacy),
        "shadow" => Ok(StorePhase::Shadow),
        "dual_write" => Ok(StorePhase::DualWrite),
        "sqlite_primary" => Ok(StorePhase::SqlitePrimary),
        "sqlite_only" => Ok(StorePhase::SqliteOnly),
        other => Err(StoreError::InvalidStorePhase(format!(
            "unknown sqlite store_state.phase: {other}"
        ))),
    }
}

const CREDENTIAL_STORE_IDS: &[&str] = &[
    "auth",
    "auth-pre-multiauth",
    "config-migration-backups",
    "config-invalid-backups",
    "auth-invalid-backups",
    "codex-accounts",
    "codex-accounts-invalid-backups",
    "codex-app-server-profile-auth",
    "claude-cli-profile-homes",
    "admin-api-token",
    "service-api-token",
    "service-api-token-previous",
    "orphaned-service-tokens",
    "video-handle-key",
    "codex-installation-secret",
    "dashboard-sessions",
    "hub-management-session",
    "quota-pool-identity",
    "telemetry-profile",
    "remote-workspace-device",
    "remote-workspace-hub",
    "messaging-remote-state",
    "messaging-remote-enrollment",
    "thought-signature-salt",
    "claude-intercept-ca-key",
    "claude-intercept-ca-cert",
    "claude-intercept-proxy-token",
    "codex-desktop-authority",
    "lab-installation-salt",
    "lab-publisher-key",
    "native-profile-vault",
    "native-profile-journal",
    "native-profile-journal-quarantine",
    "native-profile-recovery-block",
    "native-profile-stages",
    "native-profile-stage-marker",
    "credential-wal",
    "spend-ledger-salt",
    "codex-home-change",
    "codex-home-restore",
    "codex-disconnect-recovery",
    "claude-desktop-remote-baseline",
    "claude-desktop-remote-overwrites",
    "integration-snapshots",
    "integration-pending",
    "integration-pending-corrupt",
    "aside-profile-snapshots",
    "aside-profile-pending",
    "aside-profile-pending-corrupt",
    "hermes-profile-pending",
    "hermes-profile-pending-corrupt",
    "integration-cline-pending",
    "integration-gateway-stash",
    "advisor-mcp-backups",
    "link-child-key",
    "runtime-port",
];

pub fn is_credential_store_id(store_id: &str) -> bool {
    CREDENTIAL_STORE_IDS.contains(&store_id)
}

pub fn assert_store_allowed_in_ocx_db(store_id: &str) -> Result<(), StoreError> {
    let trimmed = store_id.trim();
    if trimmed.is_empty()
        || trimmed != store_id
        || store_id.contains('\0')
        || store_id.contains('\r')
        || store_id.contains('\n')
        || store_id.contains('/')
        || store_id.contains('\\')
    {
        return Err(StoreError::InvalidStorePhase(format!(
            "invalid store id: {store_id:?}"
        )));
    }
    if is_credential_store_id(store_id) {
        return Err(StoreError::SecretStoreRefused(store_id.to_string()));
    }
    Ok(())
}

pub fn validate_store_rel_path(
    home_dir: &Path,
    rel_path: &str,
) -> Result<(String, PathBuf), StoreError> {
    if rel_path.is_empty() || rel_path.contains('\0') {
        return Err(StoreError::InvalidStorePath(format!(
            "store relative path is empty or contains NUL: {rel_path:?}"
        )));
    }
    let candidate = Path::new(rel_path);
    if candidate.is_absolute() {
        return Err(StoreError::InvalidStorePath(format!(
            "store path must be relative to home: {rel_path}"
        )));
    }
    let mut parts = Vec::new();
    for component in candidate.components() {
        match component {
            Component::Normal(seg) => {
                let s = seg.to_str().ok_or_else(|| {
                    StoreError::InvalidStorePath("non-UTF-8 path segment".to_string())
                })?;
                parts.push(s.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(StoreError::InvalidStorePath(format!(
                    "store relative path escapes home: {rel_path}"
                )));
            }
        }
    }
    if parts.is_empty() {
        return Err(StoreError::InvalidStorePath(format!(
            "store relative path has no segments: {rel_path}"
        )));
    }
    let normalized = parts.join("/");
    let mut absolute = home_dir.to_path_buf();
    for part in &parts {
        absolute.push(part);
    }
    Ok((normalized, absolute))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileSnapshot {
    pub bytes: Vec<u8>,
    pub sha256: String,
    pub byte_len: i64,
    pub mtime_ms: i64,
}

pub fn read_file_snapshot_if_present(path: &Path) -> Result<Option<FileSnapshot>, StoreError> {
    read_file_snapshot_if_present_under(None, path)
}

pub fn read_file_snapshot_if_present_under(
    root: Option<&Path>,
    path: &Path,
) -> Result<Option<FileSnapshot>, StoreError> {
    if let Some(root_dir) = root {
        ensure_no_symlink_components(root_dir, path)?;
    } else {
        ensure_not_symlink(path)?;
    }
    match fs::metadata(path) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err(StoreError::InvalidStorePath(format!(
                    "expected regular file at {}",
                    path.display()
                )));
            }
            let bytes = fs::read(path)?;
            let sha256 = sha256_bytes(&bytes);
            let byte_len = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .and_then(|d| i64::try_from(d.as_millis()).ok())
                .unwrap_or(0);
            Ok(Some(FileSnapshot {
                bytes,
                sha256,
                byte_len,
                mtime_ms,
            }))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(StoreError::Io(err)),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreStateRecord {
    pub store_id: String,
    pub phase: LogicalStorePhase,
    pub db_phase: StorePhase,
    pub format_version: i64,
    pub min_reader_version: i64,
    pub generation: i64,
    pub legacy_sha256: Option<String>,
    pub sqlite_sha256: Option<String>,
    pub updated_at_ms: i64,
    pub updated_by_engine: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreFileRecord {
    pub store_id: String,
    pub rel_path: String,
    pub sha256: String,
    pub byte_len: i64,
    pub mtime_ms: i64,
    pub observed_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateDocRecord {
    pub store_id: String,
    pub doc_key: String,
    pub schema_version: i64,
    pub generation: i64,
    pub payload_json: String,
    pub content_sha256: String,
    pub updated_at_ms: i64,
    pub updated_by_engine: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreConflictRecord {
    pub id: i64,
    pub store_id: String,
    pub entity_key: String,
    pub conflict_kind: String,
    pub expected_generation: Option<i64>,
    pub observed_generation: Option<i64>,
    pub local_sha256: Option<String>,
    pub remote_sha256: Option<String>,
    pub detail_json: String,
    pub status: String,
    pub detected_at_ms: i64,
    pub resolved_at_ms: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct SetStorePhaseOptions {
    pub format_version: Option<i64>,
    pub min_reader_version: Option<i64>,
    pub engine: EngineKind,
    pub now_unix_ms: Option<i64>,
    pub force: bool,
    pub legacy_sha256: Option<Option<String>>,
    pub sqlite_sha256: Option<Option<String>>,
}

impl Default for SetStorePhaseOptions {
    fn default() -> Self {
        Self {
            format_version: None,
            min_reader_version: None,
            engine: EngineKind::Rust,
            now_unix_ms: None,
            force: false,
            legacy_sha256: None,
            sqlite_sha256: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetStorePhaseResult {
    pub previous_phase: LogicalStorePhase,
    pub state: StoreStateRecord,
}

fn map_store_state_row(row: &rusqlite::Row<'_>) -> Result<StoreStateRecord, StoreError> {
    let raw_phase: String = row.get(1)?;
    let db_phase = parse_db_phase(&raw_phase)?;
    let phase = LogicalStorePhase::from_db_str(&raw_phase)?;
    Ok(StoreStateRecord {
        store_id: row.get(0)?,
        phase,
        db_phase,
        format_version: row.get(2)?,
        min_reader_version: row.get(3)?,
        generation: row.get(4)?,
        legacy_sha256: row.get(5)?,
        sqlite_sha256: row.get(6)?,
        updated_at_ms: row.get(7)?,
        updated_by_engine: row.get(8)?,
    })
}

pub fn get_store_state_on_conn(
    conn: &Connection,
    store_id: &str,
) -> Result<Option<StoreStateRecord>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT store_id, phase, format_version, min_reader_version, generation,
                legacy_sha256, sqlite_sha256, updated_at_ms, updated_by_engine
         FROM store_state WHERE store_id = ?1",
    )?;
    let mut rows = stmt.query([store_id])?;
    if let Some(row) = rows.next()? {
        Ok(Some(map_store_state_row(row)?))
    } else {
        Ok(None)
    }
}

pub fn list_store_states_on_conn(conn: &Connection) -> Result<Vec<StoreStateRecord>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT store_id, phase, format_version, min_reader_version, generation,
                legacy_sha256, sqlite_sha256, updated_at_ms, updated_by_engine
         FROM store_state ORDER BY store_id ASC",
    )?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(map_store_state_row(row)?);
    }
    Ok(out)
}

pub fn set_store_phase_on_conn(
    conn: &Connection,
    store_id: &str,
    target_phase: LogicalStorePhase,
    options: &SetStorePhaseOptions,
) -> Result<SetStorePhaseResult, StoreError> {
    assert_store_allowed_in_ocx_db(store_id)?;
    let existing = get_store_state_on_conn(conn, store_id)?;
    let previous_phase = existing
        .as_ref()
        .map_or(LogicalStorePhase::Legacy, |row| row.phase);
    if !options.force && !previous_phase.can_transition_to(target_phase) {
        return Err(StoreError::InvalidStorePhase(format!(
            "invalid phase transition for store \"{store_id}\": {} -> {}",
            previous_phase.as_str(),
            target_phase.as_str()
        )));
    }

    let format_version = options
        .format_version
        .or_else(|| existing.as_ref().map(|row| row.format_version))
        .unwrap_or(1);
    let min_reader_version = options
        .min_reader_version
        .or_else(|| existing.as_ref().map(|row| row.min_reader_version))
        .unwrap_or(format_version);
    let now = options.now_unix_ms.unwrap_or_else(now_unix_ms);
    let db_phase = target_phase.to_db_phase().as_str();
    let next_generation = match &existing {
        Some(row) => row.generation + i64::from(previous_phase != target_phase),
        None => 1,
    };
    let legacy_sha256 = match &options.legacy_sha256 {
        Some(value) => value.clone(),
        None => existing.as_ref().and_then(|row| row.legacy_sha256.clone()),
    };
    let sqlite_sha256 = match &options.sqlite_sha256 {
        Some(value) => value.clone(),
        None => existing.as_ref().and_then(|row| row.sqlite_sha256.clone()),
    };

    conn.execute(
        "INSERT INTO store_state
           (store_id, phase, format_version, min_reader_version, generation,
            legacy_sha256, sqlite_sha256, updated_at_ms, updated_by_engine)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(store_id) DO UPDATE SET
           phase = excluded.phase,
           format_version = excluded.format_version,
           min_reader_version = excluded.min_reader_version,
           generation = excluded.generation,
           legacy_sha256 = excluded.legacy_sha256,
           sqlite_sha256 = excluded.sqlite_sha256,
           updated_at_ms = excluded.updated_at_ms,
           updated_by_engine = excluded.updated_by_engine",
        params![
            store_id,
            db_phase,
            format_version,
            min_reader_version,
            next_generation,
            legacy_sha256,
            sqlite_sha256,
            now,
            options.engine.as_str(),
        ],
    )?;

    let state = get_store_state_on_conn(conn, store_id)?.ok_or_else(|| {
        StoreError::InvalidStorePhase(format!("missing store_state after update for {store_id}"))
    })?;
    Ok(SetStorePhaseResult {
        previous_phase,
        state,
    })
}

pub fn set_store_phase(
    db: &mut OcxDb,
    store_id: &str,
    target_phase: LogicalStorePhase,
    options: &SetStorePhaseOptions,
) -> Result<SetStorePhaseResult, StoreError> {
    db.with_write_tx(|tx| set_store_phase_on_conn(tx, store_id, target_phase, options))
}

pub fn get_store_file_on_conn(
    conn: &Connection,
    store_id: &str,
    rel_path: &str,
) -> Result<Option<StoreFileRecord>, StoreError> {
    let row = conn
        .query_row(
            "SELECT store_id, rel_path, sha256, byte_len, mtime_ms, observed_at_ms
             FROM store_file WHERE store_id = ?1 AND rel_path = ?2",
            params![store_id, rel_path],
            |row| {
                Ok(StoreFileRecord {
                    store_id: row.get(0)?,
                    rel_path: row.get(1)?,
                    sha256: row.get(2)?,
                    byte_len: row.get(3)?,
                    mtime_ms: row.get(4)?,
                    observed_at_ms: row.get(5)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn upsert_store_file_on_conn(
    conn: &Connection,
    record: &StoreFileRecord,
) -> Result<(), StoreError> {
    assert_store_allowed_in_ocx_db(&record.store_id)?;
    conn.execute(
        "INSERT INTO store_file (store_id, rel_path, sha256, byte_len, mtime_ms, observed_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(store_id, rel_path) DO UPDATE SET
           sha256 = excluded.sha256,
           byte_len = excluded.byte_len,
           mtime_ms = excluded.mtime_ms,
           observed_at_ms = excluded.observed_at_ms",
        params![
            record.store_id,
            record.rel_path,
            record.sha256,
            record.byte_len,
            record.mtime_ms,
            record.observed_at_ms,
        ],
    )?;
    Ok(())
}

pub fn get_state_doc_on_conn(
    conn: &Connection,
    store_id: &str,
    doc_key: &str,
) -> Result<Option<StateDocRecord>, StoreError> {
    let row = conn
        .query_row(
            "SELECT store_id, doc_key, schema_version, generation, payload_json,
                    content_sha256, updated_at_ms, updated_by_engine
             FROM state_doc WHERE store_id = ?1 AND doc_key = ?2",
            params![store_id, doc_key],
            |row| {
                Ok(StateDocRecord {
                    store_id: row.get(0)?,
                    doc_key: row.get(1)?,
                    schema_version: row.get(2)?,
                    generation: row.get(3)?,
                    payload_json: row.get(4)?,
                    content_sha256: row.get(5)?,
                    updated_at_ms: row.get(6)?,
                    updated_by_engine: row.get(7)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn upsert_state_doc_on_conn(
    conn: &Connection,
    store_id: &str,
    doc_key: &str,
    schema_version: Option<i64>,
    payload_json: &str,
    engine: EngineKind,
    now: i64,
) -> Result<StateDocRecord, StoreError> {
    assert_store_allowed_in_ocx_db(store_id)?;
    let existing = get_state_doc_on_conn(conn, store_id, doc_key)?;
    let generation = existing.as_ref().map_or(1, |row| row.generation + 1);
    let effective_schema = schema_version
        .or_else(|| existing.as_ref().map(|row| row.schema_version))
        .unwrap_or(1);
    let content_sha256 = sha256_bytes(payload_json.as_bytes());

    conn.execute(
        "INSERT INTO state_doc
           (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(store_id, doc_key) DO UPDATE SET
           schema_version = excluded.schema_version,
           generation = excluded.generation,
           payload_json = excluded.payload_json,
           content_sha256 = excluded.content_sha256,
           updated_at_ms = excluded.updated_at_ms,
           updated_by_engine = excluded.updated_by_engine",
        params![
            store_id,
            doc_key,
            effective_schema,
            generation,
            payload_json,
            content_sha256,
            now,
            engine.as_str(),
        ],
    )?;

    Ok(StateDocRecord {
        store_id: store_id.to_string(),
        doc_key: doc_key.to_string(),
        schema_version: effective_schema,
        generation,
        payload_json: payload_json.to_string(),
        content_sha256,
        updated_at_ms: now,
        updated_by_engine: engine.as_str().to_string(),
    })
}

pub struct NewStoreConflict<'a> {
    pub store_id: &'a str,
    pub entity_key: &'a str,
    pub conflict_kind: &'a str,
    pub expected_generation: Option<i64>,
    pub observed_generation: Option<i64>,
    pub local_sha256: Option<&'a str>,
    pub remote_sha256: Option<&'a str>,
    pub detail_json: &'a str,
    pub detected_at_ms: i64,
}

pub fn record_store_conflict_on_conn(
    conn: &Connection,
    conflict: &NewStoreConflict<'_>,
) -> Result<i64, StoreError> {
    assert_store_allowed_in_ocx_db(conflict.store_id)?;
    conn.execute(
        "INSERT INTO store_conflict
           (store_id, entity_key, conflict_kind, expected_generation, observed_generation,
            local_sha256, remote_sha256, detail_json, status, detected_at_ms, resolved_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'open', ?9, NULL)",
        params![
            conflict.store_id,
            conflict.entity_key,
            conflict.conflict_kind,
            conflict.expected_generation,
            conflict.observed_generation,
            conflict.local_sha256,
            conflict.remote_sha256,
            conflict.detail_json,
            conflict.detected_at_ms,
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn list_open_conflicts_on_conn(
    conn: &Connection,
    store_id: Option<&str>,
) -> Result<Vec<StoreConflictRecord>, StoreError> {
    let sql = if store_id.is_some() {
        "SELECT id, store_id, entity_key, conflict_kind, expected_generation, observed_generation,
                local_sha256, remote_sha256, detail_json, status, detected_at_ms, resolved_at_ms
         FROM store_conflict WHERE status = 'open' AND store_id = ?1 ORDER BY id ASC"
    } else {
        "SELECT id, store_id, entity_key, conflict_kind, expected_generation, observed_generation,
                local_sha256, remote_sha256, detail_json, status, detected_at_ms, resolved_at_ms
         FROM store_conflict WHERE status = 'open' ORDER BY id ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<StoreConflictRecord> {
        Ok(StoreConflictRecord {
            id: row.get(0)?,
            store_id: row.get(1)?,
            entity_key: row.get(2)?,
            conflict_kind: row.get(3)?,
            expected_generation: row.get(4)?,
            observed_generation: row.get(5)?,
            local_sha256: row.get(6)?,
            remote_sha256: row.get(7)?,
            detail_json: row.get(8)?,
            status: row.get(9)?,
            detected_at_ms: row.get(10)?,
            resolved_at_ms: row.get(11)?,
        })
    };
    let collected = match store_id {
        Some(id) => stmt
            .query_map([id], map_row)?
            .collect::<Result<Vec<_>, _>>()?,
        None => stmt
            .query_map([], map_row)?
            .collect::<Result<Vec<_>, _>>()?,
    };
    Ok(collected)
}
