//! Crash-safe mirror outbox enqueue, claim, commit, retry, and post-restore dirty marking.
#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use ocx_platform::{now_unix_ms, sha256_bytes};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::stores::{
    LogicalStorePhase, assert_store_allowed_in_ocx_db, get_store_file_on_conn,
    get_store_state_on_conn, list_store_states_on_conn, upsert_state_doc_on_conn,
};
use crate::{EngineKind, OcxDb, StoreError};

pub const LEGACY_MIRROR_TOPIC: &str = "legacy_mirror";
const DEFAULT_MAX_ATTEMPTS: i64 = 8;
const MAX_PRIOR_PENDING_DIGESTS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutboxStatus {
    Pending,
    Processing,
    Done,
    Dead,
}

impl OutboxStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Processing => "processing",
            Self::Done => "done",
            Self::Dead => "dead",
        }
    }

    pub fn from_db_str(raw: &str) -> Result<Self, StoreError> {
        match raw {
            "pending" => Ok(Self::Pending),
            "processing" => Ok(Self::Processing),
            "done" => Ok(Self::Done),
            "dead" => Ok(Self::Dead),
            other => Err(StoreError::InvalidOutboxPayload(format!(
                "unknown outbox status: {other}"
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MirrorOutboxPayload {
    pub version: u32,
    pub store_id: String,
    pub rel_path: String,
    pub generation: i64,
    pub base_sha256: Option<String>,
    pub pending_sha256: String,
    pub pending_body: String,
    pub dirty: bool,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prior_pending_sha256s: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxEntry {
    pub id: i64,
    pub topic: String,
    pub dedupe_key: Option<String>,
    pub payload_json: String,
    pub payload: MirrorOutboxPayload,
    pub status: OutboxStatus,
    pub attempts: i64,
    pub available_at_ms: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EnqueueMirrorWriteOptions {
    pub store_id: String,
    pub rel_path: String,
    pub pending_body: String,
    pub dirty: Option<bool>,
    pub reason: Option<String>,
    pub engine: EngineKind,
    pub now_unix_ms: Option<i64>,
    pub persist_state_doc: bool,
    pub schema_version: Option<i64>,
}

impl EnqueueMirrorWriteOptions {
    pub fn new(
        store_id: impl Into<String>,
        rel_path: impl Into<String>,
        pending_body: impl Into<String>,
    ) -> Self {
        Self {
            store_id: store_id.into(),
            rel_path: rel_path.into(),
            pending_body: pending_body.into(),
            dirty: None,
            reason: None,
            engine: EngineKind::Rust,
            now_unix_ms: None,
            persist_state_doc: true,
            schema_version: None,
        }
    }
}

pub fn mirror_outbox_dedupe_key(store_id: &str, rel_path: &str) -> String {
    format!("{store_id}:{rel_path}")
}

pub fn parse_mirror_outbox_payload(payload_json: &str) -> Result<MirrorOutboxPayload, StoreError> {
    let parsed: MirrorOutboxPayload = serde_json::from_str(payload_json).map_err(|err| {
        StoreError::InvalidOutboxPayload(format!("invalid legacy_mirror payload JSON: {err}"))
    })?;
    if parsed.version != 1 {
        return Err(StoreError::InvalidOutboxPayload(format!(
            "unsupported legacy_mirror payload version: {}",
            parsed.version
        )));
    }
    Ok(parsed)
}

fn map_outbox_row(row: &rusqlite::Row<'_>) -> Result<OutboxEntry, StoreError> {
    let payload_json: String = row.get(3)?;
    let status_raw: String = row.get(4)?;
    let payload = parse_mirror_outbox_payload(&payload_json)?;
    let status = OutboxStatus::from_db_str(&status_raw)?;
    Ok(OutboxEntry {
        id: row.get(0)?,
        topic: row.get(1)?,
        dedupe_key: row.get(2)?,
        payload_json,
        payload,
        status,
        attempts: row.get(5)?,
        available_at_ms: row.get(6)?,
        created_at_ms: row.get(7)?,
        updated_at_ms: row.get(8)?,
        last_error: row.get(9)?,
    })
}

pub fn get_active_mirror_outbox_on_conn(
    conn: &Connection,
    store_id: &str,
    rel_path: &str,
) -> Result<Option<OutboxEntry>, StoreError> {
    let dedupe_key = mirror_outbox_dedupe_key(store_id, rel_path);
    let mut stmt = conn.prepare(
        "SELECT id, topic, dedupe_key, payload_json, status, attempts,
                available_at_ms, created_at_ms, updated_at_ms, last_error
         FROM outbox
         WHERE topic = ?1 AND dedupe_key = ?2 AND status IN ('pending', 'processing')
         ORDER BY id DESC LIMIT 1",
    )?;
    let mut rows = stmt.query(params![LEGACY_MIRROR_TOPIC, dedupe_key])?;
    if let Some(row) = rows.next()? {
        Ok(Some(map_outbox_row(row)?))
    } else {
        Ok(None)
    }
}

pub fn list_active_mirror_outbox_on_conn(
    conn: &Connection,
    store_id: Option<&str>,
) -> Result<Vec<OutboxEntry>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, topic, dedupe_key, payload_json, status, attempts,
                available_at_ms, created_at_ms, updated_at_ms, last_error
         FROM outbox
         WHERE topic = ?1 AND status IN ('pending', 'processing')
         ORDER BY available_at_ms ASC, id ASC",
    )?;
    let mut rows = stmt.query([LEGACY_MIRROR_TOPIC])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let entry = map_outbox_row(row)?;
        if store_id.is_none_or(|id| entry.payload.store_id == id) {
            out.push(entry);
        }
    }
    Ok(out)
}

pub fn count_pending_outbox_on_conn(conn: &Connection) -> Result<i64, StoreError> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM outbox WHERE status IN ('pending', 'processing')",
        [],
        |row| row.get(0),
    )?;
    Ok(count)
}

fn collect_prior_pending_digests(
    existing: Option<&OutboxEntry>,
    next_pending_sha: &str,
) -> Vec<String> {
    let Some(entry) = existing else {
        return Vec::new();
    };
    let mut list = Vec::new();
    for digest in &entry.payload.prior_pending_sha256s {
        if digest != next_pending_sha && !list.contains(digest) {
            list.push(digest.clone());
        }
    }
    if entry.payload.pending_sha256 != next_pending_sha
        && !list.contains(&entry.payload.pending_sha256)
    {
        list.push(entry.payload.pending_sha256.clone());
    }
    if list.len() > MAX_PRIOR_PENDING_DIGESTS {
        let drain_count = list.len() - MAX_PRIOR_PENDING_DIGESTS;
        list.drain(0..drain_count);
    }
    list
}

pub fn enqueue_mirror_write_on_conn(
    conn: &Connection,
    options: &EnqueueMirrorWriteOptions,
) -> Result<OutboxEntry, StoreError> {
    assert_store_allowed_in_ocx_db(&options.store_id)?;
    let now = options.now_unix_ms.unwrap_or_else(now_unix_ms);
    let pending_sha256 = sha256_bytes(options.pending_body.as_bytes());
    let dedupe_key = mirror_outbox_dedupe_key(&options.store_id, &options.rel_path);
    let existing_store = get_store_state_on_conn(conn, &options.store_id)?;
    let existing_file = get_store_file_on_conn(conn, &options.store_id, &options.rel_path)?;
    let existing_outbox =
        get_active_mirror_outbox_on_conn(conn, &options.store_id, &options.rel_path)?;

    let mut generation = existing_store.as_ref().map_or(1, |row| row.generation + 1);
    if options.persist_state_doc {
        let schema_ver = options
            .schema_version
            .or_else(|| existing_store.as_ref().map(|row| row.format_version));
        let doc = upsert_state_doc_on_conn(
            conn,
            &options.store_id,
            &options.rel_path,
            schema_ver,
            &options.pending_body,
            options.engine,
            now,
        )?;
        generation = generation.max(doc.generation);
    }

    if existing_store.is_some() {
        conn.execute(
            "UPDATE store_state
             SET generation = ?1, sqlite_sha256 = ?2, updated_at_ms = ?3, updated_by_engine = ?4
             WHERE store_id = ?5",
            params![
                generation,
                pending_sha256,
                now,
                options.engine.as_str(),
                options.store_id,
            ],
        )?;
    }

    let dirty = options.dirty.unwrap_or_else(|| {
        existing_outbox
            .as_ref()
            .is_some_and(|row| row.payload.dirty)
    });
    let base_sha256 = if dirty {
        None
    } else {
        existing_outbox
            .as_ref()
            .and_then(|row| row.payload.base_sha256.clone())
            .or_else(|| existing_file.as_ref().map(|row| row.sha256.clone()))
            .or_else(|| {
                existing_store
                    .as_ref()
                    .and_then(|row| row.legacy_sha256.clone())
            })
    };
    let prior_pending_sha256s = if dirty {
        Vec::new()
    } else {
        collect_prior_pending_digests(existing_outbox.as_ref(), &pending_sha256)
    };

    let payload = MirrorOutboxPayload {
        version: 1,
        store_id: options.store_id.clone(),
        rel_path: options.rel_path.clone(),
        generation,
        base_sha256,
        pending_sha256,
        pending_body: options.pending_body.clone(),
        dirty,
        reason: options
            .reason
            .clone()
            .unwrap_or_else(|| "write".to_string()),
        prior_pending_sha256s,
    };
    let payload_json = serde_json::to_string(&payload).map_err(|err| {
        StoreError::InvalidOutboxPayload(format!("failed to encode outbox payload: {err}"))
    })?;

    if let Some(active) = existing_outbox {
        conn.execute(
            "UPDATE outbox
             SET payload_json = ?1, status = 'pending', available_at_ms = ?2,
                 updated_at_ms = ?2, last_error = NULL
             WHERE id = ?3",
            params![payload_json, now, active.id],
        )?;
        return get_active_mirror_outbox_on_conn(conn, &options.store_id, &options.rel_path)?
            .ok_or_else(|| {
                StoreError::InvalidOutboxPayload(format!(
                    "missing updated outbox row {}",
                    active.id
                ))
            });
    }

    conn.execute(
        "INSERT INTO outbox
           (topic, dedupe_key, payload_json, status, attempts, available_at_ms, created_at_ms, updated_at_ms, last_error)
         VALUES (?1, ?2, ?3, 'pending', 0, ?4, ?4, ?4, NULL)",
        params![LEGACY_MIRROR_TOPIC, dedupe_key, payload_json, now],
    )?;
    let id = conn.last_insert_rowid();
    get_outbox_by_id_on_conn(conn, id)?.ok_or_else(|| {
        StoreError::InvalidOutboxPayload(format!("missing inserted outbox row {id}"))
    })
}

pub fn enqueue_mirror_write(
    db: &mut OcxDb,
    options: &EnqueueMirrorWriteOptions,
) -> Result<OutboxEntry, StoreError> {
    db.with_write_tx(|tx| enqueue_mirror_write_on_conn(tx, options))
}

fn get_outbox_by_id_on_conn(conn: &Connection, id: i64) -> Result<Option<OutboxEntry>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, topic, dedupe_key, payload_json, status, attempts,
                available_at_ms, created_at_ms, updated_at_ms, last_error
         FROM outbox WHERE id = ?1",
    )?;
    let mut rows = stmt.query([id])?;
    if let Some(row) = rows.next()? {
        Ok(Some(map_outbox_row(row)?))
    } else {
        Ok(None)
    }
}

