//! Circuit breaker state machine tests (`Closed -> Open -> HalfOpen -> Closed`).

use ocx_core_wasm::PersistedCircuitBreakerSnapshot;
use ocx_core_wasm::circuit_breaker::{
    CircuitAdmissionReason, CircuitBreakerConfig, CircuitBreakerError, CircuitBreakerSnapshot,
    CircuitOutcome, CircuitState, evaluate_admission, peek_availability, record_outcome,
};
use ocx_core_wasm::quota::MAX_SAFE_JS_INTEGER;
use serde::Deserialize;
use serde_json::{Value, json};

const NOW: u64 = 1_796_000_000_000;

fn cfg(
    failure_threshold: u32,
    success_threshold: u32,
    open_timeout_ms: u64,
    half_open_max_probes: u32,
) -> CircuitBreakerConfig {
    CircuitBreakerConfig {
        failure_threshold,
        success_threshold,
        open_timeout_ms,
        half_open_max_probes,
    }
}

#[test]
fn closed_to_open_to_half_open_to_closed_lifecycle() {
    let config = cfg(3, 2, 10_000, 1);
    let snap = CircuitBreakerSnapshot::default();
    assert_eq!(snap.state, CircuitState::Closed);
    assert_eq!(snap.generation, 1);

    // 2 failures stay Closed; a success resets consecutive_failures.
    let r1 = record_outcome(&snap, &config, CircuitOutcome::Failure, NOW, Some(1)).unwrap();
    assert_eq!(r1.current_state, CircuitState::Closed);
    assert_eq!(r1.snapshot.consecutive_failures, 1);
    let r2 = record_outcome(
        &r1.snapshot,
        &config,
        CircuitOutcome::Failure,
        NOW + 1,
        Some(1),
    )
    .unwrap();
    assert_eq!(r2.snapshot.consecutive_failures, 2);
    let reset = record_outcome(
        &r2.snapshot,
        &config,
        CircuitOutcome::Success,
        NOW + 2,
        Some(1),
    )
    .unwrap();
    assert_eq!(reset.snapshot.consecutive_failures, 0);

    // 3 consecutive failures trip Closed -> Open.
    let mut cur = reset.snapshot;
    for i in 0..3 {
        let res = record_outcome(
            &cur,
            &config,
            CircuitOutcome::Failure,
            NOW + 100 + i,
            Some(cur.generation),
        )
        .unwrap();
        cur = res.snapshot;
    }
    assert_eq!(cur.state, CircuitState::Open);
    assert_eq!(cur.generation, 2);
    assert_eq!(cur.opened_at_ms, Some(NOW + 102));
    assert_eq!(cur.open_until_ms, Some(NOW + 10_102));

    // Before timeout (and on NTP backward clock jump) admission is rejected with retry_at_ms.
    for ts in [NOW, NOW + 10_101] {
        let adm = evaluate_admission(&cur, &config, ts).unwrap();
        assert!(!adm.allowed);
        assert_eq!(adm.reason, CircuitAdmissionReason::OpenCooldown);
        assert_eq!(adm.retry_at_ms, Some(NOW + 10_102));
    }

    // At open_until_ms, first admission transitions Open -> HalfOpen and reserves a probe.
    let probe1 = evaluate_admission(&cur, &config, NOW + 10_102).unwrap();
    assert!(probe1.allowed);
    assert!(probe1.probe);
    assert_eq!(probe1.reason, CircuitAdmissionReason::HalfOpenProbe);
    assert_eq!(probe1.generation, 3);
    assert_eq!(probe1.snapshot.state, CircuitState::HalfOpen);
    assert_eq!(probe1.snapshot.half_open_in_flight, 1);

    // Concurrent second probe is blocked by half_open_max_probes = 1.
    let blocked = evaluate_admission(&probe1.snapshot, &config, NOW + 10_103).unwrap();
    assert!(!blocked.allowed);
    assert_eq!(blocked.reason, CircuitAdmissionReason::HalfOpenProbeLimit);
    assert_eq!(blocked.retry_at_ms, None);

    // First half-open success stays HalfOpen (success_threshold = 2) and frees slot.
    let s1 = record_outcome(
        &probe1.snapshot,
        &config,
        CircuitOutcome::Success,
        NOW + 10_200,
        Some(3),
    )
    .unwrap();
    assert!(!s1.transitioned);
    assert_eq!(s1.current_state, CircuitState::HalfOpen);
    assert_eq!(s1.snapshot.half_open_in_flight, 0);
    assert_eq!(s1.snapshot.half_open_successes, 1);

    // Double-settling when half_open_in_flight == 0 is ignored as stale.
    let dup = record_outcome(
        &s1.snapshot,
        &config,
        CircuitOutcome::Success,
        NOW + 10_210,
        Some(3),
    )
    .unwrap();
    assert!(dup.stale);
    assert!(!dup.transitioned);
    assert_eq!(dup.snapshot, s1.snapshot);

    // Second probe admitted and succeeds -> HalfOpen -> Closed.
    let probe2 = evaluate_admission(&s1.snapshot, &config, NOW + 10_250).unwrap();
    assert!(probe2.allowed);
    let s2 = record_outcome(
        &probe2.snapshot,
        &config,
        CircuitOutcome::Success,
        NOW + 10_300,
        Some(probe2.generation),
    )
    .unwrap();
    assert!(s2.transitioned);
    assert_eq!(s2.current_state, CircuitState::Closed);
    assert_eq!(s2.snapshot.generation, 4);
    assert_eq!(s2.snapshot.consecutive_failures, 0);
    assert_eq!(s2.snapshot.open_until_ms, None);
}

