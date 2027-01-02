use std::collections::{BTreeMap, BTreeSet};

pub use super::clock::{
    CountingTimerDriver, LinkClock, ManualLinkClock, SystemLinkClock, TimerDriver,
};

pub const DEFAULT_HEARTBEAT_INTERVAL_MS: u64 = 15_000;
pub const DEFAULT_DEGRADED_AFTER_MS: u64 = 45_000;
pub const DEFAULT_OFFLINE_AFTER_MS: u64 = 300_000;
pub const DEFAULT_SLEEP_JUMP_THRESHOLD_MS: u64 = 15_000;
pub const DEFAULT_GRACE_PROBE_WINDOW_MS: u64 = 30_000;
pub const DEFAULT_GRACE_PROBE_INTERVAL_MS: u64 = 5_000;
pub const DEFAULT_DEGRADED_PROBE_INTERVAL_MS: u64 = 10_000;
pub const DEFAULT_DEGRADED_MISS_THRESHOLD: u32 = 2;
pub const DEFAULT_OFFLINE_MISS_THRESHOLD: u32 = 5;

pub const FAILED_AFTER_MS: u64 = 300_000;
pub const HOME_RETRY_BASE_MS: u64 = 60_000;
pub const HOME_RETRY_MAX_MS: u64 = 60_000;
pub const AUTH_RETRY_BASE_MS: u64 = 300_000;
pub const SPAWN_GRACE_MS: u64 = 5_000;
pub const RETRY_GRACE_MS: u64 = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LivenessConfig {
    pub heartbeat_interval_ms: u64,
    pub degraded_after_ms: u64,
    pub offline_after_ms: u64,
    pub sleep_jump_threshold_ms: u64,
    pub grace_probe_window_ms: u64,
    pub grace_probe_interval_ms: u64,
    pub degraded_probe_interval_ms: u64,
    pub degraded_miss_threshold: u32,
    pub offline_miss_threshold: u32,
}