pub fn claim_mirror_outbox_on_conn(
    conn: &Connection,
    outbox_id: i64,
    now: i64,
) -> Result<Option<OutboxEntry>, StoreError> {
    let changed = conn.execute(
        "UPDATE outbox
         SET status = 'processing', attempts = attempts + 1, updated_at_ms = ?1
         WHERE id = ?2 AND status IN ('pending', 'processing')",
        params![now, outbox_id],
    )?;
    if changed == 0 {
        return Ok(None);
    }
    get_outbox_by_id_on_conn(conn, outbox_id)
}

pub fn mark_outbox_done_on_conn(
    conn: &Connection,
    outbox_id: i64,
    now: i64,
) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE outbox SET status = 'done', updated_at_ms = ?1, last_error = NULL WHERE id = ?2",
        params![now, outbox_id],
    )?;
    Ok(())
}

pub fn mark_outbox_done_if_matching_on_conn(
    conn: &Connection,
    outbox_id: i64,
    expected_payload_json: &str,
    now: i64,
) -> Result<bool, StoreError> {
    let changed = conn.execute(
        "UPDATE outbox
         SET status = 'done', updated_at_ms = ?1, last_error = NULL
         WHERE id = ?2 AND status = 'processing' AND payload_json = ?3",
        params![now, outbox_id, expected_payload_json],
    )?;
    Ok(changed > 0)
}

