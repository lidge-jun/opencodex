#![cfg(unix)]
//! Muse subscription usage: the pure parser, and the probe against a scripted host.

mod common;
#[path = "common/scripted_cli.rs"]
mod scripted_cli;

use ocx_acp::{
    ModelFamily, MuseUsageProbe, QuotaSource, QuotaStatus, QuotaWindow, parse_muse_usage,
};
use scripted_cli::{ScriptedCli, say};
use serde_json::{Value, json};

fn usage() -> Value {
    serde_json::from_str(include_str!("fixtures/muse_usage.json")).unwrap()
}

#[test]
fn both_windows_are_read_and_clamped() {
    let usage = parse_muse_usage(&usage()).unwrap();
    assert_eq!(usage.observed_at_ms, 1_796_032_800_000);
    let [group] = usage.groups.as_slice() else {
        panic!("{usage:?}");
    };
    assert_eq!(group.family, ModelFamily::Muse);
    let [session, weekly] = group.buckets.as_slice() else {
        panic!("{group:?}");
    };
    assert_eq!(session.window, QuotaWindow::FiveHour);
    assert_eq!(session.remaining_fraction, 0.0);
    assert_eq!(session.reset_at_ms, Some(1_796_050_800_000));
    assert_eq!(weekly.window, QuotaWindow::Weekly);
    assert_eq!(weekly.remaining_fraction, 0.75);
}

#[test]
fn a_session_window_of_another_length_is_not_called_five_hours() {
    let mut usage = usage();
    usage["window"]["windowDurationMins"] = json!(180);
    let usage = parse_muse_usage(&usage).unwrap();
    assert_eq!(usage.groups[0].buckets[0].window, QuotaWindow::Other);
}

#[test]
fn half_an_answer_is_no_answer() {
    for (pointer, value) in [
        ("/tier", json!(null)),
        ("/observedAtMs", json!(0)),
        ("/observedAtMs", json!(1e300)),
        ("/window", json!(null)),
        ("/window/usedPercent", json!(-1)),
        ("/window/usedPercent", json!("5")),
        ("/window/windowDurationMins", json!(0.4)),
        ("/window/resetsAtMs", json!(null)),
        ("/weekly/usedPercent", json!(null)),
        ("/weekly/resetsAtMs", json!(-1)),
    ] {
        let mut broken = usage();
        *broken.pointer_mut(pointer).unwrap() = value;
        assert_eq!(parse_muse_usage(&broken), None, "{pointer}");
    }
    assert_eq!(parse_muse_usage(&json!([])), None);
}

fn result(id: u64, result: &Value) -> String {
    say(&json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn host(label: &str, version: u64, first: &str, second: &str) -> ScriptedCli {
    ScriptedCli::new(
        label,
        &[
            (
                "*'\"initialize\"'*",
                &result(1, &json!({ "schema": { "version": version } })),
            ),
            ("*'\"id\":2'*", first),
            ("*model/list*", &result(3, &json!({ "models": [] }))),
            ("*'\"id\":4'*", second),
        ],
    )
}

fn probe(cli: &ScriptedCli) -> MuseUsageProbe {
    let mut probe = MuseUsageProbe::new(&cli.binary, &cli.env.opencodex_home);
    probe.settings = cli.settings(&[
        ("XDG_DATA_HOME", "/host/data"),
        ("META_API_KEY", "canary-key"),
    ]);
    probe
}

#[tokio::test]
async fn the_probe_reports_when_the_host_saw_the_numbers() {
    let answer = result(2, &json!({ "usage": usage() }));
    let cli = host("muse-ok", 1, &answer, "exit 9");
    let quota = probe(&cli).run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(quota.source, Some(QuotaSource::MuseUsageRead));
    assert_eq!(quota.checked_at_ms, 1_796_032_800_000);
    assert_eq!(
        cli.log("args"),
        "serve\n--disable-shell\n--disable-write\n--no-session-log\n"
    );
    assert!(!cli.log("input").contains("model/list"));
    assert!(!cli.log("env").contains("canary"));
    assert_eq!(cli.env_value("MUSE_NO_AUTO_UPDATE").as_deref(), Some("1"));
    assert_eq!(
        cli.env_value("XDG_DATA_HOME").as_deref(),
        Some("/host/data")
    );
    assert_eq!(cli.workspaces_left(), 0);
}

#[tokio::test]
async fn a_profile_replaces_every_home_of_the_default_sign_in() {
    let answer = result(2, &json!({ "usage": usage() }));
    let cli = host("muse-profile", 1, &answer, "exit 9");
    let mut probe = probe(&cli);
    let profile = cli.env.root.join("profile");
    probe.settings.profile = Some(profile.clone());
    assert_eq!(probe.run().await.status, QuotaStatus::Unavailable);
    assert_eq!(cli.log("args"), "", "a missing profile starts nothing");

    std::fs::create_dir(&profile).unwrap();
    assert_eq!(probe.run().await.status, QuotaStatus::Ok);
    assert_eq!(cli.env_value("HOME").as_deref(), profile.to_str());
    assert_eq!(cli.env_value("USERPROFILE").as_deref(), profile.to_str());
    assert!(!cli.log("env").contains("/host/"));
}

#[tokio::test]
async fn a_new_host_is_asked_again_after_the_model_list() {
    let nothing = result(2, &json!({}));
    let later = result(4, &json!({ "usage": usage() }));
    let cli = host("muse-later", 1, &nothing, &later);
    assert_eq!(probe(&cli).run().await.status, QuotaStatus::Ok);

    let cli = host(
        "muse-never",
        1,
        &nothing,
        &result(4, &json!({ "usage": null })),
    );
    let quota = probe(&cli).run().await;
    assert_eq!(quota.status, QuotaStatus::Unavailable);
    assert_eq!(cli.workspaces_left(), 0);
}

#[tokio::test]
async fn refusals_map_to_a_status_with_fixed_text() {
    let refused = say(&json!({ "jsonrpc": "2.0", "id": 2,
                               "error": { "code": -32601, "message": "canary" } }));
    let half = result(2, &json!({ "usage": { "tier": "canary" } }));
    for (label, version, first, status) in [
        ("version", 2, &half, QuotaStatus::Unavailable),
        ("refused", 1, &refused, QuotaStatus::Unavailable),
        ("half", 1, &half, QuotaStatus::Error),
        ("eof", 1, &"exit 1".to_string(), QuotaStatus::Error),
    ] {
        let cli = host(&format!("muse-{label}"), version, first, "exit 9");
        let quota = probe(&cli).run().await;
        assert_eq!(quota.status, status, "{label}: {quota:?}");
        assert!(!quota.detail.unwrap().contains("canary"), "{label}");
    }
}
