use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use super::operations::link_suspended_by_revoke;
use super::route_select::{RouteBookEntry, select_eligible_routes};
use super::supervisor_runtime::{
    ForwardRelease, build_supervisor_tunnel_argv, bump_link_generation, commit_state_transition,
    compute_reload_diff, defer_state_retry, event_timestamp, poll_forward_release_map,
    project_link_status, promote_failed_retry_in_flight, record_multi_route_exit,
    sync_route_book_entries,
};
use super::tunnel_state::{
    HOME_TUNNEL_RETRY_POLICY, StderrClass, TunnelCause, TunnelEvent, TunnelFailure, TunnelHistory,
    TunnelState, classify_ssh_stderr, due_for_spawn, exit_cause, failed_spawn_tunnel,
    reduce_tunnel,
};

pub use super::ssh_runner::{
    ChildExit, LinkDirection, LinkRecord, LinkStore, SSH_OUTPUT_CAP_BYTES, SshChild, SshRunner,
    SshRunnerError, SystemSshChild, SystemSshRunner, load_link_store,
};
pub use super::supervisor_runtime::{
    FORWARD_RELEASE_DELAYS_MS, FORWARD_RELEASE_WINDOW_MS, LinkTunnelStatus, RETRY_GRACE_MS,
    ReconnectResult, SPAWN_GRACE_MS, SUPERVISOR_TIMER_MS, SupervisorConfig, SupervisorRuntime,
};

struct RunningChild {
    child: Box<dyn SshChild>,
    route: String,
    spawned_at: u64,
    generation: u64,
}

pub struct TunnelSupervisor {
    config: SupervisorConfig,
    runner: Arc<dyn SshRunner>,
    store: LinkStore,
    started: bool,
    stopping: bool,
    timer_armed: bool,
    next_generation: u64,
    states: BTreeMap<String, TunnelState>,
    children: BTreeMap<String, RunningChild>,
    generations: BTreeMap<String, u64>,
    instances: BTreeMap<String, String>,
    histories: BTreeMap<String, TunnelHistory>,
    holds: BTreeMap<String, usize>,
    route_books: BTreeMap<String, Vec<RouteBookEntry>>,
    forward_releases: BTreeMap<String, ForwardRelease>,
}

impl TunnelSupervisor {
    pub fn new(config: SupervisorConfig, runner: Arc<dyn SshRunner>) -> Self {
        Self {
            config,
            runner,
            store: LinkStore::default(),
            started: false,
            stopping: false,
            timer_armed: false,
            next_generation: 0,
            states: BTreeMap::new(),
            children: BTreeMap::new(),
            generations: BTreeMap::new(),
            instances: BTreeMap::new(),
            histories: BTreeMap::new(),
            holds: BTreeMap::new(),
            route_books: BTreeMap::new(),
            forward_releases: BTreeMap::new(),
        }
    }

    pub fn hub_initiated_count(&self) -> usize {
        self.store
            .links
            .iter()
            .filter(|r| r.direction == LinkDirection::HubInitiated)
            .count()
    }

    pub fn has_active_timer(&self) -> bool {
        self.timer_armed
    }

    pub fn is_running(&self) -> bool {
        self.started && !self.stopping
    }

    pub fn connection_generation(&self, link_id: &str) -> Option<u64> {
        self.children.get(link_id).map(|c| c.generation)
    }

    pub fn start(&mut self, store: LinkStore, now: u64, random_unit: f64) {
        if self.started || self.stopping {
            return;
        }
        self.store = store;
        self.started = true;
        let listener_port = self.store.listener_port;
        for record in self.store.links.clone() {
            self.instances
                .insert(record.id.clone(), record.instance_key(listener_port));
            self.sync_route_book(&record);
            if record.direction == LinkDirection::HubInitiated {
                self.spawn_for(&record, now, random_unit, false);
            }
        }
        self.sync_timer_flag();
    }

