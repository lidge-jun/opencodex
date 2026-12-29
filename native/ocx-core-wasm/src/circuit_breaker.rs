//! Pure sans-IO Circuit Breaker (`Closed -> Open -> Half-Open`, cc-switch pattern).
//!
//! No I/O, wall-clock, or randomness: callers supply `now_ms`, hold the returned
//! [`CircuitBreakerSnapshot`] between calls, and store it only as a
//! [`PersistedCircuitBreakerSnapshot`]. Equal inputs always produce equal transitions.
//!
//! Safety properties:
//! - Rejects degenerate configs (`0` thresholds, timeout, or half-open probe caps).
//! - Uses saturating timestamp addition clamped to [`MAX_SAFE_JS_INTEGER`].
//! - Handles NTP backward clock jumps (`now_ms < open_until_ms` stays `Open`).
//! - Caps concurrent half-open probes (`half_open_in_flight < half_open_max_probes`).
//! - Fences stale completions via monotonic `generation` numbers.
//! - Re-opens immediately on any single failure in `HalfOpen`.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::quota::MAX_SAFE_JS_INTEGER;

pub const DEFAULT_FAILURE_THRESHOLD: u32 = 5;
pub const DEFAULT_SUCCESS_THRESHOLD: u32 = 2;
pub const DEFAULT_OPEN_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_HALF_OPEN_MAX_PROBES: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CircuitState {
    #[default]
    Closed,
    Open,
    HalfOpen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CircuitBreakerConfig {
    #[serde(default = "default_failure_threshold")]
    pub failure_threshold: u32,
    #[serde(default = "default_success_threshold")]
    pub success_threshold: u32,
    #[serde(default = "default_open_timeout_ms")]
    pub open_timeout_ms: u64,
    #[serde(default = "default_half_open_max_probes")]
    pub half_open_max_probes: u32,
}

fn default_failure_threshold() -> u32 {
    DEFAULT_FAILURE_THRESHOLD
}
fn default_success_threshold() -> u32 {
    DEFAULT_SUCCESS_THRESHOLD
}
fn default_open_timeout_ms() -> u64 {
    DEFAULT_OPEN_TIMEOUT_MS
}
fn default_half_open_max_probes() -> u32 {
    DEFAULT_HALF_OPEN_MAX_PROBES
}

impl Default for CircuitBreakerConfig {
    fn default() -> Self {
        Self {
            failure_threshold: DEFAULT_FAILURE_THRESHOLD,
            success_threshold: DEFAULT_SUCCESS_THRESHOLD,
            open_timeout_ms: DEFAULT_OPEN_TIMEOUT_MS,
            half_open_max_probes: DEFAULT_HALF_OPEN_MAX_PROBES,
        }
    }
}

impl CircuitBreakerConfig {
    pub fn validate(&self) -> Result<(), CircuitBreakerError> {
        if self.failure_threshold == 0 {
            return Err(CircuitBreakerError::InvalidFailureThreshold);
        }
        if self.success_threshold == 0 {
            return Err(CircuitBreakerError::InvalidSuccessThreshold);
        }
        if self.open_timeout_ms == 0 || self.open_timeout_ms > MAX_SAFE_JS_INTEGER {
            return Err(CircuitBreakerError::InvalidOpenTimeoutMs);
        }
        if self.half_open_max_probes == 0 {
            return Err(CircuitBreakerError::InvalidHalfOpenMaxProbes);
        }
        Ok(())
    }
}

/// Working state of one circuit breaker instance, passed back on every call.
///
/// Unknown fields are ignored so a snapshot from a newer build still loads. Known fields keep their
/// types and [`CircuitBreakerSnapshot::validate`] keeps their bounds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CircuitBreakerSnapshot {
    #[serde(default)]
    pub state: CircuitState,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default)]
    pub half_open_successes: u32,
    /// Probes this process is waiting on. The JSON ABI is stateless, so the count travels with the
    /// working snapshot, but it must not be stored: see [`PersistedCircuitBreakerSnapshot`].
    #[serde(default)]
    pub half_open_in_flight: u32,
    #[serde(default = "default_generation")]
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_until_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_transition_at_ms: Option<u64>,
}

