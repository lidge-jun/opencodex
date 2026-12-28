//! Session isolation pool, keyed resume, keyless isolation, and generation-guarded
//! reclaim coordination.
//!
//! Mirrors `keptSessions` in `src/adapters/agy-acp/adapter.ts`.

use std::collections::{BTreeMap, VecDeque};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::sync::watch;

use crate::idle::{IdleStdoutMonitor, ReclaimOutcome, wait_reclaim};
use crate::process::{ManagedChild, ReapOptions, TurnWorkspace};
pub use crate::registry::{
    AGY_IDLE_RESUME_CLARIFICATION, ChatMessage, IdleReclaimedSessions, RetiredSessions,
    SessionOwnerKey, end_turn_session_key, is_false_server_restart_notice, sha256_hex,
    system_key_of,
};
use crate::stderr::StderrFailureAction;
use crate::types::CleanupStatus;

pub struct LiveProcess {
    pub child: ManagedChild,
    pub stdout_monitor: Option<IdleStdoutMonitor>,
    pub next_id: i64,
    pub executable_identity: String,
    pub profile_key: String,
    pub restrict_to_local_interactive: bool,
    pub last_used: Instant,
}

pub enum SessionLiveState {
    Live(Box<LiveProcess>),
    Reclaiming {
        generation: u64,
        rx: watch::Receiver<Option<ReclaimOutcome>>,
    },
    Cold,
}

pub struct KeptSession {
    pub session_id: String,
    pub workspace: TurnWorkspace,
    pub model: String,
    pub system_key: String,
    pub profile_key: String,
    pub restrict_to_local_interactive: bool,
    pub kept_at: Instant,
    pub state: SessionLiveState,
}

pub struct ReclaimTicket {
    pub generation: u64,
    pub pool_key: String,
    pub profile_key: String,
    pub session_id: String,
    pub live: LiveProcess,
    pub tx: watch::Sender<Option<ReclaimOutcome>>,
    /// True when this ticket belongs to the incoming turn's own session (`max_live == 0`).
    pub is_incoming: bool,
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
    Found(Box<TakenSession>),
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

/// In-memory keyed session pool enforcing strict owner and admission-mode isolation.
pub struct SessionPool {
    limits: PoolLimits,
    next_generation: u64,
    entries: BTreeMap<String, KeptSession>,
    order: VecDeque<String>,
    pub retired: RetiredSessions,
    pub idle_reclaimed: IdleReclaimedSessions,
}

impl SessionPool {
    pub fn new(limits: PoolLimits) -> Self {
        Self {
            limits,
            next_generation: 0,
            entries: BTreeMap::new(),
            order: VecDeque::new(),
            retired: RetiredSessions::default(),
            idle_reclaimed: IdleReclaimedSessions::default(),
        }
    }

    fn alloc_generation(&mut self) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        self.next_generation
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

    pub fn is_entry_reclaiming(&self, pool_key: &str) -> bool {
        self.entries
            .get(pool_key)
            .is_some_and(|e| matches!(e.state, SessionLiveState::Reclaiming { .. }))
    }

    fn composite_key(
        owner: &SessionOwnerKey,
        restrict_to_local_interactive: bool,
        continuation: &str,
    ) -> String {
        serde_json::to_string(&json!([
            owner.as_str(),
            restrict_to_local_interactive,
            continuation
        ]))
        .unwrap_or_else(|_| {
            format!(
                "{}:{restrict_to_local_interactive}:{continuation}",
                owner.as_str()
            )
        })
    }

