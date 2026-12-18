//! Session isolation pool, keyed resume, keyless isolation, and planned idle-reclaim tracking.
//!
//! Mirrors `keptSessions` in `src/adapters/agy-acp/adapter.ts`, `src/adapters/agy-acp/idle-resume.ts`,
//! and `RetiredSessions` in `src/adapters/agy-acp/recovery.ts`.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::process::{ManagedChild, ReapOptions, TurnWorkspace};

const MAX_IDLE_RECLAIMED_SESSIONS: usize = 512;
const MAX_RETIRED_SESSIONS: usize = 256;

/// Neutral one-shot clarification prepended on the first resumed turn after planned idle reclaim.
pub const AGY_IDLE_RESUME_CLARIFICATION: &str = "[Runtime note: OpenCodex cleanly stopped and resumed this idle Antigravity process to save memory. The proxy did not restart or crash; any generic \"server restart\" notice at the start of this turn is a false alarm from that planned recycle and applies only to this resume.]";

/// Scoped owner key (for example, an API key identity). Keyless callers pass `None` and
/// never look up or retain pooled sessions.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SessionOwnerKey(String);

impl SessionOwnerKey {
    pub fn new(raw: impl Into<String>) -> Option<Self> {
        let trimmed = raw.into().trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(Self(trimmed))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: String,
    pub text: String,
}

impl ChatMessage {
    pub fn user(text: impl Into<String>) -> Self {
        Self {
            role: "user".to_string(),
            text: text.into(),
        }
    }

    pub fn assistant(text: impl Into<String>) -> Self {
        Self {
            role: "assistant".to_string(),
            text: text.into(),
        }
    }