fn default_generation() -> u64 {
    1
}

impl Default for CircuitBreakerSnapshot {
    fn default() -> Self {
        Self {
            state: CircuitState::Closed,
            consecutive_failures: 0,
            half_open_successes: 0,
            half_open_in_flight: 0,
            generation: 1,
            opened_at_ms: None,
            open_until_ms: None,
            last_transition_at_ms: None,
        }
    }
}

impl CircuitBreakerSnapshot {
    pub fn validate(&self) -> Result<(), CircuitBreakerError> {
        if self.generation == 0 || self.generation > MAX_SAFE_JS_INTEGER {
            return Err(CircuitBreakerError::UnsafeInteger);
        }
        for ts in [
            self.opened_at_ms,
            self.open_until_ms,
            self.last_transition_at_ms,
        ]
        .into_iter()
        .flatten()
        {
            if ts > MAX_SAFE_JS_INTEGER {
                return Err(CircuitBreakerError::UnsafeInteger);
            }
        }
        Ok(())
    }
}

/// The form of a [`CircuitBreakerSnapshot`] that may be written to disk.
///
/// It has no probe count. A probe dies with the process that sent it, so a stored count would keep
/// its slot forever and leave a half-open breaker refusing every later probe. Restoring starts at
/// zero, including from a file that still carries the count.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedCircuitBreakerSnapshot {
    #[serde(default)]
    pub state: CircuitState,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default)]
    pub half_open_successes: u32,
    #[serde(default = "default_generation")]
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_until_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_transition_at_ms: Option<u64>,
}

impl From<&CircuitBreakerSnapshot> for PersistedCircuitBreakerSnapshot {
    fn from(snapshot: &CircuitBreakerSnapshot) -> Self {
        // Destructured without `..` so a new working field has to be classified here.
        let CircuitBreakerSnapshot {
            state,
            consecutive_failures,
            half_open_successes,
            half_open_in_flight: _,
            generation,
            opened_at_ms,
            open_until_ms,
            last_transition_at_ms,
        } = *snapshot;
        Self {
            state,
            consecutive_failures,
            half_open_successes,
            generation,
            opened_at_ms,
            open_until_ms,
            last_transition_at_ms,
        }
    }
}

