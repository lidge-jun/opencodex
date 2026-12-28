use super::*;
use serde_json::json;

/// Recorded from agy 1.5.20 on 2026-12-01 (descriptions shortened).
fn recorded() -> Value {
    json!({
        "conversation_id": "", "status": "SUCCESS",
        "response": "Gemini Models\tWeekly Limit Remaining\t62%\t2026-12-04T04:22:19Z\n",
        "duration_seconds": 0, "num_turns": 0,
        "usage": {"input_tokens": 0, "output_tokens": 0, "thinking_tokens": 0, "cache_read_tokens": 0, "total_tokens": 0},
        "command": {"name": "usage", "data": {
            "description": "Within each group, models share a weekly limit and a 5-hour limit.",
            "groups": [
                {"name": "Gemini Models", "description": "Models within this group: Gemini 4 Neon", "buckets": [
                    {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "description": "You have used some of your weekly limit.",
                     "window": "weekly", "remaining_fraction": 0.6200118660926819, "reset_time": "2026-12-04T04:22:19Z"},
                    {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "description": "You have used some of your 5-hour limit.",
                     "window": "5h", "remaining_fraction": 0.8632799983024597, "reset_time": "2026-12-01T06:48:28Z"}]},
                {"name": "Claude and GPT models", "description": "Models within this group: Claude Opus 5.5", "buckets": [
                    {"id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly",
                     "remaining_fraction": 0.3642042875289917, "reset_time": "2026-12-07T02:05:00Z"},
                    {"id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h",
                     "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"}]}
            ]}}
    })
}

#[test]
fn recorded_usage_maps_to_weekly_and_five_hour_windows() {
    let windows = usage_windows(&recorded()).expect("windows");
    let summary: Vec<_> = windows
        .iter()
        .map(|w| {
            (
                w.id.as_str(),
                w.label.as_str(),
                w.kind.clone(),
                w.used_percent.round() as i64,
                w.resets_at.clone(),
                w.window_duration_mins,
            )
        })
        .collect();
    assert_eq!(
        summary,
        [
            (
                "gemini-weekly",
                "Gemini Models · Weekly",
                UsageWindowKind::Weekly,
                38,
                Some("2026-12-04T04:22:19.000Z".to_owned()),
                Some(WEEKLY_WINDOW_MINS)
            ),
            (
                "gemini-5h",
                "Gemini Models · 5-hour",
                UsageWindowKind::Session,
                14,
                Some("2026-12-01T06:48:28.000Z".to_owned()),
                Some(SESSION_WINDOW_MINS)
            ),
            (
                "3p-weekly",
                "Claude and GPT models · Weekly",
                UsageWindowKind::Weekly,
                64,
                Some("2026-12-07T02:05:00.000Z".to_owned()),
                Some(WEEKLY_WINDOW_MINS)
            ),
            // An untouched window's epoch reset is not shown.
            (
                "3p-5h",
                "Claude and GPT models · 5-hour",
                UsageWindowKind::Session,
                0,
                None,
                Some(SESSION_WINDOW_MINS)
            ),
        ]
    );
}

#[test]
fn answers_that_are_not_the_usage_command_are_unavailable() {
    let mut missing_groups = recorded();
    missing_groups["command"]["data"]
        .as_object_mut()
        .unwrap()
        .remove("groups");
    let mut empty_groups = recorded();
    empty_groups["command"]["data"]["groups"] = json!([]);
    let mut model_turn = recorded();
    model_turn["num_turns"] = json!(1);
    model_turn["command"] = Value::Null;
    let mut failed = recorded();
    failed["status"] = json!("ERROR");
    let mut other_command = recorded();
    other_command["command"]["name"] = json!("credits");
    let mut no_buckets = recorded();
    no_buckets["command"]["data"]["groups"] =
        json!([{"name": "Gemini Models", "buckets": [{"id": "x", "window": "weekly"}]}]);
    for (case, output) in [
        ("missing groups", missing_groups),
        ("empty groups", empty_groups),
        ("a model turn ran", model_turn),
        ("failed", failed),
        ("other command", other_command),
        ("bucket without a fraction", no_buckets),
        ("not an object", json!("usage")),
    ] {
        assert_eq!(usage_windows(&output), None, "{case}");
    }
}

