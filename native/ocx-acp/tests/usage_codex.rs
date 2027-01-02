#![cfg(unix)]
//! Codex rate limits: the pure parser and merger, and the probe against a scripted app server.

mod common;
#[path = "common/scripted_cli.rs"]
mod scripted_cli;

use ocx_acp::{
    CodexRateLimits, CodexUsageProbe, ModelFamily, QuotaBucket, QuotaGroup, QuotaSource,
    QuotaStatus, QuotaWindow, ocx_core_wasm, select_account,
};
use scripted_cli::{ScriptedCli, say};
use serde_json::{Value, json};

/// Before every reset in the fixture.
const NOW: u64 = 1_796_000_000_000;

fn read() -> Value {
    serde_json::from_str(include_str!("fixtures/codex_rate_limits.json")).unwrap()
}

fn bucket<'a>(groups: &'a [QuotaGroup], id: &str) -> &'a QuotaBucket {
    groups
        .iter()
        .flat_map(|group| &group.buckets)
        .find(|bucket| bucket.id == id)
        .unwrap_or_else(|| panic!("no bucket {id} in {groups:?}"))
}

fn groups_of(limits: Value) -> Vec<QuotaGroup> {
    CodexRateLimits::from_read(&json!({ "rateLimits": limits }), NOW)
        .unwrap()
        .groups()
}

#[test]
fn a_read_keeps_the_main_limit_and_separates_the_credit_limit() {
    let groups = CodexRateLimits::from_read(&read(), NOW).unwrap().groups();
    assert_eq!(groups.len(), 2);
    assert!(groups.iter().all(|g| g.family == ModelFamily::ClaudeGpt));
    assert_eq!(
        (groups[0].informational, groups[1].informational),
        (false, true)
    );
    let primary = bucket(&groups, "primary");
    assert_eq!(primary.window, QuotaWindow::FiveHour);
    assert_eq!(primary.remaining_fraction, 0.8);
    assert_eq!(primary.reset_at_ms, Some(1_796_137_200_000));
    let weekly = bucket(&groups, "secondary");
    assert_eq!(weekly.window, QuotaWindow::Weekly);
    // Codex says the plan is open, so a rounded 100 percent is not used up.
    assert!(weekly.remaining_fraction > 0.0 && weekly.remaining_fraction < 0.01);
    assert_eq!(bucket(&groups, "individual").remaining_fraction, 0.0);
}

#[test]
fn codex_decides_whether_the_plan_is_open() {
    let mut answer = read();
    answer["ordinaryUsageAllowed"] = json!(null);
    let groups = CodexRateLimits::from_read(&answer, NOW).unwrap().groups();
    assert_eq!(bucket(&groups, "secondary").remaining_fraction, 0.0);

    answer["ordinaryUsageAllowed"] = json!(false);
    answer["rateLimitsByLimitId"]["codex"]["secondary"]["usedPercent"] = json!(98);
    let limits = CodexRateLimits::from_read(&answer, NOW).unwrap();
    // The fullest window counts as used up and tells when the account reopens.
    assert_eq!(bucket(&limits.groups(), "primary").remaining_fraction, 0.8);
    assert_eq!(
        bucket(&limits.groups(), "secondary").remaining_fraction,
        0.0
    );
    assert_eq!(limits.refusal().unwrap().until_ms, Some(1_796_428_800_000));
}

#[test]
fn window_lengths_fall_back_to_the_plan() {
    let window = |limits: Value| bucket(&groups_of(limits), "primary").window;
    let used = json!({ "usedPercent": 1 });
    assert_eq!(window(json!({ "primary": used })), QuotaWindow::FiveHour);
    assert_eq!(
        window(json!({ "primary": used, "planType": "free" })),
        QuotaWindow::Other
    );
    for (mins, expected) in [
        (299, QuotaWindow::FiveHour),
        (10_080, QuotaWindow::Weekly),
        (1_440, QuotaWindow::Other),
        (43_200, QuotaWindow::Other),
    ] {
        let limits = json!({ "primary": { "usedPercent": 1, "windowDurationMins": mins } });
        assert_eq!(window(limits), expected, "{mins}");
    }
}