impl From<PersistedCircuitBreakerSnapshot> for CircuitBreakerSnapshot {
    fn from(stored: PersistedCircuitBreakerSnapshot) -> Self {
        Self {
            state: stored.state,
            consecutive_failures: stored.consecutive_failures,
            half_open_successes: stored.half_open_successes,
            half_open_in_flight: 0,
            generation: stored.generation,
            opened_at_ms: stored.opened_at_ms,
            open_until_ms: stored.open_until_ms,
            last_transition_at_ms: stored.last_transition_at_ms,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CircuitOutcome {
    Success,
    Failure,
    ProbeCancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CircuitAdmissionReason {
    Closed,
    HalfOpenProbe,
    OpenCooldown,
    HalfOpenProbeLimit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CircuitAdmissionDecision {
    pub allowed: bool,
    pub probe: bool,
    pub reason: CircuitAdmissionReason,
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<u64>,
    pub snapshot: CircuitBreakerSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CircuitTransitionResult {
    pub transitioned: bool,
    pub stale: bool,
    pub previous_state: CircuitState,
    pub current_state: CircuitState,
    pub snapshot: CircuitBreakerSnapshot,
}

/// Read-only availability view used by pool preflight without mutating probe counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CircuitAvailability {
    pub available: bool,
    pub effective_state: CircuitState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CircuitBreakerError {
    InvalidFailureThreshold,
    InvalidSuccessThreshold,
    InvalidOpenTimeoutMs,
    InvalidHalfOpenMaxProbes,
    UnsafeInteger,
}

impl fmt::Display for CircuitBreakerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidFailureThreshold => "failureThreshold must be >= 1",
            Self::InvalidSuccessThreshold => "successThreshold must be >= 1",
            Self::InvalidOpenTimeoutMs => "openTimeoutMs must be in 1..=MAX_SAFE_INTEGER",
            Self::InvalidHalfOpenMaxProbes => "halfOpenMaxProbes must be >= 1",
            Self::UnsafeInteger => "timestamp or generation exceeds JavaScript MAX_SAFE_INTEGER",
        })
    }
}

impl std::error::Error for CircuitBreakerError {}

fn next_generation(current: u64) -> u64 {
    if current >= MAX_SAFE_JS_INTEGER {
        1
    } else {
        current + 1
    }
}

fn bounded_add_ms(now_ms: u64, delta_ms: u64) -> u64 {
    now_ms.saturating_add(delta_ms).min(MAX_SAFE_JS_INTEGER)
}

fn validate_inputs(
    snapshot: &CircuitBreakerSnapshot,
    config: &CircuitBreakerConfig,
    now_ms: u64,
) -> Result<(), CircuitBreakerError> {
    config.validate()?;
    snapshot.validate()?;
    if now_ms > MAX_SAFE_JS_INTEGER {
        return Err(CircuitBreakerError::UnsafeInteger);
    }
    Ok(())
}

/// Pure read-only check of whether a breaker can currently admit a request or probe.
pub fn peek_availability(
    snapshot: &CircuitBreakerSnapshot,
    config: &CircuitBreakerConfig,
    now_ms: u64,
) -> Result<CircuitAvailability, CircuitBreakerError> {
    validate_inputs(snapshot, config, now_ms)?;
    Ok(match snapshot.state {
        CircuitState::Closed => CircuitAvailability {
            available: true,
            effective_state: CircuitState::Closed,
            retry_at_ms: None,
        },
        CircuitState::Open => {
            if snapshot.open_until_ms.is_none_or(|until| now_ms >= until) {
                CircuitAvailability {
                    available: true,
                    effective_state: CircuitState::HalfOpen,
                    retry_at_ms: None,
                }
            } else {
                CircuitAvailability {
                    available: false,
                    effective_state: CircuitState::Open,
                    retry_at_ms: snapshot.open_until_ms,
                }
            }
        }
        CircuitState::HalfOpen => {
            if snapshot.half_open_in_flight < config.half_open_max_probes {
                CircuitAvailability {
                    available: true,
                    effective_state: CircuitState::HalfOpen,
                    retry_at_ms: None,
                }
            } else {
                CircuitAvailability {
                    available: false,
                    effective_state: CircuitState::HalfOpen,
                    retry_at_ms: None,
                }
            }
        }
    })
}

/// Admit or reject one dispatch attempt, advancing `Open -> HalfOpen` and reserving a
/// half-open probe slot when permitted.
pub fn evaluate_admission(
    snapshot: &CircuitBreakerSnapshot,
    config: &CircuitBreakerConfig,
    now_ms: u64,
) -> Result<CircuitAdmissionDecision, CircuitBreakerError> {
    validate_inputs(snapshot, config, now_ms)?;
    let mut next = snapshot.clone();
    match snapshot.state {
        CircuitState::Closed => Ok(CircuitAdmissionDecision {
            allowed: true,
            probe: false,
            reason: CircuitAdmissionReason::Closed,
            generation: next.generation,
            retry_at_ms: None,
            snapshot: next,
        }),
        CircuitState::Open => {
            if snapshot.open_until_ms.is_none_or(|until| now_ms >= until) {
                next.state = CircuitState::HalfOpen;
                next.generation = next_generation(next.generation);
                next.half_open_successes = 0;
                next.half_open_in_flight = 1;
                next.last_transition_at_ms = Some(now_ms);
                Ok(CircuitAdmissionDecision {
                    allowed: true,
                    probe: true,
                    reason: CircuitAdmissionReason::HalfOpenProbe,
                    generation: next.generation,
                    retry_at_ms: None,
                    snapshot: next,
                })
            } else {
                Ok(CircuitAdmissionDecision {
                    allowed: false,
                    probe: false,
                    reason: CircuitAdmissionReason::OpenCooldown,
                    generation: next.generation,
                    retry_at_ms: snapshot.open_until_ms,
                    snapshot: next,
                })
            }
        }
        CircuitState::HalfOpen => {
            if next.half_open_in_flight < config.half_open_max_probes {
                next.half_open_in_flight += 1;
                Ok(CircuitAdmissionDecision {
                    allowed: true,
                    probe: true,
                    reason: CircuitAdmissionReason::HalfOpenProbe,
                    generation: next.generation,
                    retry_at_ms: None,
                    snapshot: next,
                })
            } else {
                Ok(CircuitAdmissionDecision {
                    allowed: false,
                    probe: false,
                    reason: CircuitAdmissionReason::HalfOpenProbeLimit,
                    generation: next.generation,
                    retry_at_ms: None,
                    snapshot: next,
                })
            }
        }
    }
}

/// Settle a request outcome against the circuit breaker, ignoring stale generations.
pub fn record_outcome(
    snapshot: &CircuitBreakerSnapshot,
    config: &CircuitBreakerConfig,
    outcome: CircuitOutcome,
    now_ms: u64,
    generation: Option<u64>,
) -> Result<CircuitTransitionResult, CircuitBreakerError> {
    validate_inputs(snapshot, config, now_ms)?;
    if let Some(gen_id) = generation {
        if gen_id == 0 || gen_id > MAX_SAFE_JS_INTEGER {
            return Err(CircuitBreakerError::UnsafeInteger);
        }
        if gen_id != snapshot.generation {
            return Ok(CircuitTransitionResult {
                transitioned: false,
                stale: true,
                previous_state: snapshot.state,
                current_state: snapshot.state,
                snapshot: snapshot.clone(),
            });
        }
    }

    let previous_state = snapshot.state;
    if previous_state == CircuitState::HalfOpen && snapshot.half_open_in_flight == 0 {
        return Ok(CircuitTransitionResult {
            transitioned: false,
            stale: true,
            previous_state,
            current_state: previous_state,
            snapshot: snapshot.clone(),
        });
    }
    let mut next = snapshot.clone();
    match (previous_state, outcome) {
        (CircuitState::Closed, CircuitOutcome::Success) => {
            next.consecutive_failures = 0;
        }
        (CircuitState::Closed, CircuitOutcome::Failure) => {
            next.consecutive_failures = next.consecutive_failures.saturating_add(1);
            if next.consecutive_failures >= config.failure_threshold {
                open_circuit(&mut next, config, now_ms);
            }
        }
        (CircuitState::Closed, CircuitOutcome::ProbeCancelled) => {}
        (CircuitState::HalfOpen, CircuitOutcome::Success) => {
            next.half_open_in_flight = next.half_open_in_flight.saturating_sub(1);
            next.half_open_successes = next.half_open_successes.saturating_add(1);
            if next.half_open_successes >= config.success_threshold {
                next.state = CircuitState::Closed;
                next.generation = next_generation(next.generation);
                next.consecutive_failures = 0;
                next.half_open_successes = 0;
                next.half_open_in_flight = 0;
                next.opened_at_ms = None;
                next.open_until_ms = None;
                next.last_transition_at_ms = Some(now_ms);
            }
        }
        (CircuitState::HalfOpen, CircuitOutcome::Failure) => {
            next.half_open_in_flight = next.half_open_in_flight.saturating_sub(1);
            open_circuit(&mut next, config, now_ms);
        }
        (CircuitState::HalfOpen, CircuitOutcome::ProbeCancelled) => {
            next.half_open_in_flight = next.half_open_in_flight.saturating_sub(1);
        }
        (CircuitState::Open, _) => {}
    }

    Ok(CircuitTransitionResult {
        transitioned: next.state != previous_state,
        stale: false,
        previous_state,
        current_state: next.state,
        snapshot: next,
    })
}

fn open_circuit(next: &mut CircuitBreakerSnapshot, config: &CircuitBreakerConfig, now_ms: u64) {
    next.state = CircuitState::Open;
    next.generation = next_generation(next.generation);
    next.half_open_successes = 0;
    next.half_open_in_flight = 0;
    next.opened_at_ms = Some(now_ms);
    next.open_until_ms = Some(bounded_add_ms(now_ms, config.open_timeout_ms));
    next.last_transition_at_ms = Some(now_ms);
}
