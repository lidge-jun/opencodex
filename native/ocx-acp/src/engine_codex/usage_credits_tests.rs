// Copy of goat-si/goat@9f94716d7c13f57d13e60858cac709c9449e944a crates/goat2-engine-codex/src/usage_credits_tests.rs (MIT).
//! Paid credits, earned resets and the backend's word on included usage (pinned schema 0.179.0).
use super::*;
use serde_json::json;

const NOW: i64 = 1_900_000_000_000;

fn read(value: Value) -> RateLimitsRead {
    serde_json::from_value(value).unwrap()
}

fn update(value: Value) -> RateLimitSnapshot {
    serde_json::from_value(value).unwrap()
}

fn instance() -> ProviderInstanceId {
    ProviderInstanceId::new("codex")
}

#[test]
fn a_read_carries_credits_and_the_reset_that_expires_first() {
    let got = snapshot_from_read(
        &instance(),
        read(json!({
            "rateLimits": {
                "primary": {"usedPercent": 100.0, "resetsAt": 1_900_003_600},
                "credits": {"hasCredits": true, "unlimited": false, "balance": " 12.50 "},
            },
            "rateLimitResetCredits": {"availableCount": 3, "credits": [
                {"id": "never", "grantedAt": 1, "resetType": "codexRateLimits", "status": "available"},
                {"id": "late", "grantedAt": 1, "resetType": "codexRateLimits", "status": "available", "expiresAt": 1_900_900_000},
                {"id": "soon", "grantedAt": 1, "resetType": "codexRateLimits", "status": "available", "expiresAt": 1_900_100_000},
                {"id": "used", "grantedAt": 1, "resetType": "codexRateLimits", "status": "redeemed", "expiresAt": 1_900_000_001},
            ]},
        })),
        NOW,
    );
    let credits = got.credits.unwrap();
    assert!(credits.spendable());
    assert_eq!(credits.balance.as_deref(), Some("12.50"));
    let resets = got.reset_credits.unwrap();
    assert_eq!(
        (resets.available_count, resets.next_credit_id.as_deref()),
        (3, Some("soon"))
    );
    assert_eq!(
        resets.next_expires_at,
        Some(crate::items::rfc3339_ms(1_900_100_000_000))
    );
    let none = snapshot_from_read(&instance(), read(json!({"rateLimits": {}})), NOW);
    assert_eq!((none.credits, none.reset_credits), (None, None));
}

#[test]
fn depleted_or_capped_credits_cannot_be_spent() {
    for extra in [
        json!({"rateLimitReachedType": "workspace_owner_credits_depleted"}),
        json!({"rateLimitReachedType": "workspace_member_credits_depleted"}),
        json!({"rateLimitReachedType": "workspace_owner_usage_limit_reached"}),
        json!({"rateLimitReachedType": "workspace_member_usage_limit_reached"}),
        json!({"spendControlReached": true}),
    ] {
        let mut value = json!({"credits": {"hasCredits": true, "unlimited": true}});
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert!(!credits(&update(value)).unwrap().spendable(), "{extra}");
    }
    let reached = json!({"credits": {"hasCredits": true, "unlimited": true}, "rateLimitReachedType": "rate_limit_reached"});
    assert!(credits(&update(reached)).unwrap().spendable());
}

#[test]
fn sparse_updates_keep_credits_and_null_clears_them() {
    let first = update(json!({
        "credits": {"hasCredits": true, "unlimited": false, "balance": "5"},
        "spendControlReached": true,
        "rateLimitReachedType": "workspace_owner_credits_depleted",
    }));
    let kept = merge(
        Some(first.clone()),
        update(json!({"primary": {"usedPercent": 1.0}})),
    )
    .unwrap();
    assert_eq!(kept.credits, first.credits);
    // A null spend control is "not known", never "free again".
    let unknown = merge(
        Some(first.clone()),
        update(json!({"spendControlReached": null})),
    )
    .unwrap();
    assert_eq!(unknown.spend_control_reached, Some(Some(true)));
    let cleared = merge(
        Some(first),
        update(json!({"credits": null, "rateLimitReachedType": null})),
    )
    .unwrap();
    assert_eq!(credits(&cleared), None);
}

#[test]
fn a_change_of_credits_alone_is_reported() {
    let mut usage = AccountUsage::default();
    usage.on_update(update(json!({"primary": {"usedPercent": 10.0}, "credits": {"hasCredits": true, "unlimited": false, "balance": "5"}})));
    assert!(usage.changed(&instance(), NOW).is_some());
    assert!(usage.changed(&instance(), NOW + 1).is_none());
    usage.on_update(update(
        json!({"credits": {"hasCredits": false, "unlimited": false, "balance": "0"}}),
    ));
    let next = usage.changed(&instance(), NOW + 2).unwrap();
    assert!(!next.credits.unwrap().has_credits);
}

#[test]
fn the_backends_word_on_included_usage_wins_over_percentages() {
    let of = |allowed: Value, percent: f64| {
        snapshot_from_read(
            &instance(),
            read(json!({"ordinaryUsageAllowed": allowed, "rateLimits": {
                "primary": {"usedPercent": percent}, "secondary": {"usedPercent": 20.0},
            }})),
            NOW,
        )
        .windows
        .iter()
        .map(|w| w.exhausted)
        .collect::<Vec<_>>()
    };
    assert_eq!(of(json!(true), 100.0), [Some(false), None]);
    assert_eq!(of(json!(false), 97.0), [Some(true), None]);
    assert_eq!(of(json!(null), 100.0), [None, None]);
}