#[test]
fn a_lone_credit_limit_decides_and_an_unlimited_one_is_left_out() {
    let credit = json!({ "limit": "50", "remainingPercent": 0, "resetsAt": 1_796_083_200 });
    let groups = groups_of(json!({ "individualLimit": credit }));
    assert!(!groups[0].informational);
    let unlimited = json!({ "limit": " Unlimited ", "remainingPercent": 100, "resetsAt": 1 });
    assert!(groups_of(json!({ "individualLimit": unlimited })).is_empty());
}

#[test]
fn updates_are_sparse() {
    let mut limits = CodexRateLimits::from_read(&read(), NOW).unwrap();
    assert!(limits.apply_update(
        &json!({ "rateLimits": {
        "primary": { "usedPercent": 60, "windowDurationMins": 300 },
        "individualLimit": null, "planType": null
    } }),
        NOW
    ));
    let groups = limits.groups();
    assert_eq!(bucket(&groups, "primary").remaining_fraction, 0.4);
    // Codex's word about the plan is older than the update.
    assert_eq!(bucket(&groups, "secondary").remaining_fraction, 0.0);
    assert_eq!(groups.len(), 1, "null clears the credit limit");

    let before = limits.groups();
    for ignored in [
        json!({ "rateLimits": { "limitId": "codex_other", "primary": { "usedPercent": 1 } } }),
        json!({ "rateLimits": { "primary": { "usedPercent": "1" } } }),
        json!({}),
        json!(null),
    ] {
        assert!(!limits.apply_update(&ignored, NOW), "{ignored}");
    }
    assert_eq!(limits.groups(), before);

    let mut fresh = CodexRateLimits::default();
    assert!(fresh.groups().is_empty());
    assert!(fresh.apply_update(
        &json!({ "rateLimits": { "primary": { "usedPercent": 10 } } }),
        NOW
    ));
    assert_eq!(bucket(&fresh.groups(), "primary").remaining_fraction, 0.9);
}

#[test]
fn an_update_keeps_the_reset_and_length_it_does_not_name() {
    let known = || CodexRateLimits::from_read(&read(), NOW).unwrap();
    let update = json!({ "rateLimits": {
        "secondary": { "usedPercent": 100, "resetsAt": null }
    } });
    let mut limits = known();
    assert!(limits.apply_update(&update, NOW));
    let weekly = bucket(&limits.groups(), "secondary").clone();
    assert_eq!(weekly.window, QuotaWindow::Weekly);
    assert_eq!(weekly.reset_at_ms, Some(1_796_428_800_000));

    // After that reset the number belongs to the next window, whose end is not known.
    let mut limits = known();
    assert!(limits.apply_update(&update, 1_796_428_800_000));
    let weekly = bucket(&limits.groups(), "secondary").clone();
    assert_eq!(weekly.reset_at_ms, None);
    assert_eq!(weekly.remaining_at(u64::MAX), 0.0);
}

fn usable(limits: &CodexRateLimits, now_ms: u64) -> bool {
    let quota = json!({ "provider": "codex", "status": "ok", "checkedAtMs": now_ms,
                        "groups": limits.groups(), "refused": limits.refusal() });
    let answers: Vec<bool> = [json!(null), json!("five_hour"), json!("weekly")]
        .into_iter()
        .map(|window| {
            let request = json!({
                "nowMs": now_ms,
                "target": { "family": "claude_gpt", "window": window },
                "stickyAccountId": "a",
                "accounts": [{ "id": "a", "quota": quota }, { "id": "b" }]
            });
            let request = serde_json::from_value(request).unwrap();
            select_account(&request).unwrap().account_id.as_deref() == Some("a")
        })
        .collect();
    assert!(
        answers.iter().all(|usable| *usable == answers[0]),
        "{answers:?}"
    );
    answers[0]
}

fn reached(value: Value) -> Value {
    json!({ "rateLimits": { "rateLimitReachedType": value } })
}

const WEEKLY_RESET: u64 = 1_796_428_800_000;

/// The fixture without a word from Codex on the plan, and with room in every window.
fn open_limits() -> Value {
    let mut answer = read();
    answer["ordinaryUsageAllowed"] = json!(null);
    answer["rateLimitsByLimitId"]["codex"]["secondary"]["usedPercent"] = json!(97);
    answer
}

