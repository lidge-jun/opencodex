// Copy of goat-si/goat@9f94716d7c13f57d13e60858cac709c9449e944a crates/goat2-engine-claude/src/usage/tests.rs (MIT).
use super::*;

fn no_env(_: &str) -> Option<String> {
    None
}

#[test]
fn catalog_windows() {
    assert_eq!(catalog_context_window("claude-opus-5-5"), Some(1_000_000));
    assert_eq!(catalog_context_window("opus"), Some(1_000_000));
    assert_eq!(catalog_context_window("claude-haiku-4-5"), Some(200_000));
    assert_eq!(
        catalog_context_window("claude-sonnet-4-6[1m]"),
        Some(1_000_000)
    );
    assert_eq!(
        catalog_context_window("global.anthropic.claude-sonnet-4-6-20250514-v1:0[1m]"),
        Some(1_000_000)
    );
    assert_eq!(
        catalog_context_window("claude-haiku-4-5@20251001"),
        Some(200_000)
    );
    assert_eq!(catalog_context_window("claude-sonnet-4-6"), None);
    assert_eq!(catalog_context_window("not-a-model"), None);
}

#[test]
fn threshold_needs_a_window_below_the_context() {
    assert_eq!(
        auto_compact_threshold(Some(150_000), Some(200_000)),
        Some(117_000)
    );
    assert_eq!(auto_compact_threshold(Some(200_000), Some(200_000)), None);
    assert_eq!(auto_compact_threshold(None, Some(200_000)), None);
    assert_eq!(auto_compact_threshold(Some(150_000), None), Some(117_000));
}