    pub fn system(text: impl Into<String>) -> Self {
        Self {
            role: "system".to_string(),
            text: text.into(),
        }
    }
}

pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub fn system_key_of(system_prompt: Option<&str>) -> String {
    sha256_hex(system_prompt.unwrap_or("").trim())
}

/// Canonical end-turn continuation digest matching `endTurnSessionKey` in `adapter.ts`.
pub fn end_turn_session_key(model: &str, history: &[ChatMessage]) -> Option<String> {
    let last = history.last()?;
    if last.role != "assistant" || last.text.trim().is_empty() {
        return None;
    }
    let pairs: Vec<[&str; 2]> = history
        .iter()
        .map(|m| [m.role.as_str(), m.text.trim()])
        .collect();
    let payload = serde_json::to_string(&json!([model, pairs])).ok()?;
    Some(format!("end_turn:{}", sha256_hex(&payload)))
}

/// Bounded FIFO registry of `(profile_key, session_id)` pairs cleanly stopped while idle.
#[derive(Debug, Default)]
pub struct IdleReclaimedSessions {
    order: VecDeque<String>,
    keys: HashSet<String>,
}

impl IdleReclaimedSessions {
    fn make_key(profile_key: &str, session_id: &str) -> Option<String> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return None;
        }
        serde_json::to_string(&json!([profile_key, sid])).ok()
    }

    pub fn record(&mut self, profile_key: &str, session_id: &str) {
        let Some(key) = Self::make_key(profile_key, session_id) else {
            return;
        };
        if self.keys.contains(&key) {
            return;
        }
        while self.order.len() >= MAX_IDLE_RECLAIMED_SESSIONS {
            if let Some(oldest) = self.order.pop_front() {
                self.keys.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.keys.insert(key);
    }

    pub fn take(&mut self, profile_key: &str, session_id: &str) -> bool {
        let Some(key) = Self::make_key(profile_key, session_id) else {
            return false;
        };
        if !self.keys.remove(&key) {
            return false;
        }
        if let Some(pos) = self.order.iter().position(|item| item == &key) {
            self.order.remove(pos);
        }
        true
    }

    pub fn remove(&mut self, profile_key: &str, session_id: &str) {
        let _ = self.take(profile_key, session_id);
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}

/// Bounded FIFO registry of poisoned session IDs that must never be resumed.
#[derive(Debug, Default)]
pub struct RetiredSessions {
    order: VecDeque<String>,
    ids: HashSet<String>,
}

impl RetiredSessions {
    pub fn retire(&mut self, session_id: &str) {
        let id = session_id.trim();
        if id.is_empty() || self.ids.contains(id) {
            return;
        }
        while self.order.len() >= MAX_RETIRED_SESSIONS {
            if let Some(oldest) = self.order.pop_front() {
                self.ids.remove(&oldest);
            }
        }
        self.order.push_back(id.to_string());
        self.ids.insert(id.to_string());
    }

    pub fn is_retired(&self, session_id: &str) -> bool {
        let id = session_id.trim();
        !id.is_empty() && self.ids.contains(id)
    }
}

/// True when an ACP `session/update` notice carries `agy`'s false `"server restart"` notice.
pub fn is_false_server_restart_notice(update: &serde_json::Map<String, Value>) -> bool {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("notice") {
        return false;
    }
    let title = update.get("title").and_then(Value::as_str).unwrap_or("");
    let desc = update
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let combined = format!("{title}\n{desc}").to_ascii_lowercase();
    combined.contains("have been stopped due to server restart")
        && (combined.contains("all your subagents and background tasks")
            || combined.contains("all your background tasks"))
}

pub struct LiveProcess {
    pub child: ManagedChild,
    pub next_id: i64,
    pub config_options: Value,
    pub executable_identity: String,
    pub profile_key: String,
    pub last_used: Instant,
    pub leftover_tail: Vec<u8>,
}

pub struct KeptSession {
    pub session_id: String,
    pub workspace: TurnWorkspace,
    pub model: String,
    pub system_key: String,
    pub profile_key: String,
    pub kept_at: Instant,
    pub live: Option<LiveProcess>,
}

pub struct TakenSession {
    pub session_id: String,
    pub workspace: TurnWorkspace,
    pub profile_key: String,
    pub delta_messages: Vec<ChatMessage>,
    pub live: Option<LiveProcess>,
    pub was_idle_reclaimed: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct PoolLimits {
    pub max_kept_sessions: usize,
    pub max_live: usize,
    pub resume_ttl: Duration,
    pub live_idle_ttl: Duration,
}

impl Default for PoolLimits {
    fn default() -> Self {
        Self {
            max_kept_sessions: 64,
            max_live: 8,
            resume_ttl: Duration::from_secs(30 * 60),
            live_idle_ttl: Duration::from_secs(15 * 60),
        }
    }
}

/// In-memory keyed session pool enforcing strict owner isolation.
pub struct SessionPool {
    limits: PoolLimits,
    entries: BTreeMap<String, KeptSession>,
    order: VecDeque<String>,
    pub retired: RetiredSessions,
    pub idle_reclaimed: IdleReclaimedSessions,
}

impl SessionPool {
    pub fn new(limits: PoolLimits) -> Self {
        Self {
            limits,
            entries: BTreeMap::new(),
            order: VecDeque::new(),
            retired: RetiredSessions::default(),
            idle_reclaimed: IdleReclaimedSessions::default(),
        }
    }

    pub fn kept_count(&self) -> usize {
        self.entries.len()
    }

    pub fn live_count(&self) -> usize {
        self.entries.values().filter(|e| e.live.is_some()).count()
    }

    fn composite_key(owner: &SessionOwnerKey, continuation: &str) -> String {
        serde_json::to_string(&json!([owner.as_str(), continuation]))
            .unwrap_or_else(|_| format!("{}:{continuation}", owner.as_str()))
    }

    /// Take a matching kept session for a **keyed** caller. Keyless callers never call this.
    pub fn take_for_turn(
        &mut self,
        owner: &SessionOwnerKey,
        model: &str,
        system_prompt: Option<&str>,
        messages: &[ChatMessage],
        now: Instant,
    ) -> (Option<TakenSession>, Vec<KeptSession>, Vec<LiveProcess>) {
        let mut evicted = Vec::new();
        let mut stale_live = Vec::new();
        let Some(last_assistant_idx) = messages.iter().rposition(|m| m.role == "assistant") else {
            return (None, evicted, stale_live);
        };
        if last_assistant_idx + 1 >= messages.len() {
            return (None, evicted, stale_live);
        }
        let Some(end_key) = end_turn_session_key(model, &messages[..=last_assistant_idx]) else {
            return (None, evicted, stale_live);
        };
        let key = Self::composite_key(owner, &end_key);
        let Some(kept) = self.entries.remove(&key) else {
            return (None, evicted, stale_live);
        };
        self.order.retain(|k| k != &key);

        let sys_key = system_key_of(system_prompt);
        let expired = now.saturating_duration_since(kept.kept_at) > self.limits.resume_ttl;
        if expired
            || kept.model != model
            || kept.system_key != sys_key
            || self.retired.is_retired(&kept.session_id)
        {
            self.idle_reclaimed
                .remove(&kept.profile_key, &kept.session_id);
            evicted.push(kept);
            return (None, evicted, stale_live);
        }

        let mut retire_session = false;
        let live = match kept.live {
            Some(mut lv) => {
                let live_expired =
                    now.saturating_duration_since(lv.last_used) > self.limits.live_idle_ttl;
                let stderr_fail = lv.child.drain_stderr_failure();
                if stderr_fail == Some(crate::stderr::StderrFailureAction::FailAndRetire) {
                    retire_session = true;
                }
                if live_expired || stderr_fail.is_some() || lv.child.has_leader_exited() {
                    stale_live.push(lv);
                    None
                } else {
                    Some(lv)
                }
            }
            None => None,
        };
        if retire_session {
            self.retired.retire(&kept.session_id);
            self.idle_reclaimed
                .remove(&kept.profile_key, &kept.session_id);
            evicted.push(KeptSession { live: None, ..kept });
            return (None, evicted, stale_live);
        }
        let was_idle_reclaimed = live.is_none()
            && self
                .idle_reclaimed
                .take(&kept.profile_key, &kept.session_id);

        (
            Some(TakenSession {
                session_id: kept.session_id,
                workspace: kept.workspace,
                profile_key: kept.profile_key,
                delta_messages: messages[last_assistant_idx + 1..].to_vec(),
                live,
                was_idle_reclaimed,
            }),
            evicted,
            stale_live,
        )
    }

    /// Store a completed keyed session; returns any evicted sessions or live processes to reap.
    pub fn keep(
        &mut self,
        owner: &SessionOwnerKey,
        continuation: &str,
        entry: KeptSession,
    ) -> (Vec<KeptSession>, Vec<(String, String, LiveProcess)>) {
        let mut retired_entries = Vec::new();
        let mut reclaimed_live = Vec::new();
        let key = Self::composite_key(owner, continuation);

        if let Some(existing) = self.entries.remove(&key) {
            self.order.retain(|k| k != &key);
            retired_entries.push(existing);
        }
        while self.entries.len() >= self.limits.max_kept_sessions {
            let Some(oldest_key) = self.order.pop_front() else {
                break;
            };
            if let Some(oldest) = self.entries.remove(&oldest_key) {
                self.idle_reclaimed
                    .remove(&oldest.profile_key, &oldest.session_id);
                retired_entries.push(oldest);
            }
        }
        if entry.live.is_some() {
            let live_keys: Vec<String> = self
                .order
                .iter()
                .filter(|k| self.entries.get(*k).is_some_and(|e| e.live.is_some()))
                .cloned()
                .collect();
            let excess = (live_keys.len() + 1).saturating_sub(self.limits.max_live);
            for k in live_keys.into_iter().take(excess) {
                if let Some(target) = self.entries.get_mut(&k)
                    && let Some(lv) = target.live.take()
                {
                    reclaimed_live.push((target.profile_key.clone(), target.session_id.clone(), lv));
                }
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, entry);
        (retired_entries, reclaimed_live)
    }

    /// Planned idle reclaim: extract all live processes older than `live_idle_ttl` (or all if `force_all`).
    pub fn drain_idle_live(
        &mut self,
        now: Instant,
        force_all: bool,
    ) -> Vec<(String, String, LiveProcess)> {
        let mut reclaimed = Vec::new();
        for entry in self.entries.values_mut() {
            let should_reclaim = entry.live.as_ref().is_some_and(|lv| {
                force_all || now.saturating_duration_since(lv.last_used) >= self.limits.live_idle_ttl
            });
            if should_reclaim && let Some(lv) = entry.live.take() {
                reclaimed.push((entry.profile_key.clone(), entry.session_id.clone(), lv));
            }
        }
        reclaimed
    }

    pub fn drain_all(&mut self) -> Vec<KeptSession> {
        self.order.clear();
        let drained: Vec<KeptSession> = self.entries.values_mut().map(|_| ()).collect::<Vec<_>>()
            .into_iter()
            .filter_map(|_| self.entries.pop_first().map(|(_, v)| v))
            .collect();
        drained
    }
}

/// Reap a list of retired kept sessions and clean up their workspaces.
pub async fn retire_kept_sessions(sessions: Vec<KeptSession>, reap_opts: ReapOptions) {
    for mut session in sessions {
        let reap_ok = if let Some(mut live) = session.live.take() {
            live.child.reap_process_tree(reap_opts).await.is_ok()
        } else {
            true
        };
        if reap_ok {
            let _ = session.workspace.remove();
        }
    }
}