#[test]
fn a_reached_limit_closes_the_account_for_every_window() {
    let mut limits = CodexRateLimits::from_read(&open_limits(), NOW).unwrap();
    assert!(usable(&limits, NOW));
    assert!(limits.apply_update(&reached(json!("rate_limit_reached")), NOW));
    assert!(!usable(&limits, NOW));
    // Neither other news nor a missing reason reopens it, but the reset does.
    let news = json!({ "rateLimits": { "planType": "pro" } });
    for update in [news.clone(), reached(json!(null))] {
        assert!(limits.apply_update(&update, NOW + 1));
        assert!(!usable(&limits, NOW + 2), "{update}");
    }
    assert!(usable(&limits, WEEKLY_RESET));

    // The same for a refusal that a read states.
    let mut answer = open_limits();
    answer["ordinaryUsageAllowed"] = json!(false);
    let mut limits = CodexRateLimits::from_read(&answer, NOW).unwrap();
    assert!(limits.apply_update(&news, NOW + 1));
    assert!(!usable(&limits, NOW + 2));

    // The next window has its own reset, which does not extend the refusal.
    let next = json!({ "rateLimits": {
        "secondary": { "usedPercent": 1, "resetsAt": WEEKLY_RESET / 1000 + 604_800 }
    } });
    assert!(limits.apply_update(&next, WEEKLY_RESET + 1));
    assert!(usable(&limits, WEEKLY_RESET + 2));
}

#[test]
fn a_refusal_after_the_known_reset_or_without_a_window_stays() {
    let mut late = CodexRateLimits::from_read(&open_limits(), NOW).unwrap();
    let refusal = reached(json!("workspace_member_usage_limit_reached"));
    assert!(late.apply_update(&refusal, WEEKLY_RESET + 1));
    assert!(!usable(&late, WEEKLY_RESET + 2));

    let mut unknown = CodexRateLimits::default();
    assert!(unknown.apply_update(&refusal, NOW));
    assert!(!usable(&unknown, ocx_core_wasm::MAX_SAFE_JS_INTEGER));

    let other =
        json!({ "rateLimits": { "limitId": "codex_other" }, "ordinaryUsageAllowed": false });
    assert!(!usable(
        &CodexRateLimits::from_read(&other, NOW).unwrap(),
        NOW
    ));

    // The same for a read that arrives after the reset it names.
    let mut answer = open_limits();
    answer["ordinaryUsageAllowed"] = json!(false);
    let read = CodexRateLimits::from_read(&answer, WEEKLY_RESET + 1).unwrap();
    assert!(!usable(&read, WEEKLY_RESET + 2));
    // A read that calls the plan open counts more than a reached limit.
    answer["ordinaryUsageAllowed"] = json!(true);
    answer["rateLimitsByLimitId"]["codex"]["rateLimitReachedType"] = json!("rate_limit_reached");
    assert!(usable(
        &CodexRateLimits::from_read(&answer, NOW).unwrap(),
        NOW
    ));
}

#[test]
fn other_answers_are_not_limits() {
    for answer in [json!(null), json!({}), json!({ "rateLimits": [] })] {
        assert!(
            CodexRateLimits::from_read(&answer, NOW).is_none(),
            "{answer}"
        );
    }
    assert!(
        groups_of(json!({ "limitId": "codex_other", "primary": { "usedPercent": 1 } })).is_empty()
    );
}

fn result(id: u64, result: &Value) -> String {
    say(&json!({ "id": id, "result": result }))
}

fn server(label: &str, account: &Value, limits: &str) -> ScriptedCli {
    // The server may send its own request under an id the client also uses.
    let own = say(&json!({ "id": 2, "method": "canary/request", "params": {} }));
    let account = format!("{own}; {}", result(2, account));
    ScriptedCli::new(
        label,
        &[
            (
                "*'\"initialize\"'*",
                &result(1, &json!({ "userAgent": "x" })),
            ),
            ("*account/read*", &account),
            ("*account/rateLimits/read*", limits),
        ],
    )
}