    /// Take a matching kept session for a **keyed** caller matching `restrict_to_local_interactive`.
    pub fn take_for_turn(
        &mut self,
        owner: &SessionOwnerKey,
        restrict_to_local_interactive: bool,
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
        let key = Self::composite_key(owner, restrict_to_local_interactive, &end_key);

        // If a reclaim is in progress, leave the entry in the pool and let caller wait.
        if let Some(existing) = self.entries.get(&key)
            && let SessionLiveState::Reclaiming { rx, .. } = &existing.state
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
            || kept.restrict_to_local_interactive != restrict_to_local_interactive
            || self.retired.is_retired(&kept.session_id)
        {
            self.idle_reclaimed
                .remove(&kept.profile_key, &kept.session_id);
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
                    self.idle_reclaimed
                        .remove(&kept.profile_key, &kept.session_id);
                    kept.state = SessionLiveState::Live(lv);
                    evicted.push(kept);
                    return (TakeOutcome::Miss, evicted);
                }
                if live_expired || stderr_fail.is_some() || lv.child.has_leader_exited() {
                    (None, Some(*lv))
                } else {
                    (Some(*lv), None)
                }
            }
            SessionLiveState::Cold => (None, None),
            SessionLiveState::Reclaiming { generation, rx } => {
                kept.state = SessionLiveState::Reclaiming {
                    generation,
                    rx: rx.clone(),
                };
                self.entries.insert(key.clone(), kept);
                self.order.push_back(key);
                return (TakeOutcome::WaitReclaim(rx), evicted);
            }
        };

        let was_idle_reclaimed = live.is_none()
            && stale_live_to_reap.is_none()
            && self
                .idle_reclaimed
                .take(&kept.profile_key, &kept.session_id);

