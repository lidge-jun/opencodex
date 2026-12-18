//! Session isolation pool, keyed resume, keyless isolation, reclaim coordination,
//! and planned idle-reclaim tracking.
//!
//! Mirrors `keptSessions` in `src/adapters/agy-acp/adapter.ts`, `src/adapters/agy-acp/idle-resume.ts`,
//! and `RetiredSessions` in `src/adapters/agy-acp/recovery.ts`.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::idle::{IdleStdoutMonitor, ReclaimOutcome, wait_reclaim};
use crate::process::{ManagedChild, ReapOptions, TurnWorkspace};
use crate::stderr::StderrFailureAction;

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
        Self { role: "user".to_string(), text: text.into() }
    }

    pub fn assistant(text: impl Into<String>) -> Self {
        Self { role: "assistant".to_string(), text: text.into() }
    }

    pub fn system(text: impl Into<String>) -> Self {
        Self { role: "system".to_string(), text: text.into() }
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
    let desc = update.get("description").and_then(Value::as_str).unwrap_or("");
    let combined = format!("{title}\n{desc}").to_ascii_lowercase();
    combined.contains("have been stopped due to server restart")
        && (combined.contains("all your subagents and background tasks")
            || combined.contains("all your background tasks"))
}

pub struct LiveProcess {
    pub child: ManagedChild,
    pub stdout_monitor: Option<IdleStdoutMonitor>,
    pub next_id: i64,
    pub executable_identity: String,
    pub profile_key: String,
    pub delegation_opt_in: bool,
    pub last_used: Instant,
}

pub enum SessionLiveState {
    Live(LiveProcess),
    Reclaiming(watch::Receiver<Option<ReclaimOutcome>>),
    Cold,
}

pub struct KeptSession {
    pub session_id: String,
    pub workspace: TurnWorkspace,
    pub model: String,
    pub system_key: String,
    pub profile_key: String,
    pub delegation_opt_in: bool,
    pub kept_at: Instant,
    pub state: SessionLiveState,
}

pub struct ReclaimTicket {
    pub pool_key: String,
    pub profile_key: String,
    pub session_id: String,
    pub live: LiveProcess,
    pub tx: watch::Sender<Option<ReclaimOutcome>>,
}

pub struct TakenSession {
    pub session_id: String,
    pub workspace: TurnWorkspace,
    pub profile_key: String,
    pub delta_messages: Vec<ChatMessage>,
    pub live: Option<LiveProcess>,
    /// Stale/expired live child that MUST be confirmed reaped before reusing `workspace`.
    pub stale_live_to_reap: Option<LiveProcess>,
    pub was_idle_reclaimed: bool,
}

