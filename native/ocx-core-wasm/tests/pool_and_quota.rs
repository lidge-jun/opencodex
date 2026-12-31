//! Pool selector, circuit-breaker preflight, and quota parser tests.

use ocx_core_wasm::circuit_breaker::{CircuitBreakerConfig, CircuitBreakerSnapshot, CircuitState};
use ocx_core_wasm::pool::{
    PoolAccount, PoolRequestError, PoolSelectionRequest, QuotaTarget, SelectionReason,
    SelectionStrategy, SkipReason, fail_over_after_429, select_account,
};
use ocx_core_wasm::quota::{
    ModelFamily, QuotaSource, QuotaStatus, QuotaWindow, UsageParseError, classify_usage_failure,
    parse_usage_output,
};
use serde_json::json;

const NOW: u64 = 1_796_000_000_000;

fn account(id: &str, five_hour: f64, weekly: f64) -> PoolAccount {
    serde_json::from_value(json!({
        "id": id,
        "quota": {
            "provider": "antigravity",
            "status": "ok",
            "checkedAtMs": NOW - 1_000,
            "groups": [{
                "family": "gemini",
                "name": "Gemini Models",
                "buckets": [
                    {
                        "id": "gemini-5h",
                        "window": "five_hour",
                        "remainingFraction": five_hour,
                        "resetAtMs": NOW + 5_000
                    },
                    {
                        "id": "gemini-weekly",
                        "window": "weekly",
                        "remainingFraction": weekly,
                        "resetAtMs": NOW + 70_000
                    }
                ]
            }]
        }
    }))
    .unwrap()
}

fn open_circuit(open_until_ms: u64) -> CircuitBreakerSnapshot {
    CircuitBreakerSnapshot {
        state: CircuitState::Open,
        consecutive_failures: 5,
        half_open_successes: 0,
        half_open_in_flight: 0,
        generation: 2,
        opened_at_ms: Some(NOW - 1_000),
        open_until_ms: Some(open_until_ms),
        last_transition_at_ms: Some(NOW - 1_000),
    }
}

#[test]
fn pool_skips_open_circuit_and_combines_retry_deadlines() {
    let mut open_only = account("a-open", 0.9, 0.9);
    open_only.circuit = Some(open_circuit(NOW + 12_000));

    let mut open_and_exhausted = account("b-both", 0.0, 0.5);
    open_and_exhausted.circuit = Some(open_circuit(NOW + 3_000));
    // Exhausted 5h reset is NOW + 5_000 > open_until_ms (NOW + 3_000) -> retryAtMs is NOW + 5_000.

    let mut half_open_saturated = account("c-half-full", 0.8, 0.8);
    half_open_saturated.circuit = Some(CircuitBreakerSnapshot {
        state: CircuitState::HalfOpen,
        consecutive_failures: 5,
        half_open_successes: 0,
        half_open_in_flight: 1,
        generation: 3,
        opened_at_ms: Some(NOW - 35_000),
        open_until_ms: Some(NOW - 5_000),
        last_transition_at_ms: Some(NOW - 1_000),
    });

    let req = PoolSelectionRequest {
        strategy: SelectionStrategy::LeastUsed,
        now_ms: NOW,
        target: QuotaTarget {
            family: ModelFamily::Gemini,
            window: None,
        },
        accounts: vec![open_only, open_and_exhausted, half_open_saturated],
        sticky_account_id: None,
        last_account_id: None,
        pinned_account_id: None,
        conversation_account_id: None,
        attempted_account_ids: vec![],
        max_failovers: 2,
        circuit_config: Some(CircuitBreakerConfig::default()),
    };

    let decision = select_account(&req).unwrap();
    assert_eq!(decision.account_id, None);
    assert_eq!(decision.reason, SelectionReason::NoUsableAccount);
    assert_eq!(decision.retry_at_ms, Some(NOW + 5_000));
    assert_eq!(decision.skipped.len(), 3);
    assert_eq!(decision.skipped[0].reason, SkipReason::CircuitOpen);
    assert_eq!(decision.skipped[0].retry_at_ms, Some(NOW + 12_000));
    assert_eq!(decision.skipped[1].reason, SkipReason::CircuitOpen);
    assert_eq!(decision.skipped[1].retry_at_ms, Some(NOW + 5_000));
    assert_eq!(decision.skipped[2].reason, SkipReason::CircuitOpen);
    assert_eq!(decision.skipped[2].retry_at_ms, None);
}