#[test]
fn auto_compact_window_precedence() {
    let dir = std::env::temp_dir().join(format!("goat2-claude-usage-{}", crate::util::uuid()));
    let cwd = dir.join("project");
    let home = dir.join("home");
    std::fs::create_dir_all(cwd.join(".claude")).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let files = settings_files(cwd.to_str().unwrap(), &home);
    let write = |path: PathBuf, value: Value| std::fs::write(path, value.to_string()).unwrap();
    let launch = Map::new();
    let model = "claude-opus-4-5";

    write(
        home.join("settings.json"),
        serde_json::json!({"autoCompactWindow": 300_000}),
    );
    assert_eq!(
        resolve_auto_compact_window(model, &launch, &files, &no_env),
        Some(300_000)
    );

    write(
        cwd.join(".claude/settings.json"),
        serde_json::json!({"modelSettings": {model: {"autoCompactWindow": 250_000}}}),
    );
    assert_eq!(
        resolve_auto_compact_window(model, &launch, &files, &no_env),
        Some(250_000)
    );
    assert_eq!(
        resolve_auto_compact_window(&format!("{model}[1m]"), &launch, &files, &no_env),
        Some(250_000),
        "the [1m] suffix is not part of the model key"
    );

    write(
        cwd.join(".claude/settings.local.json"),
        serde_json::json!({"modelSettings": {model: {"autoCompactWindow": "auto"}}}),
    );
    assert_eq!(
        resolve_auto_compact_window(model, &launch, &files, &no_env),
        None
    );

    let env =
        |name: &str| (name == "CLAUDE_CODE_AUTO_COMPACT_WINDOW").then(|| "500000".to_string());
    assert_eq!(
        resolve_auto_compact_window(model, &launch, &files, &env),
        Some(500_000)
    );

    let mut settings_env = Map::new();
    settings_env.insert(
        "env".into(),
        serde_json::json!({"DISABLE_AUTO_COMPACT": "1"}),
    );
    assert_eq!(
        resolve_auto_compact_window(model, &settings_env, &files, &env),
        None
    );

    let mut disabled = Map::new();
    disabled.insert("autoCompactEnabled".into(), Value::Bool(false));
    assert_eq!(
        resolve_auto_compact_window(model, &disabled, &files, &env),
        None
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn placeholder_usage_is_skipped_and_iterations_pick_the_last_message() {
    assert!(
        snapshot(
            &UsageSample::Message(serde_json::json!({"output_tokens": 3})),
            None,
            None
        )
        .is_none()
    );
    let usage = serde_json::json!({
        "input_tokens": 9000, "output_tokens": 10,
        "iterations": [
            {"type": "message", "input_tokens": 100, "output_tokens": 5},
            {"type": "advisor", "input_tokens": 7000},
            {"type": "message", "input_tokens": 200, "cache_read_input_tokens": 50, "output_tokens": 7}
        ]
    });
    let snap = snapshot(&UsageSample::Message(usage), Some(200_000), None).unwrap();
    assert_eq!(snap.used_tokens, 257);
    assert_eq!(snap.cached_input_tokens, Some(50));
}

#[test]
fn get_usage_response_maps_standard_scoped_and_spend_windows() {
    let checked_at = "2026-07-18T10:00:00.000Z".to_string();
    let response = serde_json::json!({
        "rate_limits_available": true,
        "rate_limits": {
            "five_hour": { "utilization": 54, "resets_at": "2026-07-18T14:39:00Z" },
            "seven_day": { "utilization": 18.4, "resets_at": "2026-07-24T08:59:00+00:00" },
            "model_scoped": [
                { "display_name": "Ghost", "utilization": null, "resets_at": null },
                { "display_name": "Fable Pro", "utilization": 73, "resets_at": "2026-07-24T08:59:00Z" }
            ],
            "spend": {
                "enabled": true,
                "used": { "amount_minor": 4631, "currency": "USD", "exponent": 2 },
                "limit": { "amount_minor": 50000, "currency": "USD", "exponent": 2 }
            }
        }
    });
    let outcome = claude_usage_response_to_outcome(
        ProviderInstanceId::new("claudeAgent"),
        &response,
        checked_at.clone(),
    );
    let ClaudeUsageProbeOutcome::Snapshot { snapshot, names } = outcome else {
        panic!("expected snapshot");
    };
    assert_eq!(names.overage_included.as_deref(), Some("Fable Pro"));
    assert_eq!(snapshot.status, None);
    assert_eq!(snapshot.checked_at, checked_at);
    assert_eq!(snapshot.windows.len(), 4);

    assert_eq!(snapshot.windows[0].id, "five_hour");
    assert_eq!(snapshot.windows[0].kind, UsageWindowKind::Session);
    assert_eq!(snapshot.windows[0].label, "Session");
    assert_eq!(snapshot.windows[0].used_percent, 54.0);
    assert_eq!(snapshot.windows[0].window_duration_mins, Some(300));
    assert_eq!(
        snapshot.windows[0].resets_at.as_deref(),
        Some("2026-07-18T14:39:00.000Z")
    );

    assert_eq!(snapshot.windows[1].id, "seven_day");
    assert_eq!(snapshot.windows[1].kind, UsageWindowKind::Weekly);
    assert_eq!(snapshot.windows[1].used_percent, 18.4);
    assert_eq!(snapshot.windows[1].window_duration_mins, Some(10080));
    assert_eq!(
        snapshot.windows[1].resets_at.as_deref(),
        Some("2026-07-24T08:59:00.000Z")
    );

    assert_eq!(snapshot.windows[2].id, "seven_day_fable_pro");
    assert_eq!(snapshot.windows[2].kind, UsageWindowKind::Weekly);
    assert_eq!(snapshot.windows[2].label, "Weekly · Fable Pro");
    assert_eq!(snapshot.windows[2].used_percent, 73.0);

    assert_eq!(snapshot.windows[3].id, "monthly_spend");
    assert_eq!(snapshot.windows[3].kind, UsageWindowKind::Monthly);
    assert_eq!(snapshot.windows[3].label, "Monthly spend");
    assert!((snapshot.windows[3].used_percent - 9.262).abs() < 1e-6);

    // Unsupported and missing rate_limits cases.
    let unsupported = claude_usage_response_to_outcome(
        ProviderInstanceId::new("claudeAgent"),
        &serde_json::json!({ "rate_limits_available": false }),
        checked_at.clone(),
    );
    assert_eq!(unsupported, ClaudeUsageProbeOutcome::Unsupported);

    let missing = claude_usage_response_to_outcome(
        ProviderInstanceId::new("claudeAgent"),
        &serde_json::json!({ "rate_limits_available": true }),
        checked_at,
    );
    match missing {
        ClaudeUsageProbeOutcome::Snapshot { snapshot, .. } => {
            assert_eq!(snapshot.status, Some(ProviderUsageStatus::Unavailable));
            assert_eq!(
                snapshot.status_detail.as_deref(),
                Some("Claude usage response omitted rate limits")
            );
            assert!(snapshot.windows.is_empty());
        }
        _ => panic!("expected unavailable snapshot"),
    }
}

#[test]
fn rate_limit_event_scales_fraction_and_merges_windows() {
    let no_names = ClaudeScopedLimitNames::default();
    let w_session = claude_rate_limit_event_to_window(
        &serde_json::json!({
            "status": "allowed",
            "rateLimitType": "five_hour",
            "utilization": 0.425,
            "resetsAt": 1784385540
        }),
        &no_names,
    )
    .expect("five_hour window");
    assert_eq!(w_session.id, "five_hour");
    assert_eq!(w_session.used_percent, 42.5);
    assert_eq!(w_session.window_duration_mins, Some(300));
    assert!(w_session.resets_at.as_deref().unwrap().ends_with('Z'));

    // Unnamed overage bucket is dropped until probed.
    assert!(
        claude_rate_limit_event_to_window(
            &serde_json::json!({
                "rate_limit_type": "seven_day_overage_included",
                "utilization": 0.6
            }),
            &no_names
        )
        .is_none()
    );

    let named = ClaudeScopedLimitNames {
        overage_included: Some("Sonnet".into()),
    };
    let w_overage = claude_rate_limit_event_to_window(
        &serde_json::json!({
            "rate_limit_type": "seven_day_overage_included",
            "utilization": 0.6
        }),
        &named,
    )
    .expect("named overage window");
    assert_eq!(w_overage.id, "seven_day_sonnet");
    assert_eq!(w_overage.label, "Weekly · Sonnet");
    assert_eq!(w_overage.used_percent, 60.0);

    let mut merged = Vec::new();
    merge_usage_window(&mut merged, w_session);
    merge_usage_window(&mut merged, w_overage);
    let w_session_updated = claude_rate_limit_event_to_window(
        &serde_json::json!({
            "rateLimitType": "five_hour",
            "utilization": 0.91
        }),
        &named,
    )
    .unwrap();
    assert_eq!(w_session_updated.resets_at, None);
    let original_resets_at = merged[0].resets_at.clone();
    assert!(original_resets_at.is_some());
    merge_usage_window(&mut merged, w_session_updated);
    assert_eq!(merged.len(), 2);
    assert_eq!(merged[0].id, "five_hour");
    assert_eq!(merged[0].used_percent, 91.0);
    assert_eq!(
        merged[0].resets_at, original_resets_at,
        "sparse rate_limit_event without resetsAt must preserve existing resets_at"
    );
    assert_eq!(merged[1].id, "seven_day_sonnet");

    // Canonical sort order: Session < Weekly (by id) < Monthly < Other.
    let mut out_of_order = Vec::new();
    merge_usage_window(
        &mut out_of_order,
        ProviderUsageWindow {
            id: "monthly_spend".into(),
            kind: UsageWindowKind::Monthly,
            label: "Monthly spend".into(),
            model_ids: None,
            used_percent: 10.0,
            resets_at: None,
            window_duration_mins: None,
            exhausted: None,
            observed_at: None,
        },
    );
    merge_usage_window(
        &mut out_of_order,
        ProviderUsageWindow {
            id: "seven_day_sonnet".into(),
            kind: UsageWindowKind::Weekly,
            label: "Weekly · Sonnet".into(),
            model_ids: None,
            used_percent: 20.0,
            resets_at: None,
            window_duration_mins: Some(WEEKLY_WINDOW_MINS),
            exhausted: None,
            observed_at: None,
        },
    );
    merge_usage_window(
        &mut out_of_order,
        ProviderUsageWindow {
            id: "seven_day".into(),
            kind: UsageWindowKind::Weekly,
            label: "Weekly".into(),
            model_ids: None,
            used_percent: 15.0,
            resets_at: None,
            window_duration_mins: Some(WEEKLY_WINDOW_MINS),
            exhausted: None,
            observed_at: None,
        },
    );
    merge_usage_window(
        &mut out_of_order,
        ProviderUsageWindow {
            id: "five_hour".into(),
            kind: UsageWindowKind::Session,
            label: "Session".into(),
            model_ids: None,
            used_percent: 5.0,
            resets_at: None,
            window_duration_mins: Some(SESSION_WINDOW_MINS),
            exhausted: None,
            observed_at: None,
        },
    );
    let ids: Vec<&str> = out_of_order.iter().map(|w| w.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "five_hour",
            "seven_day",
            "seven_day_sonnet",
            "monthly_spend"
        ]
    );
}

#[test]
fn auto_compact_window_accepts_k_and_m_shorthand_suffixes() {
    let empty_settings = Map::new();
    let resolve = |raw: &str| {
        resolve_auto_compact_window("claude-sonnet-4-5", &empty_settings, &[], &|k| {
            (k == "CLAUDE_CODE_AUTO_COMPACT_WINDOW").then(|| raw.to_owned())
        })
    };
    assert_eq!(resolve("200k"), Some(200_000));
    assert_eq!(resolve("200K"), Some(200_000));
    assert_eq!(resolve("1m"), Some(1_000_000));
    assert_eq!(resolve("1M"), Some(1_000_000));
    assert_eq!(resolve("50k"), None);
    assert_eq!(resolve("0200k"), None);
}
