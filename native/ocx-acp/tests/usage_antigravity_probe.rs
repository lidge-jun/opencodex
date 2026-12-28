#![cfg(unix)]
//! The Antigravity usage probe against a scripted CLI.

mod common;

use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use common::{TestEnv, shell_literal};
use ocx_acp::{
    AntigravityUsageProbe, ModelFamily, QuotaSource, QuotaStatus, UnifiedAccountQuota,
    current_host_env,
};

const USAGE_JSON: &str = include_str!("fixtures/agy_usage.json");
const PRINT_USAGE: &str = include_str!("fixtures/agy_print_usage.json");
const MODEL_TURN: &str = include_str!("fixtures/agy_print_model_turn.json");

const UNKNOWN_COMMAND: &str = "echo 'error: unknown command \"usage\"' >&2; exit 2";

/// A shell CLI that logs every call after `--version` and runs one snippet per command.
struct FakeCli {
    env: TestEnv,
    binary: PathBuf,
}

impl FakeCli {
    fn new(label: &str, version: &str, usage: &str, print: &str) -> Self {
        let env = TestEnv::new(label);
        let binary = env.root.join("agy-usage");
        for (name, body) in [
            ("usage.json", USAGE_JSON),
            ("print.json", PRINT_USAGE),
            ("model-turn.json", MODEL_TURN),
        ] {
            fs::write(env.root.join(name), body).unwrap();
        }
        let root = shell_literal(&env.root.to_string_lossy());
        let script = format!(
            "#!/bin/sh\nroot={root}\n\
             if [ \"$1\" = --version ]; then echo '{version}'; exit 0; fi\n\
             printf '%s|%s|%s|%s\\n' \"$*\" \"$AGY_CLI_FORCE_FILE_TOKEN_STORAGE\" \
             \"$GEMINI_HOME\" \"$SECRET_CANARY\" >> \"$root/calls.log\"\n\
             pwd > \"$root/cwd.log\"\n\
             case \"$*\" in\n\
             *'usage --json') {usage};;\n\
             *'-p /usage --output-format json --print-timeout 25s') {print};;\n\
             *) exit 64;;\nesac\n"
        );
        env.write_executable(&binary, &script);
        Self { env, binary }
    }

    fn probe(&self) -> AntigravityUsageProbe {
        let mut probe = AntigravityUsageProbe::new(&self.binary, &self.env.opencodex_home);
        probe.temp_root = Some(self.env.temp_root.clone());
        let mut host_env = current_host_env();
        for key in [
            "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
            "GEMINI_HOME",
            "SECRET_CANARY",
        ] {
            host_env.insert(key.to_string(), "host-value".to_string());
        }
        probe.host_env_override = Some(host_env);
        probe
    }