impl Default for LivenessConfig {
    fn default() -> Self {
        Self {
            heartbeat_interval_ms: DEFAULT_HEARTBEAT_INTERVAL_MS,
            degraded_after_ms: DEFAULT_DEGRADED_AFTER_MS,
            offline_after_ms: DEFAULT_OFFLINE_AFTER_MS,
            sleep_jump_threshold_ms: DEFAULT_SLEEP_JUMP_THRESHOLD_MS,
            grace_probe_window_ms: DEFAULT_GRACE_PROBE_WINDOW_MS,
            grace_probe_interval_ms: DEFAULT_GRACE_PROBE_INTERVAL_MS,
            degraded_probe_interval_ms: DEFAULT_DEGRADED_PROBE_INTERVAL_MS,
            degraded_miss_threshold: DEFAULT_DEGRADED_MISS_THRESHOLD,
            offline_miss_threshold: DEFAULT_OFFLINE_MISS_THRESHOLD,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeReason {
    Periodic,
    PostSleepGrace,
    HeartbeatMissed,
    DegradedRetry,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfflineReason {
    HeartbeatTimeout,
    ConsecutiveProbeFailures,
    GraceProbeExpired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkHealthState {
    Healthy {
        since_mono_ms: u64,
    },
    GraceProbe {
        entered_mono_ms: u64,
        deadline_mono_ms: u64,
        probes_sent: u32,
    },
    Degraded {
        since_mono_ms: u64,
        consecutive_misses: u32,
    },
    Offline {
        since_mono_ms: u64,
        reason: OfflineReason,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LivenessAction {
    SendProbe {
        link_id: String,
        reason: ProbeReason,
    },
    Transitioned {
        link_id: String,
        from: LinkHealthState,
        to: LinkHealthState,
    },
}

#[derive(Debug, Clone)]
struct TrackedLink {
    state: LinkHealthState,
    last_seen_mono_ms: u64,
    last_probe_mono_ms: u64,
    consecutive_misses: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LinkHealthSnapshot {
    pub state: LinkHealthState,
    pub last_seen_mono_ms: u64,
    pub consecutive_misses: u32,
}

fn push_transition(
    entry: &mut TrackedLink,
    link_id: &str,
    to: LinkHealthState,
    actions: &mut Vec<LivenessAction>,
) {
    let from = entry.state;
    entry.state = to;
    actions.push(LivenessAction::Transitioned {
        link_id: link_id.to_owned(),
        from,
        to,
    });
}

pub struct LivenessTracker<C: LinkClock, D: TimerDriver = CountingTimerDriver> {
    clock: C,
    driver: D,
    config: LivenessConfig,
    links: BTreeMap<String, TrackedLink>,
    active_timer: Option<u64>,
    last_sample: Option<(u64, i64)>,
    sleep_jumps_detected: u64,
}

impl<C: LinkClock> LivenessTracker<C, CountingTimerDriver> {
    pub fn new(clock: C, config: LivenessConfig) -> Self {
        Self::with_driver(clock, CountingTimerDriver::default(), config)
    }
}

impl<C: LinkClock, D: TimerDriver> LivenessTracker<C, D> {
    pub fn with_driver(clock: C, driver: D, config: LivenessConfig) -> Self {
        Self {
            clock,
            driver,
            config,
            links: BTreeMap::new(),
            active_timer: None,
            last_sample: None,
            sleep_jumps_detected: 0,
        }
    }

    pub fn clock(&self) -> &C {
        &self.clock
    }

    pub fn driver(&self) -> &D {
        &self.driver
    }

    pub fn link_count(&self) -> usize {
        self.links.len()
    }

    pub fn timer_active(&self) -> bool {
        self.active_timer.is_some()
    }

    pub fn sleep_jumps_detected(&self) -> u64 {
        self.sleep_jumps_detected
    }

    pub fn register_link(&mut self, link_id: impl Into<String>) {
        let now_mono = self.clock.monotonic_ms();
        let now_wall = self.clock.wall_ms();
        if self.last_sample.is_none() {
            self.last_sample = Some((now_mono, now_wall));
        }
        self.links.entry(link_id.into()).or_insert(TrackedLink {
            state: LinkHealthState::Healthy {
                since_mono_ms: now_mono,
            },
            last_seen_mono_ms: now_mono,
            last_probe_mono_ms: now_mono,
            consecutive_misses: 0,
        });
        self.sync_timer();
    }

    pub fn unregister_link(&mut self, link_id: &str) -> bool {
        let removed = self.links.remove(link_id).is_some();
        self.sync_timer();
        if self.links.is_empty() {
            self.last_sample = None;
        }
        removed
    }

    pub fn sync_links<'a>(&mut self, desired_ids: impl IntoIterator<Item = &'a str>) {
        let keep: BTreeSet<&str> = desired_ids.into_iter().collect();
        self.links.retain(|id, _| keep.contains(id.as_str()));
        for id in keep {
            if !self.links.contains_key(id) {
                self.register_link(id.to_owned());
            }
        }
        self.sync_timer();
        if self.links.is_empty() {
            self.last_sample = None;
        }
    }

    pub fn snapshot(&self, link_id: &str) -> Option<LinkHealthSnapshot> {
        self.links.get(link_id).map(|entry| LinkHealthSnapshot {
            state: entry.state,
            last_seen_mono_ms: entry.last_seen_mono_ms,
            consecutive_misses: entry.consecutive_misses,
        })
    }

    pub fn record_heartbeat(&mut self, link_id: &str) -> Vec<LivenessAction> {
        let mut actions = Vec::new();
        let now_mono = if let Some(mono) = self.detect_sleep_jump() {
            actions.extend(self.enter_sleep_grace(mono, Some(link_id)));
            mono
        } else {
            self.clock.monotonic_ms()
        };
        let Some(entry) = self.links.get_mut(link_id) else {
            return actions;
        };
        entry.last_seen_mono_ms = now_mono;
        entry.last_probe_mono_ms = now_mono;
        entry.consecutive_misses = 0;
        if !matches!(entry.state, LinkHealthState::Healthy { .. }) {
            push_transition(
                entry,
                link_id,
                LinkHealthState::Healthy {
                    since_mono_ms: now_mono,
                },
                &mut actions,
            );
        }
        actions
    }

    pub fn record_probe_failure(&mut self, link_id: &str) -> Vec<LivenessAction> {
        if let Some(now_mono) = self.detect_sleep_jump() {
            return self.enter_sleep_grace(now_mono, None);
        }
        let now_mono = self.clock.monotonic_ms();
        let Some(entry) = self.links.get_mut(link_id) else {
            return Vec::new();
        };
        entry.consecutive_misses = entry.consecutive_misses.saturating_add(1);
        entry.last_probe_mono_ms = now_mono;
        let mut actions = Vec::new();
        match entry.state {
            LinkHealthState::GraceProbe {
                deadline_mono_ms, ..
            } if now_mono >= deadline_mono_ms => {
                push_transition(
                    entry,
                    link_id,
                    LinkHealthState::Offline {
                        since_mono_ms: now_mono,
                        reason: OfflineReason::GraceProbeExpired,
                    },
                    &mut actions,
                );
            }
            LinkHealthState::Healthy { .. }
                if entry.consecutive_misses >= self.config.degraded_miss_threshold =>
            {
                let misses = entry.consecutive_misses;
                push_transition(
                    entry,
                    link_id,
                    LinkHealthState::Degraded {
                        since_mono_ms: now_mono,
                        consecutive_misses: misses,
                    },
                    &mut actions,
                );
            }
            LinkHealthState::Degraded { since_mono_ms, .. } => {
                if entry.consecutive_misses >= self.config.offline_miss_threshold {
                    push_transition(
                        entry,
                        link_id,
                        LinkHealthState::Offline {
                            since_mono_ms: now_mono,
                            reason: OfflineReason::ConsecutiveProbeFailures,
                        },
                        &mut actions,
                    );
                } else {
                    entry.state = LinkHealthState::Degraded {
                        since_mono_ms,
                        consecutive_misses: entry.consecutive_misses,
                    };
                }
            }
            _ => {}
        }
        actions
    }

    pub fn notify_host_resume(&mut self) -> Vec<LivenessAction> {
        if self.links.is_empty() {
            return Vec::new();
        }
        let now_mono = self.clock.monotonic_ms();
        self.last_sample = Some((now_mono, self.clock.wall_ms()));
        self.enter_sleep_grace(now_mono, None)
    }

    pub fn tick(&mut self) -> Vec<LivenessAction> {
        if self.links.is_empty() {
            return Vec::new();
        }
        if let Some(now_mono) = self.detect_sleep_jump() {
            return self.enter_sleep_grace(now_mono, None);
        }
        let now_mono = self.clock.monotonic_ms();

        let mut actions = Vec::new();
        for (link_id, entry) in &mut self.links {
            Self::tick_link(&self.config, link_id, entry, now_mono, &mut actions);
        }
        actions
    }

    fn detect_sleep_jump(&mut self) -> Option<u64> {
        let now_mono = self.clock.monotonic_ms();
        let now_wall = self.clock.wall_ms();
        let sleep_detected = self.last_sample.is_some_and(|(prev_mono, prev_wall)| {
            let delta_mono = now_mono.saturating_sub(prev_mono);
            let delta_wall = now_wall.saturating_sub(prev_wall);
            delta_wall > 0
                && (delta_wall as u64).saturating_sub(delta_mono)
                    >= self.config.sleep_jump_threshold_ms
        });
        self.last_sample = Some((now_mono, now_wall));
        sleep_detected.then_some(now_mono)
    }

    fn tick_link(
        cfg: &LivenessConfig,
        link_id: &str,
        entry: &mut TrackedLink,
        now_mono: u64,
        actions: &mut Vec<LivenessAction>,
    ) {
        let silence = now_mono.saturating_sub(entry.last_seen_mono_ms);
        let since_probe = now_mono.saturating_sub(entry.last_probe_mono_ms);
        match entry.state {
            LinkHealthState::Healthy { .. } => {
                if silence >= cfg.offline_after_ms {
                    push_transition(
                        entry,
                        link_id,
                        LinkHealthState::Offline {
                            since_mono_ms: now_mono,
                            reason: OfflineReason::HeartbeatTimeout,
                        },
                        actions,
                    );
                } else if silence >= cfg.degraded_after_ms {
                    let misses = entry.consecutive_misses.max(1);
                    entry.consecutive_misses = misses;
                    push_transition(
                        entry,
                        link_id,
                        LinkHealthState::Degraded {
                            since_mono_ms: now_mono,
                            consecutive_misses: misses,
                        },
                        actions,
                    );
                    entry.last_probe_mono_ms = now_mono;
                    actions.push(LivenessAction::SendProbe {
                        link_id: link_id.to_owned(),
                        reason: ProbeReason::HeartbeatMissed,
                    });
                } else if since_probe >= cfg.heartbeat_interval_ms {
                    entry.last_probe_mono_ms = now_mono;
                    actions.push(LivenessAction::SendProbe {
                        link_id: link_id.to_owned(),
                        reason: ProbeReason::Periodic,
                    });
                }
            }
            LinkHealthState::GraceProbe {
                entered_mono_ms,
                deadline_mono_ms,
                probes_sent,
            } => {
                if now_mono >= deadline_mono_ms {
                    push_transition(
                        entry,
                        link_id,
                        LinkHealthState::Offline {
                            since_mono_ms: now_mono,
                            reason: OfflineReason::GraceProbeExpired,
                        },
                        actions,
                    );
                } else if since_probe >= cfg.grace_probe_interval_ms {
                    entry.state = LinkHealthState::GraceProbe {
                        entered_mono_ms,
                        deadline_mono_ms,
                        probes_sent: probes_sent.saturating_add(1),
                    };
                    entry.last_probe_mono_ms = now_mono;
                    actions.push(LivenessAction::SendProbe {
                        link_id: link_id.to_owned(),
                        reason: ProbeReason::PostSleepGrace,
                    });
                }
            }
            LinkHealthState::Degraded { .. } => {
                if silence >= cfg.offline_after_ms {
                    push_transition(
                        entry,
                        link_id,
                        LinkHealthState::Offline {
                            since_mono_ms: now_mono,
                            reason: OfflineReason::HeartbeatTimeout,
                        },
                        actions,
                    );
                } else if since_probe >= cfg.degraded_probe_interval_ms {
                    entry.last_probe_mono_ms = now_mono;
                    actions.push(LivenessAction::SendProbe {
                        link_id: link_id.to_owned(),
                        reason: ProbeReason::DegradedRetry,
                    });
                }
            }
            LinkHealthState::Offline { .. } => {}
        }
    }

    fn enter_sleep_grace(
        &mut self,
        now_mono: u64,
        except_link_id: Option<&str>,
    ) -> Vec<LivenessAction> {
        self.sleep_jumps_detected = self.sleep_jumps_detected.saturating_add(1);
        let deadline = now_mono.saturating_add(self.config.grace_probe_window_ms);
        let mut actions = Vec::new();
        for (link_id, entry) in &mut self.links {
            if except_link_id == Some(link_id.as_str()) {
                continue;
            }
            match entry.state {
                LinkHealthState::Healthy { .. } | LinkHealthState::Degraded { .. } => {
                    let to = LinkHealthState::GraceProbe {
                        entered_mono_ms: now_mono,
                        deadline_mono_ms: deadline,
                        probes_sent: 1,
                    };
                    push_transition(entry, link_id, to, &mut actions);
                    entry.last_probe_mono_ms = now_mono;
                    entry.consecutive_misses = 0;
                    actions.push(LivenessAction::SendProbe {
                        link_id: link_id.clone(),
                        reason: ProbeReason::PostSleepGrace,
                    });
                }
                LinkHealthState::GraceProbe { probes_sent, .. } => {
                    entry.state = LinkHealthState::GraceProbe {
                        entered_mono_ms: now_mono,
                        deadline_mono_ms: deadline,
                        probes_sent: probes_sent.saturating_add(1),
                    };
                    entry.last_probe_mono_ms = now_mono;
                    actions.push(LivenessAction::SendProbe {
                        link_id: link_id.clone(),
                        reason: ProbeReason::PostSleepGrace,
                    });
                }
                LinkHealthState::Offline { .. } => {}
            }
        }
        actions
    }

    fn sync_timer(&mut self) {
        let should_arm = !self.links.is_empty();
        if should_arm && self.active_timer.is_none() {
            self.active_timer = Some(self.driver.arm(self.config.heartbeat_interval_ms));
        } else if !should_arm && let Some(handle) = self.active_timer.take() {
            self.driver.disarm(handle);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TunnelFailure {
    Auth,
    Hostkey,
    Forward,
    Timeout,
}

/// Home `-R` tunnel retry delay matching `HOME_TUNNEL_RETRY_POLICY` in `src/link/tunnel-state.ts`.
pub fn home_failed_retry_delay_ms(reason: TunnelFailure, retries: u32) -> Option<u64> {
    let base = match reason {
        TunnelFailure::Timeout | TunnelFailure::Forward => HOME_RETRY_BASE_MS,
        TunnelFailure::Auth => AUTH_RETRY_BASE_MS,
        TunnelFailure::Hostkey => return None,
    };
    let cap = base.max(HOME_RETRY_MAX_MS);
    let doubled = base.saturating_mul(1u64 << retries.min(16));
    Some(doubled.min(cap))
}