    pub fn reload(&mut self, next_store: LinkStore, now: u64, random_unit: f64) {
        if self.stopping {
            return;
        }
        if !self.started {
            self.start(next_store, now, random_unit);
            return;
        }
        let live_routes: BTreeMap<&str, &str> = self
            .children
            .iter()
            .map(|(id, c)| (id.as_str(), c.route.as_str()))
            .collect();
        let (next_instances, changed) =
            compute_reload_diff(&next_store, &self.instances, &live_routes);
        let to_stop: Vec<String> = self
            .children
            .keys()
            .filter(|id| !next_instances.contains_key(*id) || changed.contains(*id))
            .cloned()
            .collect();
        for id in to_stop {
            self.stop_child_internal(&id);
            self.states.remove(&id);
            self.histories.remove(&id);
        }
        for id in &changed {
            self.states.remove(id);
            self.histories.remove(id);
            self.forward_releases.remove(id);
            self.route_books.remove(id);
        }
        self.store = next_store;
        self.instances = next_instances;
        let valid: BTreeSet<String> = self.instances.keys().cloned().collect();
        self.states.retain(|id, _| valid.contains(id));
        self.histories.retain(|id, _| valid.contains(id));
        self.route_books.retain(|id, _| valid.contains(id));
        self.forward_releases.retain(|id, _| valid.contains(id));
        for record in self.store.links.clone() {
            self.sync_route_book(&record);
            if record.direction == LinkDirection::HubInitiated
                && !self.children.contains_key(&record.id)
            {
                self.spawn_for(&record, now, random_unit, false);
            }
        }
        self.sync_timer_flag();
    }

    pub fn tick(&mut self, now: u64, random_unit: f64) {
        if self.stopping || !self.started {
            return;
        }
        let exited: Vec<(String, ChildExit)> = self
            .children
            .iter_mut()
            .filter_map(|(id, r)| r.child.try_exit().map(|ex| (id.clone(), ex)))
            .collect();
        for (link_id, exit) in exited {
            self.handle_child_exit(&link_id, exit, now, random_unit);
        }
        for record in self.store.links.clone() {
            if record.direction != LinkDirection::HubInitiated
                || self.holds.contains_key(&record.id)
            {
                continue;
            }
            if let Some(due_forward) = poll_forward_release_map(
                &mut self.forward_releases,
                &self.generations,
                &record.id,
                now,
            ) {
                if due_forward && !self.is_suspended(&record.id) {
                    self.spawn_for(&record, now, random_unit, true);
                }
                continue;
            }
            self.tick_link(&record, now, random_unit);
        }
    }

    fn tick_link(&mut self, record: &LinkRecord, now: u64, random_unit: f64) {
        let before = self
            .states
            .get(&record.id)
            .cloned()
            .unwrap_or(TunnelState::Idle);
        if let Some(running) = self.children.get(&record.id) {
            let first = matches!(before, TunnelState::Connecting { since } if now.saturating_sub(since) >= SPAWN_GRACE_MS);
            let retry = before.is_retry_in_flight()
                && now.saturating_sub(running.spawned_at) >= RETRY_GRACE_MS;
            if first || retry {
                let route_name = running.route.clone();
                if let Some(entries) = self.route_books.get_mut(&record.id)
                    && let Some(book) = entries.iter_mut().find(|b| b.name == route_name)
                {
                    book.record_proven();
                }
                self.set_event(&record.id, TunnelEvent::Ready { now }, None, random_unit);
                return;
            }
        }
        let next = self.set_event(
            &record.id,
            TunnelEvent::Tick { now },
            Some(TunnelCause::Timeout),
            random_unit,
        );
        if let Some(in_flight_failed) = promote_failed_retry_in_flight(&next)
            && self.children.contains_key(&record.id)
        {
            if before.is_retry_in_flight() {
                self.states.insert(record.id.clone(), in_flight_failed);
            } else {
                self.stop_child_internal(&record.id);
            }
        } else if due_for_spawn(&next, now) {
            self.spawn_for(record, now, random_unit, false);
        }
    }

    pub fn handle_child_exit(
        &mut self,
        link_id: &str,
        exit: ChildExit,
        now: u64,
        random_unit: f64,
    ) {
        let Some(running) = self.children.remove(link_id) else {
            return;
        };
        if self.stopping || self.generations.get(link_id) != Some(&running.generation) {
            return;
        }
        let stderr_class = classify_ssh_stderr(&exit.stderr);
        let is_multi = self
            .store
            .links
            .iter()
            .find(|r| r.id == link_id)
            .is_some_and(LinkRecord::is_multi_route);
        if is_multi && let Some(entries) = self.route_books.get_mut(link_id) {
            let (final_cls, min_eligible) = record_multi_route_exit(
                entries,
                &running.route,
                &exit.stderr,
                stderr_class,
                now,
                random_unit,
            );
            self.set_event(
                link_id,
                TunnelEvent::Exit {
                    now,
                    stderr_class: final_cls,
                },
                Some(exit_cause(final_cls)),
                random_unit,
            );
            if let (Some(min_at), Some(st)) = (min_eligible, self.states.get_mut(link_id)) {
                defer_state_retry(st, min_at);
            }
            return;
        }
        let short_retry = stderr_class == StderrClass::RemoteForward
            && !self.stopping
            && !self.holds.contains_key(link_id)
            && self
                .forward_releases
                .get_mut(link_id)
                .is_some_and(|rel| rel.schedule(running.generation, now));
        if !short_retry {
            self.forward_releases.remove(link_id);
        }
        self.set_event(
            link_id,
            TunnelEvent::Exit { now, stderr_class },
            Some(exit_cause(stderr_class)),
            random_unit,
        );
    }