pub enum TakeOutcome {
    Found(TakenSession),
    /// A reclaim is currently in progress for this session; await before retrying checkout.
    WaitReclaim(watch::Receiver<Option<ReclaimOutcome>>),
    Miss,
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

/// In-memory keyed session pool enforcing strict owner and delegation-mode isolation.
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
        self.entries
            .values()
            .filter(|e| matches!(e.state, SessionLiveState::Live(_)))
            .count()
    }

    fn composite_key(owner: &SessionOwnerKey, delegation_opt_in: bool, continuation: &str) -> String {
        serde_json::to_string(&json!([owner.as_str(), delegation_opt_in, continuation]))
            .unwrap_or_else(|_| format!("{}:{delegation_opt_in}:{continuation}", owner.as_str()))
    }

    /// Take a matching kept session for a **keyed** caller matching `delegation_opt_in`.
    pub fn take_for_turn(
        &mut self,
        owner: &SessionOwnerKey,
        delegation_opt_in: bool,
        model: &str,
        system_prompt: Option<&str>,
        messages: &[ChatMessage],
        now: Instant,
    ) -> (TakeOutcome, Vec<KeptSession>) {
        let mut evicted = Vec::new();
        let Some(last_assistant_idx) = messages.iter().rposition(|m| m.role == "assistant") else {
            return (TakeOutcome::Miss, evicted);
        };
        if last_assistant_idx + 1 >= messages.len() {
            return (TakeOutcome::Miss, evicted);
        }
        let Some(end_key) = end_turn_session_key(model, &messages[..=last_assistant_idx]) else {
            return (TakeOutcome::Miss, evicted);
        };
        let key = Self::composite_key(owner, delegation_opt_in, &end_key);

        // If a reclaim is in progress, leave the entry in the pool and let caller wait.
        if let Some(existing) = self.entries.get(&key)
            && let SessionLiveState::Reclaiming(rx) = &existing.state
        {
            return (TakeOutcome::WaitReclaim(rx.clone()), evicted);
        }

        let Some(mut kept) = self.entries.remove(&key) else {
            return (TakeOutcome::Miss, evicted);
        };
        self.order.retain(|k| k != &key);

        let sys_key = system_key_of(system_prompt);
        let expired = now.saturating_duration_since(kept.kept_at) > self.limits.resume_ttl;
        if expired
            || kept.model != model
            || kept.system_key != sys_key
            || kept.delegation_opt_in != delegation_opt_in
            || self.retired.is_retired(&kept.session_id)
        {
            self.idle_reclaimed.remove(&kept.profile_key, &kept.session_id);
            evicted.push(kept);
            return (TakeOutcome::Miss, evicted);
        }

        let state = std::mem::replace(&mut kept.state, SessionLiveState::Cold);
        let (live, stale_live_to_reap) = match state {
            SessionLiveState::Live(mut lv) => {
                let live_expired =
                    now.saturating_duration_since(lv.last_used) > self.limits.live_idle_ttl;
                let stderr_fail = lv.child.stderr_failure();
                if stderr_fail == Some(StderrFailureAction::FailAndRetire) {
                    // Keep child attached to workspace so retirement reaps BEFORE deleting workspace.
                    self.retired.retire(&kept.session_id);
                    self.idle_reclaimed.remove(&kept.profile_key, &kept.session_id);
                    kept.state = SessionLiveState::Live(lv);
                    evicted.push(kept);
                    return (TakeOutcome::Miss, evicted);
                }
                if live_expired || stderr_fail.is_some() || lv.child.has_leader_exited() {
                    (None, Some(lv))
                } else {
                    (Some(lv), None)
                }
            }
            SessionLiveState::Cold => (None, None),
            SessionLiveState::Reclaiming(rx) => {
                // Defensive: already handled above, put back.
                kept.state = SessionLiveState::Reclaiming(rx.clone());
                self.entries.insert(key.clone(), kept);
                self.order.push_back(key);
                return (TakeOutcome::WaitReclaim(rx), evicted);
            }
        };

        let was_idle_reclaimed = live.is_none()
            && stale_live_to_reap.is_none()
            && self.idle_reclaimed.take(&kept.profile_key, &kept.session_id);

        (
            TakeOutcome::Found(TakenSession {
                session_id: kept.session_id,
                workspace: kept.workspace,
                profile_key: kept.profile_key,
                delta_messages: messages[last_assistant_idx + 1..].to_vec(),
                live,
                stale_live_to_reap,
                was_idle_reclaimed,
            }),
            evicted,
        )
    }

    /// Store a completed keyed session; honors zero limits and marks evicted live entries `Reclaiming`.
    pub fn keep(
        &mut self,
        owner: &SessionOwnerKey,
        continuation: &str,
        mut entry: KeptSession,
    ) -> (Vec<KeptSession>, Vec<ReclaimTicket>) {
        let mut retired_entries = Vec::new();
        let mut tickets = Vec::new();
        if self.limits.max_kept_sessions == 0 {
            retired_entries.push(entry);
            return (retired_entries, tickets);
        }

        let key = Self::composite_key(owner, entry.delegation_opt_in, continuation);
        if let Some(existing) = self.entries.remove(&key) {
            self.order.retain(|k| k != &key);
            retired_entries.push(existing);
        }
        while self.entries.len() >= self.limits.max_kept_sessions {
            let Some(oldest_key) = self.order.pop_front() else {
                break;
            };
            if let Some(oldest) = self.entries.remove(&oldest_key) {
                self.idle_reclaimed.remove(&oldest.profile_key, &oldest.session_id);
                retired_entries.push(oldest);
            }
        }

        if matches!(entry.state, SessionLiveState::Live(_)) {
            if self.limits.max_live == 0 {
                // Incoming child must be reaped before publishing a cold entry.
                let (tx, rx) = watch::channel(None);
                let prev = std::mem::replace(&mut entry.state, SessionLiveState::Reclaiming(rx));
                if let SessionLiveState::Live(lv) = prev {
                    tickets.push(ReclaimTicket {
                        pool_key: key.clone(),
                        profile_key: entry.profile_key.clone(),
                        session_id: entry.session_id.clone(),
                        live: lv,
                        tx,
                    });
                }
            } else {
                let live_keys: Vec<String> = self
                    .order
                    .iter()
                    .filter(|k| {
                        self.entries
                            .get(*k)
                            .is_some_and(|e| matches!(e.state, SessionLiveState::Live(_)))
                    })
                    .cloned()
                    .collect();
                let excess = (live_keys.len() + 1).saturating_sub(self.limits.max_live);
                for k in live_keys.into_iter().take(excess) {
                    if let Some(target) = self.entries.get_mut(&k)
                        && matches!(target.state, SessionLiveState::Live(_))
                    {
                        let (tx, rx) = watch::channel(None);
                        let prev = std::mem::replace(&mut target.state, SessionLiveState::Reclaiming(rx));
                        if let SessionLiveState::Live(lv) = prev {
                            tickets.push(ReclaimTicket {
                                pool_key: k,
                                profile_key: target.profile_key.clone(),
                                session_id: target.session_id.clone(),
                                live: lv,
                                tx,
                            });
                        }
                    }
                }
            }
        }

        self.order.push_back(key.clone());
        self.entries.insert(key, entry);
        (retired_entries, tickets)
    }

    /// Transition eligible live entries to `Reclaiming` and return tickets for async reaping.
    pub fn begin_idle_reclaim(&mut self, now: Instant, force_all: bool) -> Vec<ReclaimTicket> {
        let mut tickets = Vec::new();
        for (pool_key, entry) in self.entries.iter_mut() {
            let should_reclaim = match &entry.state {
                SessionLiveState::Live(lv) => {
                    force_all || now.saturating_duration_since(lv.last_used) >= self.limits.live_idle_ttl
                }
                _ => false,
            };
            if should_reclaim {
                let (tx, rx) = watch::channel(None);
                let prev = std::mem::replace(&mut entry.state, SessionLiveState::Reclaiming(rx));
                if let SessionLiveState::Live(lv) = prev {
                    tickets.push(ReclaimTicket {
                        pool_key: pool_key.clone(),
                        profile_key: entry.profile_key.clone(),
                        session_id: entry.session_id.clone(),
                        live: lv,
                        tx,
                    });
                }
            }
        }
        tickets
    }

    /// Finalize an in-progress reclaim after `reap_process_tree` & stderr drain settle.
    /// Returns a workspace to remove if the session was retired on confirmed reap.
    pub fn finish_reclaim(
        &mut self,
        pool_key: &str,
        profile_key: &str,
        session_id: &str,
        reap_ok: bool,
        was_alive_before_reap: bool,
        post_reap_stderr: Option<StderrFailureAction>,
        tx: watch::Sender<Option<ReclaimOutcome>>,
    ) -> Option<TurnWorkspace> {
        if post_reap_stderr == Some(StderrFailureAction::FailAndRetire) {
            self.retired.retire(session_id);
            self.idle_reclaimed.remove(profile_key, session_id);
            let removed = self.entries.remove(pool_key);
            self.order.retain(|k| k != pool_key);
            let _ = tx.send(Some(if reap_ok {
                ReclaimOutcome::Retired
            } else {
                ReclaimOutcome::ReapFailed
            }));
            return if reap_ok { removed.map(|e| e.workspace) } else { None };
        }
        if !reap_ok {
            self.idle_reclaimed.remove(profile_key, session_id);
            // Drop entry without deleting workspace (retained until cleanup can be confirmed).
            self.entries.remove(pool_key);
            self.order.retain(|k| k != pool_key);
            let _ = tx.send(Some(ReclaimOutcome::ReapFailed));
            return None;
        }
        if let Some(entry) = self.entries.get_mut(pool_key) {
            entry.state = SessionLiveState::Cold;
            if was_alive_before_reap && post_reap_stderr.is_none() {
                self.idle_reclaimed.record(profile_key, session_id);
            } else {
                self.idle_reclaimed.remove(profile_key, session_id);
            }
        }
        let _ = tx.send(Some(ReclaimOutcome::ColdReady));
        None
    }

    pub fn drain_all(&mut self) -> Vec<KeptSession> {
        self.order.clear();
        let mut drained = Vec::with_capacity(self.entries.len());
        while let Some((_, entry)) = self.entries.pop_first() {
            drained.push(entry);
        }
        drained
    }
}

/// Reap retired kept sessions (respecting in-progress reclaims) before removing workspaces.
pub async fn retire_kept_sessions(sessions: Vec<KeptSession>, reap_opts: ReapOptions) {
    for mut session in sessions {
        let can_remove_ws = match std::mem::replace(&mut session.state, SessionLiveState::Cold) {
            SessionLiveState::Live(mut live) => {
                drop(live.stdout_monitor.take());
                live.child.reap_process_tree(reap_opts).await.is_ok()
            }
            SessionLiveState::Reclaiming(mut rx) => {
                wait_reclaim(&mut rx).await != ReclaimOutcome::ReapFailed
            }
            SessionLiveState::Cold => true,
        };
        if can_remove_ws {
            let _ = session.workspace.remove();
        }
    }
}