#[test]
fn single_half_open_failure_immediately_reopens_and_stale_generations_are_ignored() {
    let config = cfg(1, 2, 5_000, 2);
    let opened = record_outcome(
        &CircuitBreakerSnapshot::default(),
        &config,
        CircuitOutcome::Failure,
        NOW,
        Some(1),
    )
    .unwrap();
    assert_eq!(opened.current_state, CircuitState::Open);
    assert_eq!(opened.snapshot.generation, 2);

    // Stale completion from generation 1 does not mutate Open circuit.
    let stale = record_outcome(
        &opened.snapshot,
        &config,
        CircuitOutcome::Success,
        NOW + 10,
        Some(1),
    )
    .unwrap();
    assert!(stale.stale);
    assert!(!stale.transitioned);
    assert_eq!(stale.snapshot, opened.snapshot);

    // Enter HalfOpen (gen 3), admit 2 probes, cancel one, fail the other -> Open (gen 4).
    let p1 = evaluate_admission(&opened.snapshot, &config, NOW + 5_000).unwrap();
    let p2 = evaluate_admission(&p1.snapshot, &config, NOW + 5_001).unwrap();
    assert_eq!(p2.snapshot.half_open_in_flight, 2);

    let cancelled = record_outcome(
        &p2.snapshot,
        &config,
        CircuitOutcome::ProbeCancelled,
        NOW + 5_002,
        Some(3),
    )
    .unwrap();
    assert!(!cancelled.transitioned);
    assert_eq!(cancelled.snapshot.half_open_in_flight, 1);

    let failed = record_outcome(
        &cancelled.snapshot,
        &config,
        CircuitOutcome::Failure,
        NOW + 5_003,
        Some(3),
    )
    .unwrap();
    assert!(failed.transitioned);
    assert_eq!(failed.current_state, CircuitState::Open);
    assert_eq!(failed.snapshot.generation, 4);
    assert_eq!(failed.snapshot.open_until_ms, Some(NOW + 10_003));
}

#[test]
fn invalid_configs_and_unsafe_integers_are_rejected() {
    let snap = CircuitBreakerSnapshot::default();
    assert_eq!(
        evaluate_admission(&snap, &cfg(0, 1, 1000, 1), NOW),
        Err(CircuitBreakerError::InvalidFailureThreshold)
    );
    assert_eq!(
        evaluate_admission(&snap, &cfg(1, 0, 1000, 1), NOW),
        Err(CircuitBreakerError::InvalidSuccessThreshold)
    );
    assert_eq!(
        evaluate_admission(&snap, &cfg(1, 1, 0, 1), NOW),
        Err(CircuitBreakerError::InvalidOpenTimeoutMs)
    );
    assert_eq!(
        evaluate_admission(&snap, &cfg(1, 1, 1000, 0), NOW),
        Err(CircuitBreakerError::InvalidHalfOpenMaxProbes)
    );
    assert_eq!(
        peek_availability(&snap, &cfg(1, 1, 1000, 1), MAX_SAFE_JS_INTEGER + 1),
        Err(CircuitBreakerError::UnsafeInteger)
    );
}

/// The snapshot shape earlier builds deserialized, kept to show what they did with a new field.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct StrictSnapshot {
    state: CircuitState,
    consecutive_failures: u32,
    half_open_successes: u32,
    half_open_in_flight: u32,
    generation: u64,
    opened_at_ms: Option<u64>,
    open_until_ms: Option<u64>,
    last_transition_at_ms: Option<u64>,
}