#[test]
fn expired_open_circuit_becomes_selectable_for_half_open_probe() {
    let mut recovering = account("a", 0.8, 0.8);
    recovering.circuit = Some(open_circuit(NOW));
    let req = PoolSelectionRequest {
        strategy: SelectionStrategy::StickyCache,
        now_ms: NOW,
        target: QuotaTarget {
            family: ModelFamily::Gemini,
            window: None,
        },
        accounts: vec![recovering],
        sticky_account_id: Some("a".to_string()),
        last_account_id: None,
        pinned_account_id: None,
        conversation_account_id: None,
        attempted_account_ids: vec![],
        max_failovers: 2,
        circuit_config: None,
    };
    let decision = select_account(&req).unwrap();
    assert_eq!(decision.account_id.as_deref(), Some("a"));
    assert_eq!(decision.reason, SelectionReason::Sticky);
    assert!(decision.skipped.is_empty());
}

#[test]
fn stored_order_tie_break_and_failover_bounds() {
    // U+1F600 is stored first but sorts after U+FF00 in UTF-8 bytes, so sorting by id would show here.
    let mut req = PoolSelectionRequest {
        strategy: SelectionStrategy::LeastUsed,
        now_ms: NOW,
        target: QuotaTarget {
            family: ModelFamily::Gemini,
            window: None,
        },
        accounts: vec![
            account("\u{1F600}", 0.5, 0.5),
            account("\u{FF00}", 0.5, 0.5),
        ],
        sticky_account_id: None,
        last_account_id: None,
        pinned_account_id: None,
        conversation_account_id: None,
        attempted_account_ids: vec![],
        max_failovers: 1,
        circuit_config: None,
    };
    let first = select_account(&req).unwrap();
    assert_eq!(first.account_id.as_deref(), Some("\u{1F600}"));

    let second = fail_over_after_429(&mut req, "\u{1F600}", NOW + 10_000).unwrap();
    assert_eq!(second.account_id.as_deref(), Some("\u{FF00}"));

    let exhausted = fail_over_after_429(&mut req, "\u{FF00}", NOW + 20_000).unwrap();
    assert_eq!(exhausted.account_id, None);
    assert_eq!(exhausted.reason, SelectionReason::FailoverLimit);
    assert_eq!(exhausted.retry_at_ms, Some(NOW + 10_000));
}

#[test]
fn quota_parser_and_failure_classifier_enforce_strict_contracts() {
    let usage = json!({
        "status": "SUCCESS",
        "num_turns": 0,
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {
                                "id": "gemini-5h",
                                "window": "5h",
                                "remaining_fraction": -0.0,
                                "reset_time": "2026-12-31T23:59:59.5Z"
                            },
                            {
                                "id": "gemini-weekly",
                                "window": "weekly",
                                "remaining_fraction": 1.25,
                                "reset_time": "1970-01-01T00:00:00Z"
                            }
                        ]
                    }
                ]
            }
        }
    })
    .to_string();

    let groups = parse_usage_output(&usage, QuotaSource::AgyPrintUsage).unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].family, ModelFamily::Gemini);
    assert_eq!(groups[0].buckets[0].window, QuotaWindow::FiveHour);
    assert_eq!(
        groups[0].buckets[0].remaining_fraction.to_bits(),
        0.0_f64.to_bits()
    );
    assert_eq!(groups[0].buckets[0].reset_at_ms, Some(1_798_761_599_500));
    assert_eq!(groups[0].buckets[1].remaining_fraction, 1.0);
    assert_eq!(groups[0].buckets[1].reset_at_ms, None);

    let model_turn = json!({
        "status": "SUCCESS",
        "num_turns": 1,
        "command": { "name": "usage", "data": { "groups": [] } }
    })
    .to_string();
    assert_eq!(
        parse_usage_output(&model_turn, QuotaSource::AgyUsageJson),
        Err(UsageParseError::ModelTurn)
    );

    assert_eq!(
        classify_usage_failure("", "Eligibility check failed: PERMISSION_DENIED"),
        QuotaStatus::NotEligible
    );
    assert_eq!(
        classify_usage_failure("", "Please sign in to continue"),
        QuotaStatus::NeedsLogin
    );
    assert_eq!(
        classify_usage_failure("", "407 Proxy Authentication Required"),
        QuotaStatus::Error
    );

    // Invalid circuit config in pool request is rejected cleanly.
    let bad_req = PoolSelectionRequest {
        strategy: SelectionStrategy::LeastUsed,
        now_ms: NOW,
        target: QuotaTarget {
            family: ModelFamily::Gemini,
            window: None,
        },
        accounts: vec![account("a", 0.5, 0.5)],
        sticky_account_id: None,
        last_account_id: None,
        pinned_account_id: None,
        conversation_account_id: None,
        attempted_account_ids: vec![],
        max_failovers: 2,
        circuit_config: Some(CircuitBreakerConfig {
            failure_threshold: 0,
            ..CircuitBreakerConfig::default()
        }),
    };
    assert_eq!(
        select_account(&bad_req),
        Err(PoolRequestError::InvalidCircuitConfig)
    );
}
