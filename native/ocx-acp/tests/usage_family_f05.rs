//! F-05 conversion contract for the provider usage wrappers.

use ocx_acp::{ClaudeRateLimits, CodexRateLimits, QuotaBucket, parse_muse_usage};
use serde_json::{Value, json};

fn bucket<'a>(groups: &'a [ocx_acp::QuotaGroup], id: &str) -> &'a QuotaBucket {
    groups
        .iter()
        .flat_map(|group| &group.buckets)
        .find(|bucket| bucket.id == id)
        .unwrap_or_else(|| panic!("missing bucket {id}: {groups:?}"))
}

fn claude_answer(value: Value, reset: Value) -> Value {
    json!({
        "rate_limits_available": true,
        "rate_limits": {
            "five_hour": { "utilization": value, "resets_at": reset },
            "seven_day": { "utilization": 0, "resets_at": "2099-01-01T00:00:00Z" }
        }
    })
}

#[test]
fn claude_converts_used_percent_and_past_reset_without_defaulting_invalid_values() {
    for (used, remaining) in [(0, 1.0), (50, 0.5), (100, 0.0)] {
        let limits = ClaudeRateLimits::from_answer(
            &claude_answer(json!(used), json!("2099-01-01T00:00:00Z")),
            1_000,
        )
        .unwrap();
        assert_eq!(
            bucket(&limits.groups(), "five_hour").remaining_fraction,
            remaining
        );
    }
    for value in [Value::Null, json!("unknown")] {
        let limits =
            ClaudeRateLimits::from_answer(&claude_answer(value, Value::Null), 1_000).unwrap();
        assert!(
            limits
                .groups()
                .iter()
                .all(|group| { group.buckets.iter().all(|bucket| bucket.id != "five_hour") })
        );
    }
    let limits = ClaudeRateLimits::from_answer(
        &claude_answer(json!(50), json!("2000-01-01T00:00:00Z")),
        1_000,
    )
    .unwrap();
    assert_eq!(
        bucket(&limits.groups(), "five_hour").remaining_at(2_000_000_000_000),
        1.0
    );
}

fn codex_answer(primary: Value, reset: Value) -> Value {
    json!({
        "ordinaryUsageAllowed": true,
        "rateLimits": { "limitId": "codex" },
        "rateLimitsByLimitId": {
            "codex": {
                "limitId": "codex",
                "planType": "pro",
                "primary": { "usedPercent": primary, "resetsAt": reset, "windowDurationMins": 300 },
                "secondary": { "usedPercent": 0, "resetsAt": 4102444800_i64, "windowDurationMins": 10080 }
            }
        }
    })
}

#[test]
fn codex_converts_used_percent_and_rejects_unknown_or_past_reset_safely() {
    for (used, remaining) in [(0, 1.0), (50, 0.5), (100, 0.0)] {
        let mut answer = codex_answer(json!(used), json!(4102444800_i64));
        if used == 100 {
            answer["ordinaryUsageAllowed"] = json!(false);
            answer["rateLimitsByLimitId"]["codex"]["rateLimitReachedType"] =
                json!("rate_limit_reached");
        }
        let limits = CodexRateLimits::from_read(&answer, 1_000).unwrap();
        assert_eq!(
            bucket(&limits.groups(), "primary").remaining_fraction,
            remaining
        );
    }
    assert!(CodexRateLimits::from_read(&json!({ "rateLimits": null }), 1_000).is_none());
    assert!(CodexRateLimits::from_read(&codex_answer(Value::Null, Value::Null), 1_000).is_none());
    assert!(
        CodexRateLimits::from_read(
            &json!({ "rateLimitsByLimitId": { "codex": { "primary": { "usedPercent": "bad" } } } }),
            1_000,
        )
        .is_none()
    );
    let limits = CodexRateLimits::from_read(&codex_answer(json!(50), json!(1)), 1_000).unwrap();
    assert_eq!(bucket(&limits.groups(), "primary").remaining_at(2_000), 1.0);
}

fn muse_answer(used: Value, reset: Value) -> Value {
    json!({
        "observedAtMs": 1_800_000_000_000_u64,
        "tier": "pro",
        "window": { "usedPercent": used, "windowDurationMins": 300, "resetsAtMs": reset },
        "weekly": { "usedPercent": 0, "resetsAtMs": 1_900_000_000_000_u64 }
    })
}

#[test]
fn muse_converts_used_percent_and_rejects_missing_or_past_reset() {
    for (used, remaining) in [(0, 1.0), (50, 0.5), (100, 0.0)] {
        let usage =
            parse_muse_usage(&muse_answer(json!(used), json!(1_900_000_000_000_u64))).unwrap();
        assert_eq!(usage.groups[0].buckets[0].remaining_fraction, remaining);
    }
    assert!(parse_muse_usage(&muse_answer(Value::Null, json!(1_900_000_000_000_u64))).is_none());
    assert!(parse_muse_usage(&muse_answer(json!(50), Value::Null)).is_none());
    let usage = parse_muse_usage(&muse_answer(json!(50), json!(1))).unwrap();
    assert_eq!(usage.groups[0].buckets[0].remaining_at(1_000), 1.0);
}
