use std::collections::HashSet;
use std::fmt;
use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::alias_lock::ALIAS_LOCK_WAIT_MS;
use super::ssh_argv::ExplicitRoute;
use super::{
    atomic_write_private_file, format_iso8601_utc, parse_iso8601_ms, with_link_mutation_lock,
};

pub use super::operations_parse::{
    is_api_key_id, is_digest, is_error_code, is_link_id, is_operation_id, parse_operations_journal,
};

pub const OPERATION_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const OPERATION_JOURNAL_MAX_UNSETTLED: usize = 256;
pub const OPERATION_JOURNAL_MAX_SETTLED: usize = 256;
pub const OPERATION_REPLAY_MIN_MS: i64 = 2 * 60 * 60 * 1000;
pub const OPERATION_PRUNE_FLOOR_MS: i64 =
    OPERATION_REPLAY_MIN_MS + (ALIAS_LOCK_WAIT_MS as i64) + 60_000;
pub const OPERATION_JOURNAL_MAX_RECENT_SETTLED: usize = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationKind {
    Enroll,
    Revoke,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationState {
    Open,
    Committed,
    FailedClean,
    Residual,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationEffect {
    Plant,
    KeyIssued,
    LinkRecorded,
    ChildEnrolled,
    RelayVerified,
    RemoteCleanup,
    KeyRevoked,
    RecordRemoved,
}

impl OperationEffect {
    pub const fn valid_for(self, kind: OperationKind) -> bool {
        match kind {
            OperationKind::Enroll => matches!(
                self,
                Self::Plant
                    | Self::KeyIssued
                    | Self::LinkRecorded
                    | Self::ChildEnrolled
                    | Self::RelayVerified
            ),
            OperationKind::Revoke => matches!(
                self,
                Self::RemoteCleanup | Self::KeyRevoked | Self::RecordRemoved
            ),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Plant => "plant",
            Self::KeyIssued => "key_issued",
            Self::LinkRecorded => "link_recorded",
            Self::ChildEnrolled => "child_enrolled",
            Self::RelayVerified => "relay_verified",
            Self::RemoteCleanup => "remote_cleanup",
            Self::KeyRevoked => "key_revoked",
            Self::RecordRemoved => "record_removed",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "plant" => Some(Self::Plant),
            "key_issued" => Some(Self::KeyIssued),
            "link_recorded" => Some(Self::LinkRecorded),
            "child_enrolled" => Some(Self::ChildEnrolled),
            "relay_verified" => Some(Self::RelayVerified),
            "remote_cleanup" => Some(Self::RemoteCleanup),
            "key_revoked" => Some(Self::KeyRevoked),
            "record_removed" => Some(Self::RecordRemoved),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectPhase {
    Intent,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectMark {
    pub effect: OperationEffect,
    pub phase: EffectPhase,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollReservation {
    pub link_id: String,
    pub api_key_id: String,
    pub tunnel_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explicit_route: Option<ExplicitRoute>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclusive: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationErrorRecord {
    pub code: String,
    pub status: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeReceipt {
    pub purged: bool,
    pub link_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkOperation {
    pub operation_id: String,
    pub kind: OperationKind,
    pub alias: String,
    pub digest: String,
    pub created_at: String,
    pub updated_at: String,
    pub state: OperationState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reserved: Option<EnrollReservation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_id: Option<String>,
    pub effects: Vec<EffectMark>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<OperationErrorRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<PurgeReceipt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_residual: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationsJournal {
    pub version: u32,
    pub operations: Vec<LinkOperation>,
}

impl Default for OperationsJournal {
    fn default() -> Self {
        Self {
            version: 1,
            operations: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperationsJournalError(pub String);

impl fmt::Display for OperationsJournalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<io::Error> for OperationsJournalError {
    fn from(err: io::Error) -> Self {
        Self(format!("operations.json lock/io error: {err}"))
    }
}

impl std::error::Error for OperationsJournalError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JournalFullBound {
    Unsettled,
    Recent,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperationsJournalFullError {
    pub bound: JournalFullBound,
}

impl fmt::Display for OperationsJournalFullError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.bound {
            JournalFullBound::Unsettled => write!(
                f,
                "operations.json holds {OPERATION_JOURNAL_MAX_UNSETTLED} unsettled entries"
            ),
            JournalFullBound::Recent => write!(
                f,
                "operations.json holds {OPERATION_JOURNAL_MAX_RECENT_SETTLED} entries settled within 2 hours and three minutes"
            ),
        }
    }
}

impl std::error::Error for OperationsJournalFullError {}

pub fn operations_journal_path(config_dir: &Path) -> PathBuf {
    config_dir.join("link").join("operations.json")
}

fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_json).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut sorted = Map::with_capacity(map.len());
            for key in keys {
                if let Some(v) = map.get(key) {
                    sorted.insert(key.clone(), canonicalize_json(v));
                }
            }
            Value::Object(sorted)
        }
        other => other.clone(),
    }
}

pub fn operation_digest(params: &Value) -> String {
    let canonical = canonicalize_json(params);
    let encoded = serde_json::to_string(&canonical).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(encoded.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub fn enroll_operation_digest(
    alias: &str,
    fingerprint: Option<&str>,
    explicit_route: Option<&ExplicitRoute>,
    exclusive: Option<bool>,
    require_ephemeral: bool,
) -> String {
    let mut map = Map::new();
    map.insert("kind".to_owned(), Value::String("enroll".to_owned()));
    map.insert("alias".to_owned(), Value::String(alias.to_owned()));
    map.insert(
        "fingerprint".to_owned(),
        match fingerprint {
            Some(fp) => Value::String(fp.to_owned()),
            None => Value::Null,
        },
    );
    if let Some(route) = explicit_route
        && let Ok(val) = serde_json::to_value(route)
    {
        map.insert("explicitRoute".to_owned(), val);
    }
    if let Some(excl) = exclusive {
        map.insert("exclusive".to_owned(), Value::Bool(excl));
    }
    map.insert(
        "requireEphemeral".to_owned(),
        Value::Bool(require_ephemeral),
    );
    operation_digest(&Value::Object(map))
}

pub fn revoke_operation_digest(link_id: &str, purge: bool, force: bool) -> String {
    let mut map = Map::new();
    map.insert("kind".to_owned(), Value::String("revoke".to_owned()));
    map.insert("linkId".to_owned(), Value::String(link_id.to_owned()));
    map.insert("purge".to_owned(), Value::Bool(purge));
    map.insert("force".to_owned(), Value::Bool(force));
    operation_digest(&Value::Object(map))
}

pub fn has_effect(op: &LinkOperation, effect: OperationEffect, phase: EffectPhase) -> bool {
    op.effects
        .iter()
        .any(|mark| mark.effect == effect && mark.phase == phase)
}

pub fn read_operations_journal(path: &Path) -> Result<OperationsJournal, OperationsJournalError> {
    let text = match fs::read_to_string(path) {
        Ok(t) => t,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Ok(OperationsJournal::default());
        }
        Err(err) => {
            return Err(OperationsJournalError(format!(
                "could not read operations.json: {err}"
            )));
        }
    };
    parse_operations_journal(&text)
}

pub fn write_operations_journal(
    path: &Path,
    journal: &OperationsJournal,
) -> Result<(), OperationsJournalError> {
    let json = serde_json::to_string(journal).map_err(|err| {
        OperationsJournalError(format!("could not serialize operations.json: {err}"))
    })?;
    let normalized = parse_operations_journal(&json)?;
    let pretty = serde_json::to_string_pretty(&normalized).map_err(|err| {
        OperationsJournalError(format!("could not format operations.json: {err}"))
    })?;
    atomic_write_private_file(path, &format!("{pretty}\n"))
        .map_err(|err| OperationsJournalError(format!("could not write operations.json: {err}")))
}

fn is_settled(op: &LinkOperation) -> bool {
    matches!(
        op.state,
        OperationState::Committed | OperationState::FailedClean
    ) || (matches!(op.state, OperationState::Residual | OperationState::Unknown)
        && op.resolved_at.is_some())
}

fn settled_at_ms(op: &LinkOperation) -> i64 {
    let ts = op
        .resolved_at
        .as_deref()
        .or(op.finished_at.as_deref())
        .unwrap_or(&op.updated_at);
    parse_iso8601_ms(ts).unwrap_or(0)
}

pub fn prune_operations<F>(journal: &OperationsJournal, now_ms: i64, keep: F) -> OperationsJournal
where
    F: Fn(&LinkOperation) -> bool,
{
    let expired = |at: Option<&str>| -> bool {
        at.and_then(parse_iso8601_ms)
            .is_some_and(|ms| now_ms.saturating_sub(ms) > OPERATION_RETENTION_MS)
    };
    let retained: Vec<LinkOperation> = journal
        .operations
        .iter()
        .filter(|op| {
            if keep(op) {
                return true;
            }
            match op.state {
                OperationState::Committed | OperationState::FailedClean => {
                    !expired(op.finished_at.as_deref())
                }
                OperationState::Residual | OperationState::Unknown => {
                    !expired(op.resolved_at.as_deref())
                }
                OperationState::Open => true,
            }
        })
        .cloned()
        .collect();

    let settled_count = retained.iter().filter(|op| is_settled(op)).count();
    if settled_count <= OPERATION_JOURNAL_MAX_SETTLED {
        return OperationsJournal {
            version: 1,
            operations: retained,
        };
    }
    let mut candidates: Vec<(i64, usize)> = retained
        .iter()
        .enumerate()
        .filter(|(_, op)| {
            is_settled(op)
                && !keep(op)
                && now_ms.saturating_sub(settled_at_ms(op)) > OPERATION_PRUNE_FLOOR_MS
        })
        .map(|(idx, op)| (settled_at_ms(op), idx))
        .collect();
    candidates.sort_by_key(|&(at, idx)| (at, idx));
    let drop_count = settled_count - OPERATION_JOURNAL_MAX_SETTLED;
    let dropped: HashSet<usize> = candidates
        .into_iter()
        .take(drop_count)
        .map(|(_, idx)| idx)
        .collect();
    let operations = retained
        .into_iter()
        .enumerate()
        .filter(|(idx, _)| !dropped.contains(idx))
        .map(|(_, op)| op)
        .collect();
    OperationsJournal {
        version: 1,
        operations,
    }
}

pub fn assert_room_for_new_operation(
    journal: &OperationsJournal,
    now_ms: i64,
) -> Result<(), OperationsJournalFullError> {
    let kept = prune_operations(journal, now_ms, |_| false).operations;
    if kept.iter().filter(|op| !is_settled(op)).count() >= OPERATION_JOURNAL_MAX_UNSETTLED {
        return Err(OperationsJournalFullError {
            bound: JournalFullBound::Unsettled,
        });
    }
    let recent = kept
        .iter()
        .filter(|op| {
            is_settled(op) && now_ms.saturating_sub(settled_at_ms(op)) <= OPERATION_PRUNE_FLOOR_MS
        })
        .count();
    if recent >= OPERATION_JOURNAL_MAX_RECENT_SETTLED {
        return Err(OperationsJournalFullError {
            bound: JournalFullBound::Recent,
        });
    }
    Ok(())
}

pub fn update_operations_journal<T, C, K>(
    path: &Path,
    now_ms: i64,
    change: C,
    keep: K,
) -> Result<T, OperationsJournalError>
where
    C: FnOnce(&mut OperationsJournal) -> Result<T, OperationsJournalError>,
    K: Fn(&LinkOperation) -> bool,
{
    with_link_mutation_lock(path, || {
        let mut journal = read_operations_journal(path)?;
        let before = serde_json::to_string(&journal).unwrap_or_default();
        let result = change(&mut journal)?;
        let next = prune_operations(&journal, now_ms, keep);
        if serde_json::to_string(&next).unwrap_or_default() != before {
            write_operations_journal(path, &next)?;
        }
        Ok(result)
    })
}

pub fn find_operation<'a>(
    journal: &'a OperationsJournal,
    operation_id: &str,
) -> Option<&'a LinkOperation> {
    journal
        .operations
        .iter()
        .find(|op| op.operation_id == operation_id)
}

pub fn find_operation_mut<'a>(
    journal: &'a mut OperationsJournal,
    operation_id: &str,
) -> Option<&'a mut LinkOperation> {
    journal
        .operations
        .iter_mut()
        .find(|op| op.operation_id == operation_id)
}

pub fn open_enrollment_for<'a>(
    journal: &'a OperationsJournal,
    alias: &str,
    except: Option<&str>,
) -> Option<&'a LinkOperation> {
    let wanted = alias.to_lowercase();
    journal.operations.iter().find(|op| {
        op.kind == OperationKind::Enroll
            && op.state == OperationState::Open
            && except != Some(op.operation_id.as_str())
            && op.alias.to_lowercase() == wanted
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveOutcome {
    Resolved(Box<LinkOperation>),
    NotResolvable,
    NotFound,
}

pub fn resolve_link_operation<K>(
    path: &Path,
    operation_id: &str,
    now_ms: i64,
    keep: K,
) -> Result<ResolveOutcome, OperationsJournalError>
where
    K: Fn(&LinkOperation) -> bool,
{
    update_operations_journal(
        path,
        now_ms,
        |journal| {
            let Some(op) = find_operation_mut(journal, operation_id) else {
                return Ok(ResolveOutcome::NotFound);
            };
            if !matches!(op.state, OperationState::Residual | OperationState::Unknown) {
                return Ok(ResolveOutcome::NotResolvable);
            }
            if op.resolved_at.is_none() {
                let ts = format_iso8601_utc(now_ms);
                op.resolved_at = Some(ts.clone());
                op.updated_at = ts;
            }
            Ok(ResolveOutcome::Resolved(Box::new(op.clone())))
        },
        keep,
    )
}

fn live_revokes() -> &'static Mutex<HashSet<String>> {
    static LIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    LIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

fn live_revoke_key(path: &Path, operation_id: &str) -> String {
    format!("{}\0{operation_id}", path.display())
}

pub fn mark_revoke_live(path: &Path, operation_id: &str, live: bool) {
    let mut guard = live_revokes().lock().unwrap_or_else(|e| e.into_inner());
    let key = live_revoke_key(path, operation_id);
    if live {
        guard.insert(key);
    } else {
        guard.remove(&key);
    }
}

pub fn revoke_suspends_link<F>(journal: &OperationsJournal, link_id: &str, is_live: F) -> bool
where
    F: Fn(&str) -> bool,
{
    journal.operations.iter().any(|op| {
        op.kind == OperationKind::Revoke
            && op.link_id.as_deref() == Some(link_id)
            && op.resolved_at.is_none()
            && has_effect(op, OperationEffect::RemoteCleanup, EffectPhase::Intent)
            && match op.state {
                OperationState::Open => !is_live(&op.operation_id),
                OperationState::Unknown => true,
                _ => false,
            }
    })
}

pub fn link_suspended_by_revoke(path: &Path, link_id: &str) -> bool {
    if !path.exists() {
        return false;
    }
    let Ok(journal) = read_operations_journal(path) else {
        return false;
    };
    let guard = live_revokes().lock().unwrap_or_else(|e| e.into_inner());
    revoke_suspends_link(&journal, link_id, |id| {
        guard.contains(&live_revoke_key(path, id))
    })
}