        (
            TakeOutcome::Found(Box::new(TakenSession {
                session_id: kept.session_id,
                workspace: kept.workspace,
                profile_key: kept.profile_key,
                delta_messages: messages[last_assistant_idx + 1..].to_vec(),
                live,
                stale_live_to_reap,
                was_idle_reclaimed,
            })),
            evicted,
        )
    }

    /// Store a completed keyed session; honors zero limits and tags every reclaim ticket with a generation.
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

        let key = Self::composite_key(owner, entry.restrict_to_local_interactive, continuation);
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

        if matches!(entry.state, SessionLiveState::Live(_)) {
            if self.limits.max_live == 0 {
                // Incoming child must be reaped before publishing a cold entry.
                let generation = self.alloc_generation();
                let (tx, rx) = watch::channel(None);
                let prev = std::mem::replace(
                    &mut entry.state,
                    SessionLiveState::Reclaiming { generation, rx },
                );
                if let SessionLiveState::Live(lv) = prev {
                    tickets.push(ReclaimTicket {
                        generation,
                        pool_key: key.clone(),
                        profile_key: entry.profile_key.clone(),
                        session_id: entry.session_id.clone(),
                        live: *lv,
                        tx,
                        is_incoming: true,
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
                    let generation = self.alloc_generation();
                    if let Some(target) = self.entries.get_mut(&k)
                        && matches!(target.state, SessionLiveState::Live(_))
                    {
                        let (tx, rx) = watch::channel(None);
                        let prev = std::mem::replace(
                            &mut target.state,
                            SessionLiveState::Reclaiming { generation, rx },
                        );
                        if let SessionLiveState::Live(lv) = prev {
                            tickets.push(ReclaimTicket {
                                generation,
                                pool_key: k,
                                profile_key: target.profile_key.clone(),
                                session_id: target.session_id.clone(),
                                live: *lv,
                                tx,
                                is_incoming: false,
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

    /// Transition eligible live entries to `Reclaiming` and return generation-tagged tickets.
    pub fn begin_idle_reclaim(&mut self, now: Instant, force_all: bool) -> Vec<ReclaimTicket> {
        let mut eligible = Vec::new();
        for (pool_key, entry) in &self.entries {
            let should_reclaim = match &entry.state {
                SessionLiveState::Live(lv) => {
                    force_all
                        || now.saturating_duration_since(lv.last_used) >= self.limits.live_idle_ttl
                }
                _ => false,
            };
            if should_reclaim {
                eligible.push(pool_key.clone());
            }
        }
        let mut tickets = Vec::with_capacity(eligible.len());
        for pool_key in eligible {
            let generation = self.alloc_generation();
            if let Some(entry) = self.entries.get_mut(&pool_key)
                && matches!(entry.state, SessionLiveState::Live(_))
            {
                let (tx, rx) = watch::channel(None);
                let prev = std::mem::replace(
                    &mut entry.state,
                    SessionLiveState::Reclaiming { generation, rx },
                );
                if let SessionLiveState::Live(lv) = prev {
                    tickets.push(ReclaimTicket {
                        generation,
                        pool_key,
                        profile_key: entry.profile_key.clone(),
                        session_id: entry.session_id.clone(),
                        live: *lv,
                        tx,
                        is_incoming: false,
                    });
                }
            }
        }
        tickets
    }

    /// Finalize an in-progress reclaim ONLY for the entry matching `generation`.
    /// Never mutates or removes a replacement entry inserted under the same `pool_key`.
    #[allow(clippy::too_many_arguments)]
    pub fn finish_reclaim(
        &mut self,
        pool_key: &str,
        generation: u64,
        profile_key: &str,
        session_id: &str,
        reap_ok: bool,
        was_alive_before_reap: bool,
        post_reap_stderr: Option<StderrFailureAction>,
        tx: watch::Sender<Option<ReclaimOutcome>>,
    ) -> (ReclaimOutcome, Option<TurnWorkspace>) {
        let matches_entry = self.entries.get(pool_key).is_some_and(|e| {
            matches!(e.state, SessionLiveState::Reclaiming { generation: g, .. } if g == generation)
        });

        if post_reap_stderr == Some(StderrFailureAction::FailAndRetire) {
            self.retired.retire(session_id);
            self.idle_reclaimed.remove(profile_key, session_id);
            let removed = if matches_entry {
                self.order.retain(|k| k != pool_key);
                self.entries.remove(pool_key)
            } else {
                None
            };
            let outcome = if reap_ok {
                ReclaimOutcome::Retired
            } else {
                ReclaimOutcome::ReapFailed
            };
            let _ = tx.send(Some(outcome));
            return (
                outcome,
                if reap_ok {
                    removed.map(|e| e.workspace)
                } else {
                    None
                },
            );
        }
        if !reap_ok {
            self.idle_reclaimed.remove(profile_key, session_id);
            if matches_entry {
                self.entries.remove(pool_key);
                self.order.retain(|k| k != pool_key);
            }
            let _ = tx.send(Some(ReclaimOutcome::ReapFailed));
            return (ReclaimOutcome::ReapFailed, None);
        }
        if matches_entry && let Some(entry) = self.entries.get_mut(pool_key) {
            entry.state = SessionLiveState::Cold;
            if was_alive_before_reap && post_reap_stderr.is_none() {
                self.idle_reclaimed.record(profile_key, session_id);
            } else {
                self.idle_reclaimed.remove(profile_key, session_id);
            }
        }
        let _ = tx.send(Some(ReclaimOutcome::ColdReady));
        (ReclaimOutcome::ColdReady, None)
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
/// Returns the exact per-session `CleanupStatus` in input order.
pub async fn retire_kept_sessions(
    sessions: Vec<KeptSession>,
    reap_opts: ReapOptions,
) -> Vec<CleanupStatus> {
    let mut statuses = Vec::with_capacity(sessions.len());
    for mut session in sessions {
        let can_remove_ws = match std::mem::replace(&mut session.state, SessionLiveState::Cold) {
            SessionLiveState::Live(mut live) => {
                drop(live.stdout_monitor.take());
                live.child.reap_process_tree(reap_opts).await.is_ok()
            }
            SessionLiveState::Reclaiming { mut rx, .. } => {
                wait_reclaim(&mut rx).await != ReclaimOutcome::ReapFailed
            }
            SessionLiveState::Cold => true,
        };
        let status = if !can_remove_ws {
            CleanupStatus::UnconfirmedReap
        } else if session.workspace.remove().is_err() {
            CleanupStatus::WorkspaceRemovalFailed
        } else {
            CleanupStatus::Clean
        };
        statuses.push(status);
    }
    statuses
}
