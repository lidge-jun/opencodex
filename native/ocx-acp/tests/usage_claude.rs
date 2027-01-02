#![cfg(unix)]
//! Claude plan limits: the pure parsers, and the probe against a scripted CLI.

mod common;
#[path = "common/scripted_cli.rs"]
mod scripted_cli;

use std::time::{Duration, Instant};

use ocx_acp::{
    ClaudeRateLimits, ClaudeUsageError, ClaudeUsageProbe, ModelFamily, PoolAccount,
    PoolSelectionRequest, QuotaBucket, QuotaSource, QuotaStatus, QuotaTarget, QuotaWindow,
    SelectionReason, SkipReason, UnifiedAccountQuota, select_account,
};
use scripted_cli::{ScriptedCli, say};
use serde_json::{Value, json};

fn usage() -> Value {
    serde_json::from_str(include_str!("fixtures/claude_usage.json")).unwrap()
}

fn parse(answer: &Value) -> Result<ClaudeRateLimits, ClaudeUsageError> {
    ClaudeRateLimits::from_answer(answer, 1_000)
}

fn quota(limits: &ClaudeRateLimits) -> UnifiedAccountQuota {
    UnifiedAccountQuota {
        provider: "claude".to_string(),
        status: QuotaStatus::Ok,
        source: Some(QuotaSource::ClaudeGetUsage),
        checked_at_ms: 1_000,
        groups: limits.groups(),
        refused: None,
        detail: None,
        stale: false,
    }
}

fn bucket<'a>(quota: &'a UnifiedAccountQuota, id: &str) -> &'a QuotaBucket {
    quota
        .groups
        .iter()
        .flat_map(|group| &group.buckets)
        .find(|bucket| bucket.id == id)
        .unwrap_or_else(|| panic!("no bucket {id} in {quota:?}"))
}

fn select(quota: UnifiedAccountQuota, family: ModelFamily) -> ocx_acp::PoolSelectionDecision {
    let now_ms = match quota.status {
        QuotaStatus::NeedsLogin | QuotaStatus::NotEligible => quota.checked_at_ms,
        _ => 1_796_100_000_000,
    };
    select_account(&PoolSelectionRequest {
        strategy: Default::default(),
        now_ms,
        target: QuotaTarget {
            family,
            window: None,
        },
        accounts: vec![
            PoolAccount {
                id: "a".to_string(),
                quota: Some(quota),
                cooldown_until_ms: None,
                circuit: None,
            },
            PoolAccount {
                id: "b".to_string(),
                quota: None,
                cooldown_until_ms: None,
                circuit: None,
            },
        ],
        sticky_account_id: Some("a".to_string()),
        last_account_id: None,
        pinned_account_id: None,
        conversation_account_id: None,
        attempted_account_ids: Vec::new(),
        max_failovers: 2,
        circuit_config: None,
    })
    .unwrap()
}