    fn calls(&self) -> Vec<String> {
        fs::read_to_string(self.env.root.join("calls.log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn assert_no_workspace_left(&self) {
        let left = fs::read_dir(&self.env.temp_root).unwrap().count();
        assert_eq!(left, 0, "workspaces must be removed");
    }
}

fn assert_failed(quota: &UnifiedAccountQuota, status: QuotaStatus, detail: &str) {
    assert_eq!(quota.status, status, "{quota:?}");
    assert!(quota.groups.is_empty());
    let text = quota.detail.as_deref().expect("a failure has a detail");
    assert!(text.contains(detail), "{text}");
}

#[tokio::test]
async fn the_subcommand_answers_for_the_default_login() {
    let cli = FakeCli::new("usage-ok", "1.6.4", "cat \"$root/usage.json\"", "exit 1");
    let quota = cli.probe().run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(quota.source, Some(QuotaSource::AgyUsageJson));
    assert_eq!(quota.provider, "antigravity");
    assert_eq!(quota.detail, None);
    assert!(quota.checked_at_ms > 1_700_000_000_000);
    assert_eq!(quota.buckets_for(ModelFamily::Gemini, None).count(), 2);
    // No profile flags, no forced file storage, and nothing else from the host environment.
    assert_eq!(cli.calls(), ["usage --json|||"]);
    let cwd = fs::read_to_string(cli.env.root.join("cwd.log")).unwrap();
    assert!(cwd.contains("ocx-agy-acp-"), "{cwd}");
    cli.assert_no_workspace_left();
}

#[tokio::test]
async fn a_named_profile_is_scoped_in_both_commands() {
    let cli = FakeCli::new(
        "usage-profile",
        "1.5.20",
        UNKNOWN_COMMAND,
        "cat \"$root/print.json\"",
    );
    let profile = cli.env.root.join("work account");
    fs::create_dir(&profile).unwrap();
    let mut probe = cli.probe();
    probe.profile = Some(profile.clone());
    let quota = probe.run().await;
    assert_eq!(quota.status, QuotaStatus::Ok, "{quota:?}");
    assert_eq!(quota.source, Some(QuotaSource::AgyPrintUsage));
    let dir = profile.to_str().unwrap();
    let scope = format!("--gemini_dir {dir} --app_data_dir antigravity-cli");
    assert_eq!(
        cli.calls(),
        [
            format!("{scope} usage --json|true|{dir}|"),
            format!("{scope} -p /usage --output-format json --print-timeout 25s|true|{dir}|"),
        ]
    );
}

#[tokio::test]
async fn a_missing_profile_never_reads_the_default_login() {
    let cli = FakeCli::new(
        "usage-missing",
        "1.6.4",
        "cat \"$root/usage.json\"",
        "exit 1",
    );
    let mut probe = cli.probe();
    probe.profile = Some(cli.env.root.join("absent"));
    let quota = probe.run().await;
    assert_failed(&quota, QuotaStatus::Unavailable, "profile directory");
    assert!(cli.calls().is_empty());
}

#[tokio::test]
async fn account_states_end_the_check_without_a_fallback() {
    for (label, usage, status, detail) in [
        (
            "usage-login",
            "echo 'Please sign in as canary@example.test' >&2; exit 1",
            QuotaStatus::NeedsLogin,
            "not signed in",
        ),
        (
            "usage-eligible",
            "echo 'Eligibility check failed for canary@example.test'; exit 1",
            QuotaStatus::NotEligible,
            "not eligible",
        ),
    ] {
        let cli = FakeCli::new(label, "1.6.4", usage, "cat \"$root/print.json\"");
        let quota = cli.probe().run().await;
        assert_failed(&quota, status, detail);
        assert_eq!(quota.source, Some(QuotaSource::AgyUsageJson));
        assert_eq!(cli.calls().len(), 1);
        let wire = serde_json::to_string(&quota).unwrap();
        assert!(!wire.contains("canary"), "CLI output leaked: {wire}");
        cli.assert_no_workspace_left();
    }
}

#[tokio::test]
async fn unusable_answers_are_errors() {
    for (label, usage, print, detail, calls) in [
        ("usage-both", "exit 1", "echo garbage", "no usage answer", 2),
        (
            "usage-turn",
            UNKNOWN_COMMAND,
            "cat \"$root/model-turn.json\"",
            "model turn",
            2,
        ),
        (
            "usage-exit",
            "cat \"$root/usage.json\"; exit 3",
            "cat \"$root/print.json\"; exit 3",
            "no usage answer",
            2,
        ),
        (
            "usage-big",
            "head -c 300000 /dev/zero",
            "cat \"$root/print.json\"",
            "could not be read",
            1,
        ),
    ] {
        let cli = FakeCli::new(label, "1.6.4", usage, print);
        let quota = cli.probe().run().await;
        assert_failed(&quota, QuotaStatus::Error, detail);
        assert_eq!(cli.calls().len(), calls, "{label}");
        cli.assert_no_workspace_left();
    }
}

#[tokio::test]
async fn an_old_unreadable_or_missing_cli_is_never_asked() {
    for (version, detail) in [
        ("1.5.19", "1.5.20 or newer is required; found 1.5.19"),
        ("1.4.0", "1.5.20 or newer is required; found 1.4.0"),
        ("unknown", "version could not be read"),
    ] {
        let answer = "cat \"$root/usage.json\"";
        let cli = FakeCli::new("usage-version", version, answer, answer);
        let quota = cli.probe().run().await;
        assert_failed(&quota, QuotaStatus::Unavailable, detail);
        assert_eq!(quota.source, None);
        assert!(cli.calls().is_empty(), "{version}");
        cli.assert_no_workspace_left();
    }
    let cli = FakeCli::new("usage-absent", "1.6.4", "exit 0", "exit 0");
    let mut probe = cli.probe();
    probe.binary = cli.env.root.join("no-such-agy");
    assert_failed(&probe.run().await, QuotaStatus::Unavailable, "not found");
}

#[tokio::test]
async fn a_hanging_cli_is_killed_at_the_budget() {
    let cli = FakeCli::new(
        "usage-hang",
        "1.6.4",
        "sleep 60 & echo $! > \"$root/helper.pid\"; wait",
        "cat \"$root/print.json\"",
    );
    let mut probe = cli.probe();
    probe.budget = Duration::from_secs(3);
    let started = Instant::now();
    let quota = probe.run().await;
    assert_failed(&quota, QuotaStatus::Unavailable, "timed out");
    assert!(started.elapsed() < Duration::from_secs(20));
    assert_eq!(
        cli.calls().len(),
        1,
        "no fallback after the budget is spent"
    );
    let helper = fs::read_to_string(cli.env.root.join("helper.pid")).unwrap();
    assert!(!ocx_acp::is_pid_alive(helper.trim().parse().unwrap()));
    cli.assert_no_workspace_left();
}

/// The CLI keeps writing to its temp directory, so removing the workspace before killing the
/// CLI would leave files behind.
#[tokio::test]
async fn a_probe_dropped_during_the_version_check_cleans_up() {
    let cli = FakeCli::new("version-drop", "1.6.4", "exit 1", "exit 1");
    let pid_file = cli.env.root.join("leader.pid");
    // Builtin-only loops in the CLI's process group create files faster than one pass of a
    // directory removal can delete them.
    let script = format!(
        "#!/bin/sh\nfor n in 1 2 3 4; do\n\
         (i=0; while :; do i=$((i+1)); : > \"$TMPDIR/$n.$i\"; done) 2>/dev/null &\n\
         done\nsleep 0.3\necho $$ > {}\nwait\n",
        shell_literal(&pid_file.to_string_lossy())
    );
    cli.env.write_executable(&cli.binary, &script);
    let probe = cli.probe();
    let pid = tokio::select! {
        quota = probe.run() => panic!("the CLI hangs, got {quota:?}"),
        pid = common::wait_for_pid(&pid_file) => pid,
    };
    common::wait_until_gone(pid).await;
    cli.assert_no_workspace_left();
}

#[tokio::test]
async fn a_dropped_probe_kills_the_cli_and_removes_its_workspace() {
    let hang = "echo $$ > \"$root/leader.pid\"; sleep 60";
    let cli = FakeCli::new("usage-drop", "1.6.4", hang, "exit 1");
    let pid_file = cli.env.root.join("leader.pid");
    let probe = cli.probe();
    let pid = tokio::select! {
        quota = probe.run() => panic!("the CLI hangs, got {quota:?}"),
        pid = common::wait_for_pid(&pid_file) => pid,
    };
    common::wait_until_gone(pid).await;
    cli.assert_no_workspace_left();
}
