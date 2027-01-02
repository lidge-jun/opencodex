use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::crypto_codec::hex_encode_lower;
use super::fs_io::{PrivateFsError, read_private_utf8_bounded, write_private_file_atomic};
use super::validation::{StrictSemver, is_valid_link_id, is_valid_sha256_hex};

pub const DISPATCH_JOURNAL_SCHEMA: &str = "ocx.link.child-update-dispatch/1";
pub const DISPATCH_JOURNAL_VERSION: u32 = 1;
pub const MAX_DISPATCH_JOURNAL_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_RETAINED_SETTLED_ENTRIES: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DispatchOutcome {
    Succeeded,
    UpToDate,
    Busy,
    Offline,
    Refused,
    Failed { suppress_target: bool },
    Uncertain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DispatchPhaseKind {
    IntentPersisted,
    Dispatched,
    Settled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum DispatchPhase {
    IntentPersisted,
    Dispatched,
    Settled { outcome: DispatchOutcome },
}

impl DispatchPhase {
    pub fn kind(self) -> DispatchPhaseKind {
        match self {
            Self::IntentPersisted => DispatchPhaseKind::IntentPersisted,
            Self::Dispatched => DispatchPhaseKind::Dispatched,
            Self::Settled { .. } => DispatchPhaseKind::Settled,
        }
    }

    pub fn is_unsettled(self) -> bool {
        !matches!(self, Self::Settled { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BackoffRecord {
    pub target_version: String,
    pub delay_ms: u64,
    pub next_eligible_at_ms: i64,
    pub attempts: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DispatchJournalEntry {
    pub idempotency_key: String,
    pub batch_id: String,
    pub link_id: String,
    pub home_version: String,
    pub target_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_version: Option<String>,
    pub phase: DispatchPhase,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChildUpdateDispatchJournal {
    pub schema: String,
    pub version: u32,
    pub entries: Vec<DispatchJournalEntry>,
    #[serde(default)]
    pub suppressed_targets: BTreeMap<String, String>,
    #[serde(default)]
    pub backoffs: BTreeMap<String, BackoffRecord>,
}

impl Default for ChildUpdateDispatchJournal {
    fn default() -> Self {
        Self::empty()
    }
}

impl ChildUpdateDispatchJournal {
    pub fn empty() -> Self {
        Self {
            schema: DISPATCH_JOURNAL_SCHEMA.to_owned(),
            version: DISPATCH_JOURNAL_VERSION,
            entries: Vec::new(),
            suppressed_targets: BTreeMap::new(),
            backoffs: BTreeMap::new(),
        }
    }
}

#[derive(Debug)]
pub enum ChildUpdateError {
    InvalidJournal(String),
    UnknownDispatch(String),
    InvalidPhaseTransition {
        idempotency_key: String,
        from: DispatchPhaseKind,
        to: DispatchPhaseKind,
    },
    Fs(PrivateFsError),
}

impl fmt::Display for ChildUpdateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJournal(msg) => write!(f, "invalid child update dispatch journal: {msg}"),
            Self::UnknownDispatch(key) => write!(f, "unknown dispatch idempotency key: {key}"),
            Self::InvalidPhaseTransition {
                idempotency_key,
                from,
                to,
            } => write!(
                f,
                "invalid phase transition for {idempotency_key}: {from:?} -> {to:?}"
            ),
            Self::Fs(err) => write!(f, "child update dispatch journal I/O error: {err}"),
        }
    }
}

impl std::error::Error for ChildUpdateError {}

impl From<PrivateFsError> for ChildUpdateError {
    fn from(err: PrivateFsError) -> Self {
        Self::Fs(err)
    }
}

pub fn dispatch_idempotency_key(batch_id: &str, link_id: &str, target_version: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(batch_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(link_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(target_version.as_bytes());
    hex_encode_lower(&hasher.finalize())
}

pub fn is_valid_batch_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
}

pub fn prune_settled_entries(journal: &mut ChildUpdateDispatchJournal) {
    let settled_count = journal
        .entries
        .iter()
        .filter(|e| !e.phase.is_unsettled())
        .count();
    if settled_count <= MAX_RETAINED_SETTLED_ENTRIES {
        return;
    }
    let mut to_drop = settled_count - MAX_RETAINED_SETTLED_ENTRIES;
    journal.entries.retain(|entry| {
        if !entry.phase.is_unsettled() && to_drop > 0 {
            to_drop -= 1;
            false
        } else {
            true
        }
    });
}

pub fn validate_journal(journal: &ChildUpdateDispatchJournal) -> Result<(), ChildUpdateError> {
    if journal.schema != DISPATCH_JOURNAL_SCHEMA || journal.version != DISPATCH_JOURNAL_VERSION {
        return Err(ChildUpdateError::InvalidJournal(
            "unsupported schema or version".to_owned(),
        ));
    }
    let mut seen = HashSet::with_capacity(journal.entries.len());
    for entry in &journal.entries {
        let expected_key =
            dispatch_idempotency_key(&entry.batch_id, &entry.link_id, &entry.target_version);
        if !is_valid_batch_id(&entry.batch_id)
            || !is_valid_sha256_hex(&entry.idempotency_key)
            || entry.idempotency_key != expected_key
            || !is_valid_link_id(&entry.link_id)
            || StrictSemver::parse(&entry.home_version).is_none()
            || StrictSemver::parse(&entry.target_version).is_none()
            || entry
                .from_version
                .as_deref()
                .is_some_and(|v| StrictSemver::parse(v).is_none())
            || !seen.insert(entry.idempotency_key.as_str())
        {
            return Err(ChildUpdateError::InvalidJournal(
                "malformed or duplicate dispatch journal entry".to_owned(),
            ));
        }
    }
    for (link_id, target) in &journal.suppressed_targets {
        if !is_valid_link_id(link_id) || StrictSemver::parse(target).is_none() {
            return Err(ChildUpdateError::InvalidJournal(
                "malformed suppressedTargets entry".to_owned(),
            ));
        }
    }
    for (link_id, backoff) in &journal.backoffs {
        if !is_valid_link_id(link_id) || StrictSemver::parse(&backoff.target_version).is_none() {
            return Err(ChildUpdateError::InvalidJournal(
                "malformed backoffs entry".to_owned(),
            ));
        }
    }
    Ok(())
}

pub fn read_dispatch_journal(path: &Path) -> Result<ChildUpdateDispatchJournal, ChildUpdateError> {
    let Some((text, _)) = read_private_utf8_bounded(path, MAX_DISPATCH_JOURNAL_BYTES)? else {
        return Ok(ChildUpdateDispatchJournal::empty());
    };
    let journal: ChildUpdateDispatchJournal = serde_json::from_str(&text)
        .map_err(|err| ChildUpdateError::InvalidJournal(err.to_string()))?;
    validate_journal(&journal)?;
    Ok(journal)
}

pub fn write_dispatch_journal(
    path: &Path,
    journal: &ChildUpdateDispatchJournal,
) -> Result<(), ChildUpdateError> {
    validate_journal(journal)?;
    let mut json = serde_json::to_string_pretty(journal)
        .map_err(|err| ChildUpdateError::InvalidJournal(err.to_string()))?;
    json.push('\n');
    write_private_file_atomic(path, json.as_bytes())?;
    Ok(())
}