fn open_snapshot_json() -> Value {
    json!({
        "state": "open",
        "consecutiveFailures": 5,
        "halfOpenSuccesses": 0,
        "halfOpenInFlight": 0,
        "generation": 2,
        "openedAtMs": NOW,
        "openUntilMs": NOW + 30_000,
        "lastTransitionAtMs": NOW,
    })
}

#[test]
fn snapshot_from_a_newer_build_loads_and_still_blocks() {
    let known = open_snapshot_json();
    serde_json::from_value::<StrictSnapshot>(known.clone()).expect("known fields only");

    let mut newer = known.clone();
    newer["ewmaLatencyMs"] = json!(12.5);
    newer["regions"] = json!({ "us": ["a", null] });
    let error = serde_json::from_value::<StrictSnapshot>(newer.clone()).unwrap_err();
    assert!(error.to_string().contains("unknown field"), "{error}");

    let snapshot: CircuitBreakerSnapshot = serde_json::from_value(newer).unwrap();
    assert_eq!(
        snapshot,
        serde_json::from_value::<CircuitBreakerSnapshot>(known).unwrap()
    );
    let blocked = evaluate_admission(&snapshot, &CircuitBreakerConfig::default(), NOW + 1).unwrap();
    assert_eq!(blocked.reason, CircuitAdmissionReason::OpenCooldown);
}

#[test]
fn known_snapshot_fields_and_the_config_stay_strict() {
    for (field, bad) in [
        ("state", json!("quarter_open")),
        ("consecutiveFailures", json!("5")),
        ("halfOpenSuccesses", json!(-1)),
        ("halfOpenInFlight", json!(1.5)),
        ("generation", json!(null)),
        ("openUntilMs", json!("soon")),
    ] {
        let mut value = open_snapshot_json();
        value["fromTheFuture"] = json!(true);
        value[field] = bad;
        assert!(
            serde_json::from_value::<CircuitBreakerSnapshot>(value).is_err(),
            "{field} must stay validated"
        );
    }
    let mut zero_generation = open_snapshot_json();
    zero_generation["generation"] = json!(0);
    let snapshot: CircuitBreakerSnapshot = serde_json::from_value(zero_generation).unwrap();
    assert_eq!(snapshot.validate(), Err(CircuitBreakerError::UnsafeInteger));

    assert!(serde_json::from_value::<CircuitBreakerConfig>(json!({ "fromTheFuture": 1 })).is_err());
}

#[test]
fn persisted_snapshot_never_carries_the_probe_count() {
    let config = cfg(1, 2, 5_000, 1);
    let opened = record_outcome(
        &CircuitBreakerSnapshot::default(),
        &config,
        CircuitOutcome::Failure,
        NOW,
        None,
    )
    .unwrap();
    let probing = evaluate_admission(&opened.snapshot, &config, NOW + 5_000)
        .unwrap()
        .snapshot;
    assert_eq!(probing.half_open_in_flight, 1);

    // Written verbatim, a probe that died with its process keeps the only slot forever.
    let verbatim: CircuitBreakerSnapshot =
        serde_json::from_str(&serde_json::to_string(&probing).unwrap()).unwrap();
    let wedged = evaluate_admission(&verbatim, &config, NOW + 86_400_000).unwrap();
    assert_eq!(wedged.reason, CircuitAdmissionReason::HalfOpenProbeLimit);

    let mut stored = serde_json::to_value(PersistedCircuitBreakerSnapshot::from(&probing)).unwrap();
    assert_eq!(stored.get("halfOpenInFlight"), None);

    // A file an earlier build wrote with the count, or a newer build extended, restores the same.
    let restored = |value: Value| -> CircuitBreakerSnapshot {
        serde_json::from_value::<PersistedCircuitBreakerSnapshot>(value)
            .unwrap()
            .into()
    };
    let expected = CircuitBreakerSnapshot {
        half_open_in_flight: 0,
        ..probing.clone()
    };
    assert_eq!(restored(stored.clone()), expected);
    stored["halfOpenInFlight"] = json!(1);
    stored["fromTheFuture"] = json!([1]);
    assert_eq!(restored(stored), expected);

    let retried = evaluate_admission(&expected, &config, NOW + 5_001).unwrap();
    assert_eq!(retried.reason, CircuitAdmissionReason::HalfOpenProbe);
    assert_eq!(retried.snapshot.half_open_in_flight, 1);
}