    pub fn notify_authenticated_request(&mut self, api_key_id: &str, now: u64, random_unit: f64) {
        let matching: Vec<String> = self
            .store
            .links
            .iter()
            .filter(|r| {
                r.direction == LinkDirection::HubInitiated
                    && !r.is_multi_route()
                    && r.api_key_id == api_key_id
                    && self.children.contains_key(&r.id)
            })
            .map(|r| r.id.clone())
            .collect();
        for link_id in matching {
            self.forward_releases.remove(&link_id);
            let st = self
                .states
                .get(&link_id)
                .cloned()
                .unwrap_or(TunnelState::Idle);
            if matches!(
                st,
                TunnelState::Connecting { .. } | TunnelState::Reconnecting { .. }
            ) || st.is_retry_in_flight()
            {
                self.set_event(&link_id, TunnelEvent::Ready { now }, None, random_unit);
            }
        }
    }

    pub fn prove_multi_route(&mut self, link_id: &str, now: u64, random_unit: f64) -> bool {
        let Some(route_name) = self.children.get(link_id).map(|r| r.route.clone()) else {
            return false;
        };
        if let Some(entries) = self.route_books.get_mut(link_id)
            && let Some(book) = entries.iter_mut().find(|b| b.name == route_name)
        {
            book.record_proven();
        }
        self.forward_releases.remove(link_id);
        self.set_event(link_id, TunnelEvent::Ready { now }, None, random_unit);
        true
    }

    pub fn hold_link(&mut self, link_id: &str) {
        *self.holds.entry(link_id.to_owned()).or_insert(0) += 1;
        self.forward_releases.remove(link_id);
        self.bump_generation(link_id);
    }

    pub fn release_hold(&mut self, link_id: &str) {
        if let Some(count) = self.holds.get_mut(link_id) {
            if *count <= 1 {
                self.holds.remove(link_id);
            } else {
                *count -= 1;
            }
        }
    }

    pub fn stop_link(&mut self, link_id: &str, now: u64) {
        self.bump_generation(link_id);
        self.forward_releases.remove(link_id);
        self.stop_child_internal(link_id);
        self.put_state(link_id, TunnelState::Idle, None, now);
    }

    pub fn reconnect(&mut self, link_id: &str, now: u64, random_unit: f64) -> ReconnectResult {
        if self.stopping || !self.started || self.holds.contains_key(link_id) {
            return ReconnectResult::NotFoundOrNotHub;
        }
        let Some(record) = self
            .store
            .links
            .iter()
            .find(|r| r.id == link_id && r.direction == LinkDirection::HubInitiated)
            .cloned()
        else {
            return ReconnectResult::NotFoundOrNotHub;
        };
        if self.is_suspended(link_id) {
            return ReconnectResult::Suspended;
        }
        let had_child = self.children.contains_key(link_id);
        self.stop_child_internal(link_id);
        self.put_state(link_id, TunnelState::Idle, None, now);
        let generation = self.bump_generation(link_id);
        if had_child {
            self.forward_releases
                .insert(link_id.to_owned(), ForwardRelease::new(generation, now));
        }
        self.spawn_for(&record, now, random_unit, false);
        ReconnectResult::Restarted
    }

    pub fn stop(&mut self, now: u64) {
        self.stopping = true;
        self.timer_armed = false;
        self.forward_releases.clear();
        for id in self.children.keys().cloned().collect::<Vec<_>>() {
            self.stop_child_internal(&id);
        }
        for id in self
            .store
            .links
            .iter()
            .filter(|r| r.direction == LinkDirection::HubInitiated)
            .map(|r| r.id.clone())
            .collect::<Vec<_>>()
        {
            self.put_state(&id, TunnelState::Idle, None, now);
        }
    }

    pub fn status(&self, now: u64) -> Vec<LinkTunnelStatus> {
        self.store
            .links
            .iter()
            .map(|record| {
                let running = self.children.get(&record.id);
                project_link_status(
                    record,
                    self.stopping,
                    self.is_suspended(&record.id),
                    self.states
                        .get(&record.id)
                        .cloned()
                        .unwrap_or(TunnelState::Idle),
                    running.map(|r| r.child.pid()),
                    running.map(|r| r.route.clone()),
                    self.histories.get(&record.id).cloned(),
                    self.forward_releases.get(&record.id),
                    self.generations.get(&record.id).copied(),
                    now,
                )
            })
            .collect()
    }