fn probe(cli: &ScriptedCli) -> CodexUsageProbe {
    let mut probe = CodexUsageProbe::new(&cli.binary, &cli.env.opencodex_home);
    probe.settings = cli.settings(&[
        ("CODEX_HOME", "/host/codex"),
        ("OPENAI_API_KEY", "canary-key"),
    ]);
    probe
}

fn chatgpt() -> Value {
    json!({ "account": { "type": "chatgpt", "email": "canary@example.com" },
            "requiresOpenaiAuth": true })
}

#[tokio::test]
async fn the_probe_reads_the_limits_of_a_chatgpt_account() {
    let cli = server("codex-ok", &chatgpt(), &result(3, &read()));
    let quota = probe(&cli).run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(quota.source, Some(QuotaSource::CodexRateLimits));
    assert_eq!(quota.groups.len(), 2);
    assert_eq!(
        cli.log("args"),
        "-c\nmodel_provider=\"openai\"\napp-server\n"
    );
    assert_eq!(cli.env_value("CODEX_HOME").as_deref(), Some("/host/codex"));
    assert!(!cli.log("env").contains("canary"));
    assert!(cli.log("input").contains("\"initialized\""));
    assert!(!serde_json::to_string(&quota).unwrap().contains("canary"));

    let profile = cli.env.root.join("profile");
    std::fs::create_dir(&profile).unwrap();
    let mut named = probe(&cli);
    named.settings.profile = Some(profile.clone());
    assert_eq!(named.run().await.status, QuotaStatus::Ok);
    assert_eq!(cli.env_value("CODEX_HOME").as_deref(), profile.to_str());
    assert_eq!(cli.workspaces_left(), 0);
}

#[tokio::test]
async fn the_codex_wrapper_of_opencodex_does_not_hand_over_the_proxy_token() {
    let cli = server("codex-shim", &chatgpt(), &result(3, &read()));
    let wrapper = cli.env.root.join("codex");
    let real = common::shell_literal(&cli.binary.to_string_lossy());
    cli.env.write_executable(
        &wrapper,
        &format!(
            "#!/bin/sh\nif [ -z \"$OCX_SHIM_BYPASS\" ]; then\n  \
             export OPENCODEX_API_AUTH_TOKEN=canary-token\nfi\nexec {real} \"$@\"\n"
        ),
    );
    let mut probe = probe(&cli);
    probe.settings.binary = wrapper;
    let quota = probe.run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(cli.env_value("OPENCODEX_API_AUTH_TOKEN"), None);
}

#[tokio::test]
async fn sign_in_kinds_and_failures_map_to_a_status() {
    let signed_out = json!({ "account": null, "requiresOpenaiAuth": true });
    let api_key = json!({ "account": { "type": "apiKey" }, "requiresOpenaiAuth": true });
    let local = json!({ "account": null, "requiresOpenaiAuth": false });
    let refused = say(&json!({ "id": 3, "error": { "code": -32603, "message": "canary" } }));
    let empty = result(3, &json!({ "rateLimits": {} }));
    let refused_plan = result(
        3,
        &json!({ "rateLimits": {}, "ordinaryUsageAllowed": false }),
    );
    let cli = server("codex-plan", &chatgpt(), &refused_plan);
    let quota = probe(&cli).run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert!(quota.refused.is_some() && quota.groups.is_empty());
    let foreign = result(3, &json!({ "canary": 1 }));
    let unused = "exit 9".to_string();
    for (label, account, limits, status) in [
        ("out", &signed_out, &unused, QuotaStatus::NeedsLogin),
        ("key", &api_key, &unused, QuotaStatus::Unavailable),
        ("local", &local, &unused, QuotaStatus::Unavailable),
        ("refused", &chatgpt(), &refused, QuotaStatus::Unavailable),
        ("empty", &chatgpt(), &empty, QuotaStatus::Unavailable),
        ("foreign", &chatgpt(), &foreign, QuotaStatus::Error),
        ("eof", &chatgpt(), &unused, QuotaStatus::Error),
    ] {
        let cli = server(&format!("codex-{label}"), account, limits);
        let quota = probe(&cli).run().await;
        assert_eq!(quota.status, status, "{label}: {quota:?}");
        assert!(!quota.detail.unwrap().contains("canary"), "{label}");
        assert_eq!(cli.workspaces_left(), 0, "{label}");
    }
}