pub fn mark_outbox_failure_on_conn(
    conn: &Connection,
    outbox_id: i64,
    error_message: &str,
    now: i64,
    retry_delay_ms: i64,
    max_attempts: Option<i64>,
) -> Result<OutboxStatus, StoreError> {
    let attempts: i64 = conn
        .query_row(
            "SELECT attempts FROM outbox WHERE id = ?1",
            [outbox_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let next_status = if attempts >= max_attempts.unwrap_or(DEFAULT_MAX_ATTEMPTS) {
        OutboxStatus::Dead
    } else {
        OutboxStatus::Pending
    };
    let next_available = now.saturating_add(retry_delay_ms.max(0));
    conn.execute(
        "UPDATE outbox SET status = ?1, available_at_ms = ?2, updated_at_ms = ?3, last_error = ?4 WHERE id = ?5",
        params![
            next_status.as_str(),
            next_available,
            now,
            error_message,
            outbox_id,
        ],
    )?;
    Ok(next_status)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirtyRestoreResult {
    pub marked_stores: Vec<String>,
    pub outbox_ids: Vec<i64>,
}

pub fn mark_outbox_dirty_for_restore_on_conn(
    conn: &Connection,
    engine: EngineKind,
    now: i64,
    reason: &str,
) -> Result<DirtyRestoreResult, StoreError> {
    let mut marked_stores = BTreeSet::new();
    let mut outbox_ids = Vec::new();
    let db_phased_stores: BTreeSet<String> = list_store_states_on_conn(conn)?
        .into_iter()
        .filter(|store| store.phase == LogicalStorePhase::Db)
        .map(|store| store.store_id)
        .collect();

    for row in list_active_mirror_outbox_on_conn(conn, None)? {
        if !db_phased_stores.contains(&row.payload.store_id) {
            mark_outbox_done_on_conn(conn, row.id, now)?;
            continue;
        }
        let payload = MirrorOutboxPayload {
            version: 1,
            store_id: row.payload.store_id.clone(),
            rel_path: row.payload.rel_path.clone(),
            generation: row.payload.generation,
            base_sha256: None,
            pending_sha256: row.payload.pending_sha256.clone(),
            pending_body: row.payload.pending_body.clone(),
            dirty: true,
            reason: reason.to_string(),
            prior_pending_sha256s: Vec::new(),
        };
        let encoded = serde_json::to_string(&payload).map_err(|err| {
            StoreError::InvalidOutboxPayload(format!("failed to encode dirty payload: {err}"))
        })?;
        conn.execute(
            "UPDATE outbox
             SET payload_json = ?1, status = 'pending', available_at_ms = ?2,
                 updated_at_ms = ?2, last_error = NULL
             WHERE id = ?3",
            params![encoded, now, row.id],
        )?;
        marked_stores.insert(payload.store_id);
        outbox_ids.push(row.id);
    }

    for store_id in &db_phased_stores {
        let mut stmt = conn.prepare(
            "SELECT doc_key, payload_json FROM state_doc WHERE store_id = ?1 ORDER BY doc_key ASC",
        )?;
        let docs: Vec<(String, String)> = stmt
            .query_map([store_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);

        for (doc_key, payload_json) in docs {
            let mut opts = EnqueueMirrorWriteOptions::new(store_id, doc_key, payload_json);
            opts.dirty = Some(true);
            opts.reason = Some(reason.to_string());
            opts.engine = engine;
            opts.now_unix_ms = Some(now);
            opts.persist_state_doc = false;
            let entry = enqueue_mirror_write_on_conn(conn, &opts)?;
            marked_stores.insert(store_id.clone());
            if !outbox_ids.contains(&entry.id) {
                outbox_ids.push(entry.id);
            }
        }
    }

    conn.execute(
        "INSERT INTO ocx_meta (key, value, updated_at_ms)
         VALUES ('outbox_restore_dirty_at_ms', ?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms",
        params![now.to_string(), now],
    )?;

    Ok(DirtyRestoreResult {
        marked_stores: marked_stores.into_iter().collect(),
        outbox_ids,
    })
}