    fn is_suspended(&self, link_id: &str) -> bool {
        self.config
            .operations_journal_path
            .as_deref()
            .is_some_and(|p| link_suspended_by_revoke(p, link_id))
    }

    fn sync_timer_flag(&mut self) {
        self.timer_armed = !self.stopping && self.hub_initiated_count() > 0;
    }

    fn sync_route_book(&mut self, record: &LinkRecord) {
        if record.direction != LinkDirection::HubInitiated {
            self.route_books.remove(&record.id);
            return;
        }
        sync_route_book_entries(
            self.route_books.entry(record.id.clone()).or_default(),
            record.effective_routes(),
        );
    }

    fn pick_route(&self, record: &LinkRecord, now: u64) -> Option<String> {
        if !record.is_multi_route() {
            return Some(record.alias.clone());
        }
        select_eligible_routes(self.route_books.get(&record.id)?, now)
            .first()
            .map(|s| (*s).to_owned())
    }

    fn spawn_for(
        &mut self,
        record: &LinkRecord,
        now: u64,
        random_unit: f64,
        forward_release: bool,
    ) {
        if self.stopping
            || self.holds.contains_key(&record.id)
            || record.direction != LinkDirection::HubInitiated
            || self.children.contains_key(&record.id)
            || self.is_suspended(&record.id)
        {
            return;
        }
        let prior = self.states.get(&record.id).cloned();
        if !forward_release
            && prior
                .as_ref()
                .is_some_and(|st| !matches!(st, TunnelState::Idle) && !due_for_spawn(st, now))
        {
            return;
        }
        let Some(listener_port) = self.store.listener_port else {
            self.fail_attempt(
                &record.id,
                prior.as_ref(),
                TunnelFailure::Forward,
                TunnelCause::ListenerUnavailable,
                now,
            );
            return;
        };
        let Some(destination) = self.pick_route(record, now) else {
            return;
        };
        let argv = build_supervisor_tunnel_argv(
            record,
            &destination,
            listener_port,
            &self.config.known_hosts_path,
            self.config.log_level,
        );
        match argv.and_then(|v| self.runner.spawn_tunnel(v).ok()) {
            Some(child) => {
                let generation = self.bump_generation(&record.id);
                self.children.insert(
                    record.id.clone(),
                    RunningChild {
                        child,
                        route: destination,
                        spawned_at: now,
                        generation,
                    },
                );
                self.histories
                    .entry(record.id.clone())
                    .or_default()
                    .record_spawn();
                self.set_event(&record.id, TunnelEvent::Spawn { now }, None, random_unit);
            }
            None => self.fail_attempt(
                &record.id,
                prior.as_ref(),
                TunnelFailure::Forward,
                TunnelCause::SpawnFailed,
                now,
            ),
        }
    }

    fn bump_generation(&mut self, link_id: &str) -> u64 {
        bump_link_generation(
            &mut self.next_generation,
            &mut self.generations,
            &mut self.forward_releases,
            link_id,
        )
    }

    fn stop_child_internal(&mut self, link_id: &str) {
        if let Some(mut running) = self.children.remove(link_id) {
            running.child.kill();
        }
    }

    fn fail_attempt(
        &mut self,
        link_id: &str,
        prior: Option<&TunnelState>,
        reason: TunnelFailure,
        cause: TunnelCause,
        now: u64,
    ) {
        self.forward_releases.remove(link_id);
        let next = failed_spawn_tunnel(prior, reason, now, Some(&HOME_TUNNEL_RETRY_POLICY));
        self.put_state(link_id, next, Some(cause), now);
    }

    fn set_event(
        &mut self,
        link_id: &str,
        event: TunnelEvent,
        cause: Option<TunnelCause>,
        random_unit: f64,
    ) -> TunnelState {
        let before = self
            .states
            .get(link_id)
            .cloned()
            .unwrap_or(TunnelState::Idle);
        let now = event_timestamp(event);
        let next = reduce_tunnel(&before, event, random_unit, Some(&HOME_TUNNEL_RETRY_POLICY));
        self.put_state(link_id, next, cause, now)
    }

    fn put_state(
        &mut self,
        link_id: &str,
        next: TunnelState,
        cause: Option<TunnelCause>,
        now: u64,
    ) -> TunnelState {
        commit_state_transition(
            &mut self.states,
            &mut self.histories,
            &self.forward_releases,
            link_id,
            next,
            cause,
            now,
        )
    }
}
