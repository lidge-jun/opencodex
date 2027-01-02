//! Task identity hashing and process-local bounded preflight ledger.

use std::collections::BTreeMap;
use std::sync::Mutex;

use sha2::{Digest, Sha256};

use super::budget::hex_encode;
use super::settings::{AdvisorConversationIds, AdvisorParsedRequest, AdvisorRole};

pub const ADVISOR_SUCCESS_TTL_MS: i64 = 24 * 60 * 60 * 1_000;
pub const ADVISOR_FAILURE_COOLDOWN_MS: i64 = 60 * 1_000;
pub const ADVISOR_INFLIGHT_TTL_MS: i64 = 10 * 60 * 1_000;
const MAX_LEDGER_ENTRIES: usize = 512;

pub fn advisor_conversation_identity(ids: &AdvisorConversationIds) -> Option<&str> {
    ids.codex_own_thread_id
        .as_deref()
        .or(ids.client_thread_id.as_deref())
        .or(ids.cursor_conversation_id.as_deref())
        .or(ids.cursor_client_thread_id.as_deref())
        .or(ids.reasoning_replay_thread_id.as_deref())
        .or(ids.advisor_session_identity.as_deref())
        .filter(|s| !s.is_empty())
}

fn sha256_domain_hex(domain: &str, value: &str, hex_chars: usize) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    hasher.update(b"\0");
    hasher.update(value.as_bytes());
    let full = hex_encode(&hasher.finalize());
    full[..hex_chars.min(full.len())].to_owned()
}

pub fn advisor_task_boundary(parsed: &AdvisorParsedRequest) -> String {
    let mut user_turns = 0usize;
    let mut last_user_text = String::new();
    for message in &parsed.messages {
        if message.role == AdvisorRole::User {
            user_turns += 1;
            last_user_text = message.text_content();
        }
    }
    format!(
        "t{user_turns}:{}",
        sha256_domain_hex("advisor-task-boundary", &last_user_text, 32)
    )
}

