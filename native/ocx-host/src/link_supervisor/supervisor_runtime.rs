use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::route_select::{
    RouteBookEntry, aggregate_route_class, next_eligible_at, route_outcome_of_stderr,
};
use super::ssh_argv::SshLogLevel;
use super::ssh_runner::{LinkDirection, LinkRecord, LinkStore};
use super::supervisor::TunnelSupervisor;
use super::tunnel_state::{StderrClass, TunnelHistory, TunnelState};

pub const SUPERVISOR_TIMER_MS: u64 = 1_000;
pub const SPAWN_GRACE_MS: u64 = 5_000;
pub const RETRY_GRACE_MS: u64 = 15_000;
pub const FORWARD_RELEASE_DELAYS_MS: [u64; 2] = [1_000, 2_000];
pub const FORWARD_RELEASE_WINDOW_MS: u64 = 8_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkTunnelStatus {
    HubInitiated {
        link_id: String,
        state: TunnelState,
        pid: Option<u32>,
        active_route: Option<String>,
        history: Option<TunnelHistory>,
        forward_retry_at: Option<u64>,
        suspended: bool,
    },
    ClientInitiated {
        link_id: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReconnectResult {
    Restarted,
    NotFoundOrNotHub,
    Suspended,
}

pub struct SupervisorConfig {
    pub known_hosts_path: PathBuf,
    pub operations_journal_path: Option<PathBuf>,
    pub log_level: SshLogLevel,
}

pub(crate) struct RunningChild {
    pub child: Box<dyn super::ssh_runner::SshChild>,
    pub route: String,
    pub spawned_at: u64,
    pub generation: u64,
}

pub(crate) struct ForwardRelease {
    pub generation: u64,
    pub deadline: u64,
    pub attempts: usize,
    pub pending_at: Option<u64>,
}

impl ForwardRelease {
    pub(crate) fn new(generation: u64, now: u64) -> Self {
        Self {
            generation,
            deadline: now.saturating_add(FORWARD_RELEASE_WINDOW_MS),
            attempts: 0,
            pending_at: None,
        }
    }

    pub(crate) fn schedule(&mut self, generation: u64, now: u64) -> bool {
        if self.generation != generation {
            return false;
        }
        let Some(&delay) = FORWARD_RELEASE_DELAYS_MS.get(self.attempts) else {
            return false;
        };
        let at = now.saturating_add(delay);
        if at >= self.deadline {
            return false;
        }
        self.attempts += 1;
        self.pending_at = Some(at);
        true
    }
}

pub(crate) fn overlay_forward_retry(state: &TunnelState, short_retry: Option<u64>) -> TunnelState {
    match (state, short_retry) {
        (
            TunnelState::Failed {
                since,
                reason,
                in_flight,
                retries,
                detail,
                ..
            },
            Some(at),
        ) => TunnelState::Failed {
            since: *since,
            reason: *reason,
            retry_at: Some(at),
            in_flight: *in_flight,
            retries: *retries,
            detail: *detail,
        },
        _ => state.clone(),
    }
}

pub(crate) fn defer_state_retry(state: &mut TunnelState, min_at: u64) {
    match state {
        TunnelState::Reconnecting { retry_at, .. } if *retry_at < min_at => {
            *retry_at = min_at;
        }
        TunnelState::Failed {
            retry_at: Some(retry_at),
            ..
        } if *retry_at < min_at => {
            *retry_at = min_at;
        }
        _ => {}
    }
}

pub(crate) fn defer_cooling_link(
    states: &mut BTreeMap<String, TunnelState>,
    link_id: &str,
    min_at: u64,
    now: u64,
) {
    match states.get_mut(link_id) {
        Some(st @ (TunnelState::Reconnecting { .. } | TunnelState::Failed { .. })) => {
            defer_state_retry(st, min_at);
        }
        _ => {
            states.insert(
                link_id.to_owned(),
                TunnelState::Reconnecting {
                    since: now,
                    attempt: 1,
                    retry_at: min_at,
                    in_flight: false,
                },
            );
        }
    }
}

pub(crate) fn promote_failed_retry_in_flight(state: &TunnelState) -> Option<TunnelState> {
    if let TunnelState::Failed {
        since,
        reason,
        retry_at,
        in_flight,
        retries,
        detail,
    } = state
        && *in_flight != Some(true)
    {
        return Some(TunnelState::Failed {
            since: *since,
            reason: *reason,
            retry_at: *retry_at,
            in_flight: Some(true),
            retries: *retries,
            detail: *detail,
        });
    }
    None
}

pub(crate) fn bump_link_generation(
    next_generation: &mut u64,
    generations: &mut BTreeMap<String, u64>,
    forward_releases: &mut BTreeMap<String, ForwardRelease>,
    link_id: &str,
) -> u64 {
    let prev = generations.get(link_id).copied().unwrap_or(0);
    *next_generation = next_generation.saturating_add(1);
    let generation = *next_generation;
    generations.insert(link_id.to_owned(), generation);
    if let Some(release) = forward_releases.get_mut(link_id)
        && release.generation == prev
    {
        release.generation = generation;
    }
    generation
}

pub(crate) fn commit_state_transition(
    states: &mut BTreeMap<String, TunnelState>,
    histories: &mut BTreeMap<String, TunnelHistory>,
    forward_releases: &BTreeMap<String, ForwardRelease>,
    link_id: &str,
    next: TunnelState,
    cause: Option<super::tunnel_state::TunnelCause>,
    now: u64,
) -> TunnelState {
    let before = states.get(link_id).cloned().unwrap_or(TunnelState::Idle);
    states.insert(link_id.to_owned(), next.clone());
    let short_retry = forward_releases.get(link_id).and_then(|r| r.pending_at);
    let observed = overlay_forward_retry(&next, short_retry);
    histories
        .entry(link_id.to_owned())
        .or_default()
        .observe(&before, &observed, cause, now);
    next
}

pub(crate) fn event_timestamp(event: super::tunnel_state::TunnelEvent) -> u64 {
    match event {
        super::tunnel_state::TunnelEvent::Spawn { now }
        | super::tunnel_state::TunnelEvent::Ready { now }
        | super::tunnel_state::TunnelEvent::Exit { now, .. }
        | super::tunnel_state::TunnelEvent::Tick { now } => now,
        super::tunnel_state::TunnelEvent::Stop => 0,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn prune_supervisor_maps(
    valid: &BTreeSet<String>,
    changed: &BTreeSet<String>,
    holds: &BTreeMap<String, usize>,
    states: &mut BTreeMap<String, TunnelState>,
    histories: &mut BTreeMap<String, TunnelHistory>,
    route_books: &mut BTreeMap<String, Vec<RouteBookEntry>>,
    forward_releases: &mut BTreeMap<String, ForwardRelease>,
    generations: &mut BTreeMap<String, u64>,
) {
    let keep = |id: &String| valid.contains(id) && !changed.contains(id);
    states.retain(|id, _| keep(id));
    histories.retain(|id, _| keep(id));
    route_books.retain(|id, _| keep(id));
    forward_releases.retain(|id, _| keep(id));
    generations.retain(|id, _| valid.contains(id) || holds.contains_key(id));
}

pub(crate) fn compute_reload_diff(
    next_store: &LinkStore,
    prev_instances: &BTreeMap<String, String>,
    live_routes: &BTreeMap<&str, &str>,
) -> (BTreeMap<String, String>, BTreeSet<String>) {
    let next_instances: BTreeMap<String, String> = next_store
        .links
        .iter()
        .map(|r| (r.id.clone(), r.instance_key(next_store.listener_port)))
        .collect();
    let changed: BTreeSet<String> = next_store
        .links
        .iter()
        .filter(|r| {
            prev_instances
                .get(&r.id)
                .is_some_and(|prev| prev != &next_instances[&r.id])
                || live_routes.get(r.id.as_str()).is_some_and(|route| {
                    !r.effective_routes()
                        .iter()
                        .any(|candidate| candidate == route)
                })
        })
        .map(|r| r.id.clone())
        .collect();
    (next_instances, changed)
}

pub(crate) fn poll_forward_release_map(
    forward_releases: &mut BTreeMap<String, ForwardRelease>,
    generations: &BTreeMap<String, u64>,
    link_id: &str,
    now: u64,
) -> Option<bool> {
    let expired = {
        let rel = forward_releases.get(link_id)?;
        now >= rel.deadline || Some(&rel.generation) != generations.get(link_id)
    };
    if expired {
        return forward_releases
            .remove(link_id)
            .and_then(|r| r.pending_at)
            .is_some()
            .then_some(false);
    }
    let rel = forward_releases.get_mut(link_id)?;
    let at = rel.pending_at?;
    (now >= at).then(|| {
        rel.pending_at = None;
        true
    })
}

pub(crate) fn record_multi_route_exit(
    entries: &mut [RouteBookEntry],
    route: &str,
    stderr: &str,
    stderr_class: StderrClass,
    now: u64,
    random_unit: f64,
) -> (StderrClass, Option<u64>) {
    let outcome = route_outcome_of_stderr(stderr);
    if let Some(book) = entries.iter_mut().find(|b| b.name == route) {
        book.record_failure(
            outcome,
            false,
            now,
            random_unit,
            stderr_class == StderrClass::RemoteForward,
        );
    }
    let agg = aggregate_route_class(&entries.iter().map(|e| e.outcome).collect::<Vec<_>>());
    let final_cls =
        if agg == StderrClass::Forward && entries.iter().any(|e| e.remote_forward_conflict) {
            StderrClass::RemoteForward
        } else {
            agg
        };
    (final_cls, next_eligible_at(entries))
}

pub(crate) fn reset_route_book_entries(
    route_books: &mut BTreeMap<String, Vec<RouteBookEntry>>,
    link_id: &str,
) {
    if let Some(entries) = route_books.get_mut(link_id) {
        for book in entries.iter_mut() {
            book.record_proven();
        }
    }
}

pub(crate) fn sync_route_book_entries(entries: &mut Vec<RouteBookEntry>, routes: Vec<String>) {
    *entries = routes
        .into_iter()
        .map(|name| {
            entries
                .iter()
                .find(|e| e.name == name)
                .cloned()
                .unwrap_or_else(|| RouteBookEntry::new(name))
        })
        .collect();
}

pub(crate) fn build_supervisor_tunnel_argv(
    record: &LinkRecord,
    destination: &str,
    listener_port: u16,
    known_hosts_path: &std::path::Path,
    default_log_level: SshLogLevel,
) -> Option<Vec<String>> {
    use super::ssh_argv::{TunnelArgvOptions, TunnelDirection, build_tunnel_argv};
    let known_hosts = known_hosts_path.to_string_lossy();
    build_tunnel_argv(&TunnelArgvOptions {
        alias: &record.alias,
        destination: Some(destination),
        direction: TunnelDirection::R,
        bind_port: record.tunnel_port,
        target_port: listener_port,
        known_hosts_file: &known_hosts,
        log_level: if record.is_multi_route() {
            SshLogLevel::Debug1
        } else {
            default_log_level
        },
        route: record.explicit_route.as_ref(),
    })
    .ok()
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn project_link_status(
    record: &LinkRecord,
    stopping: bool,
    suspended: bool,
    state: TunnelState,
    pid: Option<u32>,
    active_route: Option<String>,
    history: Option<TunnelHistory>,
    release: Option<&ForwardRelease>,
    generation: Option<u64>,
    now: u64,
) -> LinkTunnelStatus {
    if record.direction == LinkDirection::ClientInitiated {
        return LinkTunnelStatus::ClientInitiated {
            link_id: record.id.clone(),
        };
    }
    let forward_retry_at = release.and_then(|rel| {
        (!stopping && !suspended && Some(rel.generation) == generation && now < rel.deadline)
            .then_some(rel.pending_at)
            .flatten()
    });
    let state = overlay_forward_retry(&state, forward_retry_at);
    LinkTunnelStatus::HubInitiated {
        link_id: record.id.clone(),
        state,
        pid,
        active_route,
        history,
        forward_retry_at,
        suspended,
    }
}

/// Owns the optional background supervisor tick task. Guarantees zero background timer
/// exists whenever 0 hub-initiated links are configured.
pub struct SupervisorRuntime {
    supervisor: Arc<Mutex<TunnelSupervisor>>,
    cancel: CancellationToken,
    ticker: Option<JoinHandle<()>>,
}

impl SupervisorRuntime {
    pub fn new(supervisor: TunnelSupervisor) -> Self {
        Self {
            supervisor: Arc::new(Mutex::new(supervisor)),
            cancel: CancellationToken::new(),
            ticker: None,
        }
    }

    pub fn supervisor(&self) -> &Arc<Mutex<TunnelSupervisor>> {
        &self.supervisor
    }

    pub fn has_background_timer(&self) -> bool {
        self.ticker.as_ref().is_some_and(|h| !h.is_finished())
    }

    pub fn sync_background_timer(&mut self, tick_interval: Duration) {
        let needs_timer = self
            .supervisor
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .has_active_timer();
        if needs_timer && !self.has_background_timer() {
            let _ = self.ticker.take();
            self.cancel = CancellationToken::new();
            let period = tick_interval.max(Duration::from_millis(1));
            let fut = run_tick_loop(Arc::clone(&self.supervisor), self.cancel.clone(), period);
            self.ticker = Some(spawn_tracked_ticker(fut));
        } else if !needs_timer && let Some(handle) = self.ticker.take() {
            self.cancel.cancel();
            handle.abort();
        }
    }

    pub async fn shutdown(&mut self, now: u64) {
        self.cancel.cancel();
        if let Some(handle) = self.ticker.take() {
            handle.abort();
            let _ = handle.await;
        }
        self.supervisor
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .stop(now);
    }
}

impl Drop for SupervisorRuntime {
    fn drop(&mut self) {
        self.cancel.cancel();
        if let Some(handle) = self.ticker.take() {
            handle.abort();
        }
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "Owned by SupervisorRuntime with CancellationToken and abort-on-drop JoinHandle"
)]
fn spawn_tracked_ticker<F>(fut: F) -> JoinHandle<()>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    tokio::spawn(fut)
}

fn csprng_unit() -> f64 {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_err() {
        return 0.5;
    }
    let val = u64::from_le_bytes(bytes) >> 11;
    (val as f64) / ((1u64 << 53) as f64)
}

async fn run_tick_loop(
    supervisor: Arc<Mutex<TunnelSupervisor>>,
    cancel: CancellationToken,
    period: Duration,
) {
    let mut interval = tokio::time::interval(period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    interval.tick().await;
    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = interval.tick() => {
                let now = crate::usage_store::unix_now_ms().max(0) as u64;
                let mut guard = supervisor.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.has_active_timer() {
                    break;
                }
                guard.tick(now, csprng_unit());
            }
        }
    }
}