#[test]
fn buckets_with_counts_and_no_fraction_are_kept() {
    let used = |mut bucket: Value| {
        let mut output = recorded();
        bucket["id"] = json!("b");
        bucket["name"] = json!("Requests");
        output["command"]["data"]["groups"] = json!([{"name": "G", "buckets": [bucket]}]);
        usage_windows(&output).map(|w| (w[0].used_percent, w[0].label.clone(), w[0].exhausted))
    };
    let window = |percent: f64, label: &str| Some((percent, label.to_owned(), None));
    for (bucket, expected) in [
        (
            json!({"remaining": 12, "limit": 48}),
            window(75.0, "G · Requests (12 of 48 left)"),
        ),
        (
            json!({"remaining": "12", "limit": "48"}),
            window(75.0, "G · Requests (12 of 48 left)"),
        ),
        (
            json!({"remaining": 0, "limit": 48}),
            window(100.0, "G · Requests (0 of 48 left)"),
        ),
        (
            json!({"remaining": 50, "limit": 48}),
            window(0.0, "G · Requests (50 of 48 left)"),
        ),
        (
            json!({"remaining": 0}),
            window(100.0, "G · Requests (0 left)"),
        ),
        (
            json!({"remaining": 7}),
            window(0.0, "G · Requests (7 left)"),
        ),
        (
            json!({"remaining_fraction": 0.5, "remaining": 1, "limit": 48}),
            window(50.0, "G · Requests"),
        ),
        (json!({"remaining": 0, "limit": 0}), None),
        (json!({"remaining": -1, "limit": 48}), None),
        (json!({"limit": 48}), None),
    ] {
        assert_eq!(used(bucket.clone()), expected, "{bucket}");
    }
}

/// agy 1.6.4 names the balance "remaining_credits" (its credits command) and earned resets
/// "banked_resets".
#[test]
fn credits_and_banked_resets_are_read_when_the_answer_has_them() {
    let with = |data: Value| {
        let mut output = recorded();
        for (key, value) in data.as_object().unwrap() {
            output["command"]["data"][key] = value.clone();
        }
        output
    };
    let credits = |has_credits, unlimited, balance: Option<&str>| {
        Some(ProviderCreditsSnapshot {
            has_credits,
            unlimited,
            balance: balance.map(str::to_owned),
        })
    };
    for (data, want) in [
        (json!({}), None),
        (
            json!({"remaining_credits": 1250}),
            credits(true, false, Some("1250")),
        ),
        (
            json!({"remaining_credits": 0}),
            credits(false, false, Some("0")),
        ),
        (
            json!({"credits": {"balance": "$1,250.50"}}),
            credits(true, false, Some("$1,250.50")),
        ),
        (
            json!({"credits": {"remaining_credits": 3, "has_credits": false}}),
            credits(false, false, Some("3")),
        ),
        (
            json!({"credits": {"unlimited": true}}),
            credits(true, true, None),
        ),
        (json!({"credits": 12.5}), credits(true, false, Some("12.5"))),
        (json!({"credits": null, "remaining_credits": "lots"}), None),
        (json!({"credits": {"balance": "NaN"}}), None),
        (json!({"credits": []}), None),
    ] {
        assert_eq!(usage_credits(&with(data.clone())), want, "{data}");
    }

    let resets = with(json!({"banked_resets": [
        {"reset_id": "late", "expire_time": "2026-12-31T00:00:00Z", "remaining_count": 2, "claimable": true},
        {"reset_id": "spent", "expire_time": "2026-12-26T00:00:00Z", "remaining_count": 0},
        {"reset_id": "blocked", "expire_time": "2026-12-26T00:00:00Z", "claimable": false},
        {"reset_id": "soon", "expire_time": "2026-12-27T00:00:00Z"},
        {"reset_id": "open"}
    ]}));
    assert_eq!(
        usage_reset_credits(&resets),
        Some(ProviderResetCredits {
            available_count: 4,
            next_expires_at: Some("2026-12-27T00:00:00.000Z".into()),
            next_credit_id: Some("soon".into()),
        })
    );
    assert_eq!(
        usage_reset_credits(&with(json!({"reset_credits": {
            "available_count": 1, "next_expires_at": "2026-12-27T00:00:00Z"
        }}))),
        Some(ProviderResetCredits {
            available_count: 1,
            next_expires_at: Some("2026-12-27T00:00:00.000Z".into()),
            next_credit_id: None,
        })
    );
    for none in [
        json!({}),
        json!({"banked_resets": []}),
        json!({"banked_resets": "2"}),
        json!({"reset_credits": {"available_count": 0}}),
    ] {
        assert_eq!(usage_reset_credits(&with(none.clone())), None, "{none}");
    }

    // An answer that is not the usage command says nothing about the account.
    let mut turn = with(json!({"remaining_credits": 5, "banked_resets": [{"reset_id": "x"}]}));
    turn["num_turns"] = json!(1);
    assert_eq!(usage_credits(&turn), None);
    assert_eq!(usage_reset_credits(&turn), None);
}