pub fn advisor_ledger_key(parsed: &AdvisorParsedRequest, worker_model_id: &str) -> Option<String> {
    let identity = advisor_conversation_identity(&parsed.identities)?;
    let boundary = advisor_task_boundary(parsed);
    let material = format!("{identity}\0{boundary}\0{worker_model_id}");
    Some(format!(
        "ak-{}",
        sha256_domain_hex("advisor-task-key", &material, 40)
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdvisorClaim {
    Claimed { token: String },
    Inflight,
    Complete,
    Cooldown,
    Saturated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LedgerState {
    Inflight,
    Success,
    Failed,
}

#[derive(Debug, Clone)]
struct LedgerEntry {
    state: LedgerState,
    at_ms: i64,
    token: Option<String>,
    seq: u64,
}

/// Bounded process-local preflight ledger ensuring at most one automatic consultation per task.
#[derive(Debug, Default)]
pub struct AdvisorPreflightLedger {
    inner: Mutex<LedgerInner>,
}

#[derive(Debug, Default)]
struct LedgerInner {
    entries: BTreeMap<String, LedgerEntry>,
    claim_seq: u64,
    insert_seq: u64,
}

impl AdvisorPreflightLedger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn claim(&self, key: &str, now_ms: i64) -> AdvisorClaim {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = live_entry(&mut inner.entries, key, now_ms) {
            return match entry.state {
                LedgerState::Success => AdvisorClaim::Complete,
                LedgerState::Failed => AdvisorClaim::Cooldown,
                LedgerState::Inflight => AdvisorClaim::Inflight,
            };
        }
        if !make_room(&mut inner.entries, now_ms) {
            return AdvisorClaim::Saturated;
        }
        inner.claim_seq += 1;
        inner.insert_seq += 1;
        let token = format!("claim-{}", inner.claim_seq);
        let seq = inner.insert_seq;
        inner.entries.insert(
            key.to_owned(),
            LedgerEntry {
                state: LedgerState::Inflight,
                at_ms: now_ms,
                token: Some(token.clone()),
                seq,
            },
        );
        AdvisorClaim::Claimed { token }
    }

    pub fn complete(&self, key: &str, token: &str, now_ms: i64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if owns(&mut inner.entries, key, token, now_ms) {
            inner.insert_seq += 1;
            let seq = inner.insert_seq;
            inner.entries.insert(
                key.to_owned(),
                LedgerEntry {
                    state: LedgerState::Success,
                    at_ms: now_ms,
                    token: None,
                    seq,
                },
            );
        }
    }

    pub fn fail(&self, key: &str, token: &str, now_ms: i64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if owns(&mut inner.entries, key, token, now_ms) {
            inner.insert_seq += 1;
            let seq = inner.insert_seq;
            inner.entries.insert(
                key.to_owned(),
                LedgerEntry {
                    state: LedgerState::Failed,
                    at_ms: now_ms,
                    token: None,
                    seq,
                },
            );
        }
    }

    pub fn release(&self, key: &str, token: &str, now_ms: i64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if owns(&mut inner.entries, key, token, now_ms) {
            inner.entries.remove(key);
        }
    }

    pub fn mark_advised(&self, key: &str, now_ms: i64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let present = live_entry(&mut inner.entries, key, now_ms).is_some();
        if !present && !make_room(&mut inner.entries, now_ms) {
            return;
        }
        inner.insert_seq += 1;
        let seq = inner.insert_seq;
        inner.entries.insert(
            key.to_owned(),
            LedgerEntry {
                state: LedgerState::Success,
                at_ms: now_ms,
                token: None,
                seq,
            },
        );
    }

    pub fn len(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn is_expired(entry: &LedgerEntry, now_ms: i64) -> bool {
    let ttl = match entry.state {
        LedgerState::Success => ADVISOR_SUCCESS_TTL_MS,
        LedgerState::Failed => ADVISOR_FAILURE_COOLDOWN_MS,
        LedgerState::Inflight => ADVISOR_INFLIGHT_TTL_MS,
    };
    now_ms.saturating_sub(entry.at_ms) > ttl
}

fn live_entry(
    entries: &mut BTreeMap<String, LedgerEntry>,
    key: &str,
    now_ms: i64,
) -> Option<LedgerEntry> {
    let expired = entries.get(key).is_some_and(|e| is_expired(e, now_ms));
    if expired {
        entries.remove(key);
        return None;
    }
    entries.get(key).cloned()
}

fn owns(entries: &mut BTreeMap<String, LedgerEntry>, key: &str, token: &str, now_ms: i64) -> bool {
    live_entry(entries, key, now_ms)
        .is_some_and(|e| e.state == LedgerState::Inflight && e.token.as_deref() == Some(token))
}

fn make_room(entries: &mut BTreeMap<String, LedgerEntry>, now_ms: i64) -> bool {
    if entries.len() < MAX_LEDGER_ENTRIES {
        return true;
    }
    entries.retain(|_, entry| !is_expired(entry, now_ms));
    if entries.len() < MAX_LEDGER_ENTRIES {
        return true;
    }
    for target_state in [LedgerState::Success, LedgerState::Failed] {
        let oldest = entries
            .iter()
            .filter(|(_, e)| e.state == target_state)
            .min_by_key(|(_, e)| e.seq)
            .map(|(k, _)| k.clone());
        if let Some(victim) = oldest {
            entries.remove(&victim);
            return true;
        }
    }
    false
}

const MAX_BACKOFF_ENTRIES: usize = 512;

/// Shared, bounded failure-backoff table keyed by task + effective advisor settings generation.
/// Matches `src/advisor/failure-backoff.ts`: survives across requests for the same task,
/// and automatically clears when the operator changes advisor settings.
#[derive(Debug, Default)]
pub struct AdvisorFailureBackoffStore {
    inner: Mutex<BackoffInner>,
}

#[derive(Debug, Default)]
struct BackoffInner {
    deadlines: BTreeMap<String, (i64, u64)>,
    seq: u64,
}

impl AdvisorFailureBackoffStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn scope_key(
        task_key: Option<&str>,
        advisor_model: &str,
        effort: &str,
        context_mode: &str,
        policy: &str,
    ) -> String {
        let raw = format!(
            "{}\0{advisor_model}\0{effort}\0{context_mode}\0{policy}",
            task_key.unwrap_or("")
        );
        sha256_domain_hex("advisor-failure-backoff", &raw, 64)
    }

    pub fn is_paused(&self, scope_key: &str, now_ms: i64) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match inner.deadlines.get(scope_key).copied() {
            Some((until, _)) if until > now_ms => true,
            Some(_) => {
                inner.deadlines.remove(scope_key);
                false
            }
            None => false,
        }
    }

    pub fn pause(&self, scope_key: &str, now_ms: i64, duration_ms: i64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let target = now_ms.saturating_add(duration_ms);
        let until = inner
            .deadlines
            .get(scope_key)
            .map_or(target, |(prev, _)| (*prev).max(target));
        inner.deadlines.remove(scope_key);
        if inner.deadlines.len() >= MAX_BACKOFF_ENTRIES {
            inner.deadlines.retain(|_, (d, _)| *d > now_ms);
            if inner.deadlines.len() >= MAX_BACKOFF_ENTRIES
                && let Some(oldest) = inner
                    .deadlines
                    .iter()
                    .min_by_key(|(_, (_, s))| *s)
                    .map(|(k, _)| k.clone())
            {
                inner.deadlines.remove(&oldest);
            }
        }
        inner.seq += 1;
        let seq = inner.seq;
        inner.deadlines.insert(scope_key.to_owned(), (until, seq));
    }

    pub fn clear(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.deadlines.clear();
    }
}