#[test]
fn plan_model_and_spend_limits_are_told_apart() {
    let quota = quota(&parse(&usage()).unwrap());
    let summary: Vec<_> = quota
        .groups
        .iter()
        .map(|group| {
            (
                group.name.as_str(),
                group.informational,
                group.buckets.len(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        [
            ("Claude plan", false, 2),
            ("Claude model limits", true, 1),
            ("Claude extra usage", true, 1)
        ]
    );
    let session = bucket(&quota, "five_hour");
    assert_eq!(session.window, QuotaWindow::FiveHour);
    assert_eq!(session.remaining_fraction, 0.625, "the precise value wins");
    assert_eq!(session.reset_at_ms, Some(1_796_137_200_123));
    let weekly = bucket(&quota, "seven_day");
    assert_eq!(weekly.window, QuotaWindow::Weekly);
    assert_eq!(weekly.reset_at_ms, Some(1_796_428_800_000));
    assert_eq!(bucket(&quota, "seven_day_opus_5_6").remaining_fraction, 0.0);
    assert_eq!(bucket(&quota, "monthly_spend").remaining_fraction, 0.75);
}

#[test]
fn a_used_up_model_or_spend_limit_does_not_exclude_the_account() {
    let mut answer = usage();
    answer["rate_limits"]["spend"]["used"]["amount_minor"] = json!(10_000);
    let open = quota(&parse(&answer).unwrap());
    assert_eq!(bucket(&open, "monthly_spend").remaining_fraction, 0.0);
    for family in [ModelFamily::ClaudeGpt, ModelFamily::Other] {
        let decision = select(open.clone(), family);
        assert_eq!(decision.account_id.as_deref(), Some("a"), "{family:?}");
    }

    answer["rate_limits"]["seven_day"]["utilization"] = json!(100);
    let spent = quota(&parse(&answer).unwrap());
    let decision = select(spent, ModelFamily::ClaudeGpt);
    assert_eq!(decision.account_id.as_deref(), Some("b"));
    assert_eq!(decision.reason, SelectionReason::NextInOrder);
    assert_eq!(decision.skipped[0].account_id, "a");
    assert_eq!(decision.skipped[0].reason, SkipReason::QuotaExhausted);
    assert_eq!(decision.skipped[0].retry_at_ms, Some(1_796_428_800_000));
}

#[test]
fn answers_without_limits_say_why() {
    for (answer, error) in [
        (json!({}), ClaudeUsageError::NotUsage),
        (json!("text"), ClaudeUsageError::NotUsage),
        (
            json!({ "rate_limits_available": false, "rate_limits": null }),
            ClaudeUsageError::NoPlan,
        ),
        (
            json!({ "rate_limits_available": true, "rate_limits": null }),
            ClaudeUsageError::NoLimits,
        ),
        (
            json!({ "rate_limits_available": true,
                    "rate_limits": { "five_hour": { "utilization": "12" }, "seven_day": null } }),
            ClaudeUsageError::NoLimits,
        ),
    ] {
        assert_eq!(parse(&answer), Err(error), "{answer}");
    }
}

#[test]
fn spend_falls_back_to_the_older_field_and_ignores_mixed_currencies() {
    let mut answer = usage();
    answer["rate_limits"]["spend"]["limit"]["currency"] = json!("EUR");
    let mixed = quota(&parse(&answer).unwrap());
    assert_eq!(bucket(&mixed, "monthly_spend").remaining_fraction, 0.0);
    answer["rate_limits"]["extra_usage"]["is_enabled"] = json!(false);
    let groups = parse(&answer).unwrap().groups();
    assert!(
        groups
            .iter()
            .all(|group| group.name != "Claude extra usage")
    );
}

#[test]
fn a_rounded_hundred_percent_does_not_exclude_the_account() {
    let mut answer = usage();
    answer["rate_limits"]["seven_day"] =
        json!({ "utilization": 100, "utilization_precise": 99.5, "resets_at": null });
    let decision = select(quota(&parse(&answer).unwrap()), ModelFamily::ClaudeGpt);
    assert_eq!(decision.account_id.as_deref(), Some("a"));
}

fn event(info: Value) -> Value {
    json!({ "type": "rate_limit_event", "rate_limit_info": info })
}

fn live() -> ClaudeRateLimits {
    parse(&usage()).unwrap()
}

#[test]
fn turn_events_update_single_limits() {
    let mut live = live();
    let warning = event(
        json!({ "status": "allowed_warning", "rateLimitType": "five_hour",
                                "utilization": 0.5, "resetsAt": 1_796_140_000 }),
    );
    assert!(live.apply(&warning, 2_000));
    let session = bucket(&quota(&live), "five_hour").clone();
    assert_eq!(session.remaining_fraction, 0.5);
    assert_eq!(session.reset_at_ms, Some(1_796_140_000_000));
    // The frame does not name the model, so it means the first model limit of the answer.
    let model =
        event(json!({ "rateLimitType": "seven_day_overage_included", "utilization": 0.25 }));
    assert!(live.apply(&model, 2_000));
    let scoped = bucket(&quota(&live), "seven_day_opus_5_6").clone();
    assert_eq!(scoped.remaining_fraction, 0.75);

    let before = live.clone();
    for ignored in [
        json!({ "type": "assistant" }),
        event(json!(null)),
        event(json!("rejected")),
        event(json!({ "rateLimitType": "five_hour" })),
        event(json!({ "rateLimitType": "overage", "utilization": 0.1 })),
    ] {
        assert!(!live.apply(&ignored, 9_000), "{ignored}");
    }
    assert_eq!(live, before);
}

#[test]
fn each_limit_has_its_own_age() {
    let mut live = live();
    let session = |used: f64| event(json!({ "rateLimitType": "five_hour", "utilization": used }));
    assert!(live.apply(&session(0.9), 3_000));
    // A refusal without a number means used up, and the known reset stays. It is older than the
    // event before it, but newer than all that is known about the weekly limit.
    let rejected = event(json!({ "status": "rejected", "rate_limit_type": "seven_day" }));
    assert!(!live.apply(&rejected, 999), "older than the answer");
    assert!(live.apply(&rejected, 2_000));
    let weekly = bucket(&quota(&live), "seven_day").clone();
    assert_eq!(weekly.remaining_fraction, 0.0);
    assert_eq!(weekly.reset_at_ms, Some(1_796_428_800_000));
    assert!(
        !live.apply(&session(0.1), 2_999),
        "older than the last session event"
    );
    let decision = select(quota(&live), ModelFamily::ClaudeGpt);
    assert_eq!(decision.skipped[0].reason, SkipReason::QuotaExhausted);
}

#[test]
fn a_rejection_after_the_known_reset_still_excludes_the_account() {
    let reset = 1_796_428_800_000;
    for stated in [json!(null), json!(reset / 1000)] {
        let mut live = live();
        let rejected = event(
            json!({ "status": "rejected", "rateLimitType": "seven_day", "resetsAt": stated }),
        );
        assert!(live.apply(&rejected, reset + 1));
        let weekly = bucket(&quota(&live), "seven_day").clone();
        assert_eq!(weekly.reset_at_ms, None);
        assert_eq!(weekly.remaining_at(reset + 2), 0.0);
    }
}

#[test]
fn debug_output_hides_the_environment_and_the_proxy() {
    let mut probe = ClaudeUsageProbe::new("claude", "/home");
    probe.settings.host_env_override = Some([("KEY".into(), "canary".into())].into());
    probe.settings.proxy = ocx_acp::ProxyConfig::Explicit {
        proxy_url: "http://user:canary@proxy".to_string(),
        no_proxy: Vec::new(),
    };
    let text = format!("{probe:?}");
    assert!(
        text.contains("claude") && !text.contains("canary"),
        "{text}"
    );
}

fn control(id: &str, payload: &Value) -> String {
    say(&json!({ "type": "control_response",
                 "response": { "subtype": "success", "request_id": id, "response": payload } }))
}

fn cli(label: &str, session: &Value, usage: &str) -> ScriptedCli {
    let noise = say(&json!({ "type": "system", "subtype": "ui_invalidate" }));
    let init = format!("{noise}; {}", control("ocx_init", session));
    ScriptedCli::new(label, &[("*initialize*", &init), ("*get_usage*", usage)])
}

#[tokio::test]
async fn the_probe_reads_a_profile_without_keys_or_the_flag_that_hides_limits() {
    let answer = control("ocx_usage", &usage());
    let cli = cli("claude-ok", &json!({ "account": {} }), &answer);
    let profile = cli.env.root.join("profile");
    std::fs::create_dir(&profile).unwrap();
    let mut probe = ClaudeUsageProbe::new(&cli.binary, &cli.env.opencodex_home);
    probe.settings = cli.settings(&[
        ("USER", "someone"),
        ("CLAUDE_CONFIG_DIR", "/host/claude"),
        ("ANTHROPIC_API_KEY", "canary-key"),
        ("ANTHROPIC_BASE_URL", "http://127.0.0.1:9"),
        ("CLAUDE_CODE_OAUTH_TOKEN", "canary-token"),
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
    ]);
    probe.settings.profile = Some(profile.clone());

    let quota = probe.run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(quota.provider, "claude");
    assert_eq!(quota.source, Some(QuotaSource::ClaudeGetUsage));
    assert_eq!(quota.groups.len(), 3);

    let args = cli.log("args");
    assert!(args.contains("--no-session-persistence\n--strict-mcp-config\n--tools\n\n"));
    assert_eq!(cli.env_value("USER").as_deref(), Some("someone"));
    assert_eq!(
        cli.env_value("CLAUDE_CONFIG_DIR").as_deref(),
        profile.to_str()
    );
    let env = cli.log("env");
    for hidden in ["canary", "ANTHROPIC", "NONESSENTIAL", "AGY_"] {
        assert!(!env.contains(hidden), "{hidden}");
    }
    assert_eq!(cli.log("ended"), "ended\n", "the CLI ended by itself");
    assert_eq!(cli.workspaces_left(), 0);
}

#[tokio::test]
async fn refusals_map_to_a_status_with_fixed_text() {
    let none = json!({ "rate_limits_available": false, "rate_limits": null });
    let signed_out = json!({ "account": { "tokenSource": "none", "apiProvider": "firstParty" } });
    let api_key = json!({ "account": { "tokenSource": "none", "apiKeySource": "canary",
                                       "apiProvider": "firstParty" } });
    let cloud = json!({ "account": { "tokenSource": "none", "apiProvider": "bedrock" } });
    let subscription = json!({ "account": { "subscriptionType": "max" } });
    let refused = say(&json!({ "type": "control_response",
        "response": { "subtype": "error", "request_id": "ocx_usage", "error": "canary" } }));
    let no_plan = control("ocx_usage", &none);
    let hidden = json!({ "rate_limits_available": true, "rate_limits": null });
    let hidden = control("ocx_usage", &hidden);
    for (label, session, usage, status) in [
        ("out", &signed_out, &no_plan, QuotaStatus::NeedsLogin),
        ("key", &api_key, &no_plan, QuotaStatus::Unavailable),
        ("cloud", &cloud, &no_plan, QuotaStatus::Unavailable),
        ("old", &subscription, &refused, QuotaStatus::Unavailable),
        ("hidden", &subscription, &hidden, QuotaStatus::Unavailable),
        (
            "eof",
            &subscription,
            &"exit 3".to_string(),
            QuotaStatus::Error,
        ),
        (
            "text",
            &subscription,
            &"echo canary".to_string(),
            QuotaStatus::Error,
        ),
    ] {
        let cli = cli(&format!("claude-{label}"), session, usage);
        let mut probe = ClaudeUsageProbe::new(&cli.binary, &cli.env.opencodex_home);
        probe.settings = cli.settings(&[]);
        let quota = probe.run().await;
        assert_eq!(quota.status, status, "{label}: {quota:?}");
        assert!(quota.groups.is_empty() && quota.source.is_none());
        let detail = quota.detail.clone().unwrap();
        assert!(!detail.contains("canary"), "{detail}");
        assert_eq!(cli.workspaces_left(), 0, "{label}");
        // Only a missing sign-in excludes an account from selection.
        let usable = select(quota, ModelFamily::ClaudeGpt).account_id.as_deref() == Some("a");
        assert_eq!(usable, status != QuotaStatus::NeedsLogin, "{label}");
    }
}

#[tokio::test]
async fn a_missing_cli_or_profile_starts_nothing() {
    let cli = cli("claude-missing", &json!({}), "exit 1");
    let mut probe = ClaudeUsageProbe::new(&cli.binary, &cli.env.opencodex_home);
    probe.settings = cli.settings(&[]);
    probe.settings.profile = Some(cli.env.root.join("gone"));
    let quota = probe.run().await;
    assert_eq!(quota.status, QuotaStatus::Unavailable);
    assert_eq!(cli.log("args"), "");

    probe.settings.profile = None;
    let batch = cli.env.root.join("claude.CMD");
    std::fs::copy(&cli.binary, &batch).unwrap();
    probe.settings.binary = batch;
    assert_eq!(probe.run().await.status, QuotaStatus::Unavailable);
    assert_eq!(cli.log("args"), "", "batch launchers lose arguments");
    probe.settings.binary = cli.env.root.join("no-such-cli");
    let quota = probe.run().await;
    assert_eq!(quota.status, QuotaStatus::Unavailable);
    assert_eq!(quota.detail.as_deref(), Some("Claude Code CLI not found"));
}

#[tokio::test]
async fn the_claude_command_of_opencodex_is_passed_over() {
    let answer = control("ocx_usage", &usage());
    let cli = cli("claude-shim", &json!({ "account": {} }), &answer);
    let (shims, native) = (cli.env.root.join("shims"), cli.env.root.join("native"));
    for dir in [&shims, &native] {
        std::fs::create_dir(dir).unwrap();
    }
    let shim = shims.join("claude");
    let started = common::shell_literal(&cli.env.root.join("shim-started").to_string_lossy());
    cli.env.write_executable(
        &shim,
        &format!("#!/bin/sh\n# OpenCodex Claude command shim v1\n: > {started}\n"),
    );
    std::fs::copy(&cli.binary, native.join("claude")).unwrap();
    let system = common::config::var("PATH").unwrap();
    let run = async |binary: std::path::PathBuf, path: String| {
        let mut probe = ClaudeUsageProbe::new(&binary, &cli.env.opencodex_home);
        probe.settings = cli.settings(&[("PATH", &path)]);
        probe.settings.binary = binary;
        probe.run().await
    };
    let path = format!("{}:{}:{system}", shims.display(), native.display());
    let quota = run("claude".into(), path).await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");

    let only = run("claude".into(), shims.display().to_string()).await;
    let named = run(shim, system.clone()).await;
    for quota in [only, named] {
        assert_eq!(quota.detail.as_deref(), Some("Claude Code CLI not found"));
    }
    assert!(!cli.env.root.join("shim-started").exists());
}

#[tokio::test]
async fn a_silent_cli_and_its_helpers_are_gone_after_the_budget() {
    let cli = cli(
        "claude-hang",
        &json!({ "account": {} }),
        "sleep 300 & echo $! > \"$root/helper.pid\"; wait",
    );
    let mut probe = ClaudeUsageProbe::new(&cli.binary, &cli.env.opencodex_home);
    probe.settings = cli.settings(&[]);
    probe.settings.budget = Duration::from_millis(1500);
    probe.settings.reap.grace = Duration::from_millis(200);
    let started = Instant::now();
    let quota = probe.run().await;
    assert_eq!(quota.status, QuotaStatus::Unavailable, "{quota:?}");
    assert!(started.elapsed() < Duration::from_secs(10));
    let helper = common::wait_for_pid(&cli.env.root.join("helper.pid")).await;
    common::wait_until_gone(helper).await;
    assert_eq!(cli.workspaces_left(), 0);
}

#[tokio::test]
async fn a_helper_that_outlives_the_cli_is_stopped_too() {
    let answer = format!(
        "sleep 300 & echo $! > \"$root/helper.pid\"; {}; exit 0",
        control("ocx_usage", &usage())
    );
    let cli = cli("claude-helper", &json!({ "account": {} }), &answer);
    let mut probe = ClaudeUsageProbe::new(&cli.binary, &cli.env.opencodex_home);
    probe.settings = cli.settings(&[]);
    let quota = probe.run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    let helper = common::wait_for_pid(&cli.env.root.join("helper.pid")).await;
    common::wait_until_gone(helper).await;
    assert_eq!(cli.workspaces_left(), 0);
}
