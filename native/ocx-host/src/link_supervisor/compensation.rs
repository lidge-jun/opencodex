use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::operations::{
    EffectMark, EffectPhase, EnrollReservation, LinkOperation, OperationEffect,
    OperationErrorRecord, OperationKind, OperationState, OperationsJournalError,
    assert_room_for_new_operation, find_operation, find_operation_mut, has_effect, is_link_id,
    read_operations_journal, update_operations_journal,
};
use super::supervisor::{LinkDirection, LinkRecord, LinkStore};
use super::{
    atomic_write_private_file, format_iso8601_utc, parse_iso8601_ms, with_link_mutation_lock,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompensationEntry {
    pub reason: String,
    pub since: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompensationStore {
    pub version: u32,
    pub entries: BTreeMap<String, CompensationEntry>,
}

impl Default for CompensationStore {
    fn default() -> Self {
        Self {
            version: 1,
            entries: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompensationStoreError(pub String);

impl fmt::Display for CompensationStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<io::Error> for CompensationStoreError {
    fn from(err: io::Error) -> Self {
        Self(format!("compensation.json lock/io error: {err}"))
    }
}

impl std::error::Error for CompensationStoreError {}

pub fn compensation_path(config_dir: &Path) -> PathBuf {
    config_dir.join("link").join("compensation.json")
}

pub fn parse_compensation(text: &str) -> Result<CompensationStore, CompensationStoreError> {
    let raw: Value = serde_json::from_str(text)
        .map_err(|_| CompensationStoreError("compensation.json is not valid JSON".to_owned()))?;
    let Some(body) = raw.as_object() else {
        return Err(CompensationStoreError(
            "compensation.json is not an object".to_owned(),
        ));
    };
    for key in body.keys() {
        if key != "version" && key != "entries" {
            return Err(CompensationStoreError(format!(
                "compensation.json has an unknown field {}",
                serde_json::to_string(key).unwrap_or_else(|_| format!("\"{key}\""))
            )));
        }
    }
    if body.get("version").and_then(Value::as_u64) != Some(1) {
        return Err(CompensationStoreError(
            "compensation.json has an invalid shape".to_owned(),
        ));
    }
    let Some(raw_entries) = body.get("entries").and_then(Value::as_object) else {
        return Err(CompensationStoreError(
            "compensation.json has an invalid shape".to_owned(),
        ));
    };
    let mut entries = BTreeMap::new();
    for (link_id, value) in raw_entries {
        let Some(obj) = value.as_object() else {
            return Err(CompensationStoreError(
                "compensation.json has an invalid entry".to_owned(),
            ));
        };
        if !is_link_id(link_id) {
            return Err(CompensationStoreError(
                "compensation.json has an invalid entry".to_owned(),
            ));
        }
        for key in obj.keys() {
            if key != "reason" && key != "since" {
                return Err(CompensationStoreError(format!(
                    "compensation.json.entries.{link_id} has an unknown field {}",
                    serde_json::to_string(key).unwrap_or_else(|_| format!("\"{key}\""))
                )));
            }
        }
        let reason = obj
            .get("reason")
            .and_then(Value::as_str)
            .filter(|&r| r == "compensation_failed")
            .ok_or_else(|| {
                CompensationStoreError("compensation.json has an invalid entry".to_owned())
            })?;
        let since = obj
            .get("since")
            .and_then(Value::as_str)
            .filter(|s| parse_iso8601_ms(s).is_some())
            .ok_or_else(|| {
                CompensationStoreError("compensation.json has an invalid entry".to_owned())
            })?;
        entries.insert(
            link_id.clone(),
            CompensationEntry {
                reason: reason.to_owned(),
                since: since.to_owned(),
            },
        );
    }
    Ok(CompensationStore {
        version: 1,
        entries,
    })
}

/// Damaged compensation state is display-only evidence and therefore fails closed to empty.
pub fn read_compensation(path: &Path) -> CompensationStore {
    let Ok(text) = fs::read_to_string(path) else {
        return CompensationStore::default();
    };
    parse_compensation(&text).unwrap_or_default()
}

pub fn write_compensation(
    path: &Path,
    store: &CompensationStore,
) -> Result<(), CompensationStoreError> {
    let json = serde_json::to_string(store).map_err(|err| {
        CompensationStoreError(format!("could not serialize compensation.json: {err}"))
    })?;
    let normalized = parse_compensation(&json)?;
    let pretty = serde_json::to_string_pretty(&normalized).map_err(|err| {
        CompensationStoreError(format!("could not format compensation.json: {err}"))
    })?;
    atomic_write_private_file(path, &format!("{pretty}\n"))
        .map_err(|err| CompensationStoreError(format!("could not write compensation.json: {err}")))
}

pub fn mark_compensation_failed(
    link_id: &str,
    since: &str,
    path: &Path,
) -> Result<(), CompensationStoreError> {
    with_link_mutation_lock(path, || {
        let mut current = read_compensation(path);
        current.entries.insert(
            link_id.to_owned(),
            CompensationEntry {
                reason: "compensation_failed".to_owned(),
                since: since.to_owned(),
            },
        );
        write_compensation(path, &current)
    })
}

pub fn clear_compensation_failed(link_id: &str, path: &Path) -> Result<(), CompensationStoreError> {
    with_link_mutation_lock(path, || {
        let mut current = read_compensation(path);
        if current.entries.remove(link_id).is_none() {
            return Ok(());
        }
        write_compensation(path, &current)
    })
}

pub trait CompensationHooks {
    fn revoke_key_idempotent(&mut self, api_key_id: &str) -> bool;
    fn stop_link(&mut self, link_id: &str) -> Result<(), String>;
    fn read_links(&self) -> Result<LinkStore, String>;
    fn write_links(&mut self, store: &LinkStore) -> Result<(), String>;
    fn still_valid(&self, _current: &LinkStore, _record: &LinkRecord) -> bool {
        true
    }
    fn retirement_outstanding(&self, _link_id: &str) -> bool {
        false
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompensationOutcome {
    Clean,
    KeyCleanupFailed,
    LinkCleanupUncertain,
    CompensationFailed { phase: &'static str },
}

/// Deterministic failure compensation for a newly enrolled link:
/// 1. Revoke the newly minted key FIRST (before clearing the record).
/// 2. If key revocation fails, stop the tunnel, keep/re-insert the record (if `still_valid`)
///    so no key is silently orphaned, and persist `compensation_failed`.
/// 3. Only after key revocation AND tunnel stop succeed, remove the record and clear the marker.
pub fn compensate_new_link<H: CompensationHooks>(
    hooks: &mut H,
    record: &LinkRecord,
    compensation_file: &Path,
    now_ms: i64,
) -> CompensationOutcome {
    let since = format_iso8601_utc(now_ms);
    if !hooks.revoke_key_idempotent(&record.api_key_id) {
        let _ = hooks.stop_link(&record.id);
        let ensure_kept = (|| -> Result<bool, String> {
            let mut current = hooks.read_links()?;
            if !current.links.iter().any(|l| l.id == record.id) {
                if !hooks.still_valid(&current, record) {
                    return Ok(false);
                }
                current.links.push(record.clone());
                hooks.write_links(&current)?;
            }
            Ok(true)
        })();
        return match ensure_kept {
            Ok(false) => CompensationOutcome::KeyCleanupFailed,
            Err(_) => {
                let _ = mark_compensation_failed(&record.id, &since, compensation_file);
                CompensationOutcome::LinkCleanupUncertain
            }
            Ok(true) => {
                let _ = mark_compensation_failed(&record.id, &since, compensation_file);
                CompensationOutcome::CompensationFailed { phase: "revoke" }
            }
        };
    }

    if hooks.stop_link(&record.id).is_err() {
        let _ = mark_compensation_failed(&record.id, &since, compensation_file);
        return CompensationOutcome::CompensationFailed { phase: "stop" };
    }

    let removed = (|| -> Result<(), String> {
        let current = hooks.read_links()?;
        let filtered: Vec<LinkRecord> = current
            .links
            .iter()
            .filter(|l| l.id != record.id)
            .cloned()
            .collect();
        if filtered.len() != current.links.len() {
            let next = LinkStore {
                version: current.version,
                listener_port: current.listener_port,
                links: filtered,
            };
            hooks.write_links(&next)?;
        }
        Ok(())
    })();

    if removed.is_err() {
        let _ = mark_compensation_failed(&record.id, &since, compensation_file);
        return CompensationOutcome::CompensationFailed { phase: "store" };
    }
    let _ = clear_compensation_failed(&record.id, compensation_file);
    CompensationOutcome::Clean
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayDecision {
    NewOperation,
    Mismatch,
    Replayed(Box<LinkOperation>),
}

pub fn open_enroll_operation(
    journal_path: &Path,
    operation_id: &str,
    alias: &str,
    digest: &str,
    reserved: EnrollReservation,
    now_ms: i64,
) -> Result<LinkOperation, OperationsJournalError> {
    let ts = format_iso8601_utc(now_ms);
    let op = LinkOperation {
        operation_id: operation_id.to_owned(),
        kind: OperationKind::Enroll,
        alias: alias.to_owned(),
        digest: digest.to_owned(),
        created_at: ts.clone(),
        updated_at: ts,
        state: OperationState::Open,
        reserved: Some(reserved),
        link_id: None,
        effects: Vec::new(),
        error: None,
        receipt: None,
        finished_at: None,
        resolved_at: None,
        child_residual: None,
    };
    update_operations_journal(
        journal_path,
        now_ms,
        |journal| {
            assert_room_for_new_operation(journal, now_ms)
                .map_err(|err| OperationsJournalError(err.to_string()))?;
            journal.operations.push(op.clone());
            Ok(op)
        },
        |_| false,
    )
}

pub fn open_revoke_operation(
    journal_path: &Path,
    operation_id: &str,
    alias: &str,
    link_id: &str,
    digest: &str,
    now_ms: i64,
) -> Result<LinkOperation, OperationsJournalError> {
    let ts = format_iso8601_utc(now_ms);
    let op = LinkOperation {
        operation_id: operation_id.to_owned(),
        kind: OperationKind::Revoke,
        alias: alias.to_owned(),
        digest: digest.to_owned(),
        created_at: ts.clone(),
        updated_at: ts,
        state: OperationState::Open,
        reserved: None,
        link_id: Some(link_id.to_owned()),
        effects: Vec::new(),
        error: None,
        receipt: None,
        finished_at: None,
        resolved_at: None,
        child_residual: None,
    };
    update_operations_journal(
        journal_path,
        now_ms,
        |journal| {
            assert_room_for_new_operation(journal, now_ms)
                .map_err(|err| OperationsJournalError(err.to_string()))?;
            journal.operations.push(op.clone());
            Ok(op)
        },
        |_| false,
    )
}

pub fn append_effect_mark(
    journal_path: &Path,
    operation_id: &str,
    effect: OperationEffect,
    phase: EffectPhase,
    now_ms: i64,
) -> Result<LinkOperation, OperationsJournalError> {
    let ts = format_iso8601_utc(now_ms);
    update_operations_journal(
        journal_path,
        now_ms,
        |journal| {
            let op = find_operation_mut(journal, operation_id).ok_or_else(|| {
                OperationsJournalError(format!("operation {operation_id} not found"))
            })?;
            op.effects.push(EffectMark {
                effect,
                phase,
                at: ts.clone(),
            });
            op.updated_at = ts;
            Ok(op.clone())
        },
        |_| false,
    )
}

pub fn settle_operation(
    journal_path: &Path,
    operation_id: &str,
    outcome: OperationState,
    error: Option<OperationErrorRecord>,
    child_residual: bool,
    now_ms: i64,
) -> Result<LinkOperation, OperationsJournalError> {
    let ts = format_iso8601_utc(now_ms);
    update_operations_journal(
        journal_path,
        now_ms,
        |journal| {
            let op = find_operation_mut(journal, operation_id).ok_or_else(|| {
                OperationsJournalError(format!("operation {operation_id} not found"))
            })?;
            op.state = outcome;
            if child_residual && op.kind == OperationKind::Enroll {
                op.child_residual = Some(true);
            }
            op.updated_at = ts.clone();
            if outcome != OperationState::Open {
                op.finished_at = Some(ts);
            }
            if outcome != OperationState::Committed {
                op.error = error;
            }
            Ok(op.clone())
        },
        |_| false,
    )
}

/// Idempotent resume & crash recovery for an enrollment operation by `operation_id` and `digest`.
pub fn replay_or_recover_enroll<H: CompensationHooks>(
    journal_path: &Path,
    compensation_file: &Path,
    hooks: &mut H,
    operation_id: &str,
    digest: &str,
    now_ms: i64,
) -> Result<ReplayDecision, OperationsJournalError> {
    let journal = read_operations_journal(journal_path)?;
    let Some(op) = find_operation(&journal, operation_id).cloned() else {
        return Ok(ReplayDecision::NewOperation);
    };
    if op.kind != OperationKind::Enroll || op.digest != digest {
        return Ok(ReplayDecision::Mismatch);
    }
    if op.state != OperationState::Open {
        return Ok(ReplayDecision::Replayed(Box::new(op)));
    }
    let reserved = op.reserved.as_ref().ok_or_else(|| {
        OperationsJournalError("open enroll operation missing reserved block".to_owned())
    })?;
    if has_effect(&op, OperationEffect::RelayVerified, EffectPhase::Done) {
        let settled = settle_operation(
            journal_path,
            operation_id,
            OperationState::Committed,
            None,
            false,
            now_ms,
        )?;
        return Ok(ReplayDecision::Replayed(Box::new(settled)));
    }
    let interrupted = OperationErrorRecord {
        code: "operation_interrupted".to_owned(),
        status: 409,
    };
    let child_touched = has_effect(&op, OperationEffect::ChildEnrolled, EffectPhase::Intent)
        || has_effect(&op, OperationEffect::Plant, EffectPhase::Intent);
    let store = hooks
        .read_links()
        .map_err(|err| OperationsJournalError(format!("could not read links: {err}")))?;
    let wanted = op.alias.to_lowercase();
    let alias_conflict = store.links.iter().any(|link| {
        link.direction == LinkDirection::HubInitiated
            && link.alias.to_lowercase() == wanted
            && link.id != reserved.link_id
    });
    if alias_conflict {
        if !store.links.iter().any(|l| l.id == reserved.link_id) {
            let _ = hooks.revoke_key_idempotent(&reserved.api_key_id);
        }
        let settled = settle_operation(
            journal_path,
            operation_id,
            OperationState::Unknown,
            Some(interrupted),
            child_touched,
            now_ms,
        )?;
        return Ok(ReplayDecision::Replayed(Box::new(settled)));
    }
    if let Some(record) = store.links.iter().find(|l| l.id == reserved.link_id) {
        if compensate_new_link(hooks, record, compensation_file, now_ms)
            != CompensationOutcome::Clean
        {
            let settled = settle_operation(
                journal_path,
                operation_id,
                OperationState::Unknown,
                Some(interrupted),
                child_touched,
                now_ms,
            )?;
            return Ok(ReplayDecision::Replayed(Box::new(settled)));
        }
    } else if !hooks.revoke_key_idempotent(&reserved.api_key_id) {
        let settled = settle_operation(
            journal_path,
            operation_id,
            OperationState::Unknown,
            Some(interrupted),
            child_touched,
            now_ms,
        )?;
        return Ok(ReplayDecision::Replayed(Box::new(settled)));
    }
    let final_state = if child_touched {
        OperationState::Residual
    } else {
        OperationState::FailedClean
    };
    let settled = settle_operation(
        journal_path,
        operation_id,
        final_state,
        Some(interrupted),
        false,
        now_ms,
    )?;
    Ok(ReplayDecision::Replayed(Box::new(settled)))
}

/// Idempotent resume & crash recovery for a revoke operation by `operation_id` and `digest`.
pub fn replay_or_recover_revoke<H: CompensationHooks>(
    journal_path: &Path,
    hooks: &H,
    operation_id: &str,
    digest: &str,
    now_ms: i64,
) -> Result<ReplayDecision, OperationsJournalError> {
    let journal = read_operations_journal(journal_path)?;
    let Some(op) = find_operation(&journal, operation_id).cloned() else {
        return Ok(ReplayDecision::NewOperation);
    };
    if op.kind != OperationKind::Revoke || op.digest != digest {
        return Ok(ReplayDecision::Mismatch);
    }
    if op.state != OperationState::Open {
        return Ok(ReplayDecision::Replayed(Box::new(op)));
    }
    let link_id = op
        .link_id
        .as_deref()
        .ok_or_else(|| OperationsJournalError("open revoke operation missing linkId".to_owned()))?;
    let store = hooks
        .read_links()
        .map_err(|err| OperationsJournalError(format!("could not read links: {err}")))?;
    let removed = !store.links.iter().any(|l| l.id == link_id);
    let removal_started = has_effect(&op, OperationEffect::RecordRemoved, EffectPhase::Intent);
    let outstanding = hooks.retirement_outstanding(link_id);
    if removed && removal_started && !outstanding {
        let settled = settle_operation(
            journal_path,
            operation_id,
            OperationState::Committed,
            None,
            false,
            now_ms,
        )?;
        return Ok(ReplayDecision::Replayed(Box::new(settled)));
    }
    let touched = removal_started
        || outstanding
        || has_effect(&op, OperationEffect::RemoteCleanup, EffectPhase::Intent)
        || has_effect(&op, OperationEffect::KeyRevoked, EffectPhase::Intent);
    let outcome = if removed || touched {
        OperationState::Unknown
    } else {
        OperationState::FailedClean
    };
    let settled = settle_operation(
        journal_path,
        operation_id,
        outcome,
        Some(OperationErrorRecord {
            code: "operation_interrupted".to_owned(),
            status: 409,
        }),
        false,
        now_ms,
    )?;
    Ok(ReplayDecision::Replayed(Box::new(settled)))
}

/// Ensures `path` is not a dangling/missing I/O error other than `NotFound` when inspecting on disk.
pub fn compensation_file_exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(meta.file_type().is_file()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}
