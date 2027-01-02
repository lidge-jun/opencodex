use serde::{Deserialize, Serialize};

pub const FAILED_AFTER_MS: u64 = 5 * 60_000;
const BASE_DELAY_MS: u64 = 1_000;
const MAX_DELAY_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelFailure {
    Auth,
    Hostkey,
    Forward,
    Timeout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StderrClass {
    Auth,
    Hostkey,
    Forward,
    RemoteForward,
    Network,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelFailureDetail {
    RemoteForwardConflict,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TunnelState {
    Idle,
    Connecting {
        since: u64,
    },
    Connected {
        since: u64,
    },
    Reconnecting {
        since: u64,
        attempt: u32,
        #[serde(rename = "retryAt")]
        retry_at: u64,
        #[serde(rename = "inFlight")]
        in_flight: bool,
    },
    Failed {
        since: u64,
        reason: TunnelFailure,
        #[serde(rename = "retryAt", skip_serializing_if = "Option::is_none")]
        retry_at: Option<u64>,
        #[serde(rename = "inFlight", skip_serializing_if = "Option::is_none")]
        in_flight: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        retries: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<TunnelFailureDetail>,
    },
}

impl TunnelState {
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Connecting { .. } => "connecting",
            Self::Connected { .. } => "connected",
            Self::Reconnecting { .. } => "reconnecting",
            Self::Failed { .. } => "failed",
        }
    }

    pub const fn is_retry_in_flight(&self) -> bool {
        match self {
            Self::Reconnecting { in_flight, .. } => *in_flight,
            Self::Failed { in_flight, .. } => matches!(*in_flight, Some(true)),
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TunnelEvent {
    Spawn { now: u64 },
    Ready { now: u64 },
    Exit { now: u64, stderr_class: StderrClass },
    Tick { now: u64 },
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TunnelRetryPolicy {
    pub timeout_ms: Option<u64>,
    pub forward_ms: Option<u64>,
    pub auth_ms: Option<u64>,
    pub hostkey_ms: Option<u64>,
    pub max_retry_delay_ms: Option<u64>,
}

impl TunnelRetryPolicy {
    pub const fn base_delay_for(&self, reason: TunnelFailure) -> Option<u64> {
        match reason {
            TunnelFailure::Timeout => self.timeout_ms,
            TunnelFailure::Forward => self.forward_ms,
            TunnelFailure::Auth => self.auth_ms,
            TunnelFailure::Hostkey => self.hostkey_ms,
        }
    }
}

pub const CLIENT_TUNNEL_RETRY_POLICY: TunnelRetryPolicy = TunnelRetryPolicy {
    timeout_ms: Some(60_000),
    forward_ms: Some(60_000),
    auth_ms: Some(5 * 60_000),
    hostkey_ms: None,
    max_retry_delay_ms: Some(5 * 60_000),
};

pub const HOME_TUNNEL_RETRY_POLICY: TunnelRetryPolicy = TunnelRetryPolicy {
    timeout_ms: Some(60_000),
    forward_ms: Some(60_000),
    auth_ms: Some(5 * 60_000),
    hostkey_ms: None,
    max_retry_delay_ms: Some(60_000),
};

pub fn next_delay_ms(attempt: u32, random_unit: f64) -> u64 {
    let exponent = attempt.saturating_sub(1).min(16);
    let base = BASE_DELAY_MS
        .saturating_mul(1u64 << exponent)
        .min(MAX_DELAY_MS);
    let jitter = 0.8 + random_unit.clamp(0.0, 1.0) * 0.4;
    ((base as f64) * jitter).min(MAX_DELAY_MS as f64).round() as u64
}

pub fn failed_retry_delay_ms(
    reason: TunnelFailure,
    retries: u32,
    policy: Option<&TunnelRetryPolicy>,
) -> Option<u64> {
    let policy = policy?;
    let base = policy.base_delay_for(reason)?;
    let cap = base.max(policy.max_retry_delay_ms.unwrap_or(base));
    let shift = retries.min(16);
    Some(base.saturating_mul(1u64 << shift).min(cap))
}

fn failed_tunnel(
    reason: TunnelFailure,
    now: u64,
    policy: Option<&TunnelRetryPolicy>,
    since: u64,
    retries: u32,
    detail: Option<TunnelFailureDetail>,
) -> TunnelState {
    let delay = failed_retry_delay_ms(reason, retries, policy);
    let retries_opt = (retries > 0).then_some(retries);
    match delay {
        None => TunnelState::Failed {
            since,
            reason,
            retry_at: None,
            in_flight: None,
            retries: retries_opt,
            detail,
        },
        Some(ms) => TunnelState::Failed {
            since,
            reason,
            retry_at: Some(now.saturating_add(ms)),
            in_flight: Some(false),
            retries: retries_opt,
            detail,
        },
    }
}

pub fn failed_spawn_tunnel(
    prior: Option<&TunnelState>,
    reason: TunnelFailure,
    now: u64,
    policy: Option<&TunnelRetryPolicy>,
) -> TunnelState {
    match prior {
        Some(TunnelState::Failed {
            since,
            reason: prior_reason,
            retries,
            detail,
            ..
        }) => failed_tunnel(
            *prior_reason,
            now,
            policy,
            *since,
            retries.unwrap_or(0).saturating_add(1),
            *detail,
        ),
        _ => failed_tunnel(reason, now, policy, now, 0, None),
    }
}

const fn failure_of(cls: StderrClass) -> Option<TunnelFailure> {
    match cls {
        StderrClass::Auth => Some(TunnelFailure::Auth),
        StderrClass::Hostkey => Some(TunnelFailure::Hostkey),
        StderrClass::Forward | StderrClass::RemoteForward => Some(TunnelFailure::Forward),
        StderrClass::Network | StderrClass::Unknown => None,
    }
}

const fn detail_of(cls: StderrClass) -> Option<TunnelFailureDetail> {
    match cls {
        StderrClass::RemoteForward => Some(TunnelFailureDetail::RemoteForwardConflict),
        _ => None,
    }
}

pub const fn is_retryable_stderr_class(cls: StderrClass) -> bool {
    matches!(cls, StderrClass::Network | StderrClass::Unknown)
}

pub fn reduce_tunnel(
    state: &TunnelState,
    event: TunnelEvent,
    random_unit: f64,
    policy: Option<&TunnelRetryPolicy>,
) -> TunnelState {
    match event {
        TunnelEvent::Stop => TunnelState::Idle,
        TunnelEvent::Spawn { now } => match state {
            TunnelState::Failed {
                since,
                reason,
                retry_at: Some(retry_at),
                retries,
                detail,
                ..
            } => TunnelState::Failed {
                since: *since,
                reason: *reason,
                retry_at: Some(*retry_at),
                in_flight: Some(true),
                retries: *retries,
                detail: *detail,
            },
            TunnelState::Idle | TunnelState::Failed { .. } => {
                TunnelState::Connecting { since: now }
            }
            TunnelState::Reconnecting {
                since,
                attempt,
                retry_at,
                ..
            } => TunnelState::Reconnecting {
                since: *since,
                attempt: *attempt,
                retry_at: *retry_at,
                in_flight: true,
            },
            TunnelState::Connecting { .. } | TunnelState::Connected { .. } => state.clone(),
        },
        TunnelEvent::Ready { now } => match state {
            TunnelState::Connecting { .. } | TunnelState::Reconnecting { .. } => {
                TunnelState::Connected { since: now }
            }
            TunnelState::Failed {
                in_flight: Some(true),
                ..
            } => TunnelState::Connected { since: now },
            _ => state.clone(),
        },
        TunnelEvent::Exit { now, stderr_class } => match state {
            TunnelState::Idle => TunnelState::Idle,
            TunnelState::Failed {
                since,
                in_flight,
                retries,
                ..
            } => {
                if *in_flight != Some(true) {
                    return state.clone();
                }
                failed_tunnel(
                    failure_of(stderr_class).unwrap_or(TunnelFailure::Timeout),
                    now,
                    policy,
                    *since,
                    retries.unwrap_or(0).saturating_add(1),
                    detail_of(stderr_class),
                )
            }
            TunnelState::Connecting { since }
            | TunnelState::Connected { since }
            | TunnelState::Reconnecting { since, .. } => {
                if let Some(failure) = failure_of(stderr_class) {
                    return failed_tunnel(failure, now, policy, now, 0, detail_of(stderr_class));
                }
                let outage_since = match state {
                    TunnelState::Connecting { .. } | TunnelState::Reconnecting { .. } => *since,
                    _ => now,
                };
                if now.saturating_sub(outage_since) >= FAILED_AFTER_MS {
                    return failed_tunnel(TunnelFailure::Timeout, now, policy, now, 0, None);
                }
                let attempt = match state {
                    TunnelState::Reconnecting { attempt, .. } => attempt.saturating_add(1),
                    _ => 1,
                };
                TunnelState::Reconnecting {
                    since: outage_since,
                    attempt,
                    retry_at: now.saturating_add(next_delay_ms(attempt, random_unit)),
                    in_flight: false,
                }
            }
        },
        TunnelEvent::Tick { now } => match state {
            TunnelState::Connecting { since } | TunnelState::Reconnecting { since, .. }
                if now.saturating_sub(*since) >= FAILED_AFTER_MS =>
            {
                failed_tunnel(TunnelFailure::Timeout, now, policy, now, 0, None)
            }
            _ => state.clone(),
        },
    }
}

pub const fn due_for_spawn(state: &TunnelState, now: u64) -> bool {
    match state {
        TunnelState::Failed {
            retry_at: Some(retry_at),
            in_flight,
            ..
        } => !matches!(*in_flight, Some(true)) && now >= *retry_at,
        TunnelState::Reconnecting {
            in_flight: false,
            retry_at,
            ..
        } => now >= *retry_at,
        _ => false,
    }
}

pub fn classify_ssh_stderr(stderr: &str) -> StderrClass {
    let text = stderr.to_ascii_lowercase();
    if text.contains("host key verification failed")
        || text.contains("remote host identification has changed")
        || text.contains("no ecdsa host key is known")
        || text.contains("no ed25519 host key is known")
        || text.contains("no rsa host key is known")
        || text.contains("host key is known for")
    {
        return StderrClass::Hostkey;
    }
    if text.contains("permission denied") || text.contains("too many authentication failures") {
        return StderrClass::Auth;
    }
    if text.contains("remote port forwarding failed") {
        return StderrClass::RemoteForward;
    }
    if text.contains("port forwarding failed")
        || text.contains("address already in use")
        || text.contains("cannot listen to port")
        || text.contains("could not request local forwarding")
    {
        return StderrClass::Forward;
    }
    if text.contains("connection refused")
        || text.contains("timed out")
        || text.contains("could not resolve")
        || text.contains("network is unreachable")
        || text.contains("connection closed")
        || text.contains("broken pipe")
        || text.contains("connection reset")
        || text.contains("no route to host")
    {
        return StderrClass::Network;
    }
    StderrClass::Unknown
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelCause {
    Auth,
    Hostkey,
    Forward,
    RemoteForwardConflict,
    Timeout,
    Network,
    Unknown,
    SpawnFailed,
    ListenerUnavailable,
}

pub const fn exit_cause(cls: StderrClass) -> TunnelCause {
    match cls {
        StderrClass::Auth => TunnelCause::Auth,
        StderrClass::Hostkey => TunnelCause::Hostkey,
        StderrClass::Forward => TunnelCause::Forward,
        StderrClass::RemoteForward => TunnelCause::RemoteForwardConflict,
        StderrClass::Network => TunnelCause::Network,
        StderrClass::Unknown => TunnelCause::Unknown,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TunnelTransitionRecord {
    pub from: String,
    pub to: String,
    pub at: u64,
    pub cause: Option<TunnelCause>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TunnelFailureRecord {
    pub cause: TunnelCause,
    pub at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelHistory {
    pub attempt: u32,
    pub last_transition: Option<TunnelTransitionRecord>,
    pub last_failure: Option<TunnelFailureRecord>,
}

impl TunnelHistory {
    pub fn record_spawn(&mut self) {
        self.attempt = self.attempt.saturating_add(1);
    }

    pub fn record_failure(&mut self, cause: TunnelCause, at: u64) {
        self.last_failure = Some(TunnelFailureRecord { cause, at });
    }

    pub fn observe(
        &mut self,
        before: &TunnelState,
        after: &TunnelState,
        cause: Option<TunnelCause>,
        at: u64,
    ) {
        let refailed = retry_failed_again(before, after);
        if before.kind_str() == after.kind_str() && !refailed {
            return;
        }
        if matches!(after, TunnelState::Connected { .. } | TunnelState::Idle) {
            self.attempt = 0;
        }
        if let Some(c) = cause
            && matches!(
                after,
                TunnelState::Failed { .. } | TunnelState::Reconnecting { .. }
            )
        {
            self.last_failure = Some(TunnelFailureRecord { cause: c, at });
        }
        self.last_transition = Some(TunnelTransitionRecord {
            from: before.kind_str().to_owned(),
            to: after.kind_str().to_owned(),
            at,
            cause,
        });
    }
}

fn retry_failed_again(before: &TunnelState, after: &TunnelState) -> bool {
    match (before, after) {
        (
            TunnelState::Failed {
                in_flight: before_flight,
                retries: before_retries,
                ..
            },
            TunnelState::Failed {
                in_flight: after_flight,
                retries: after_retries,
                ..
            },
        ) if *after_flight != Some(true) => {
            *before_flight == Some(true) || after_retries.unwrap_or(0) > before_retries.unwrap_or(0)
        }
        _ => false,
    }
}
