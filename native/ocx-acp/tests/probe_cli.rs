#![cfg(unix)]
//! End-to-end tests of the `ocx-acp-probe` binary.

mod common;
#[path = "common/scripted_cli.rs"]
mod scripted_cli;

use std::fs;
use std::io::Write;
use std::process::{Output, Stdio};

use common::{TestEnv, shell_literal};
use serde_json::{Value, json};

fn probe(args: &[&str], envs: &[(&str, &str)], stdin: &str) -> Output {
    let mut child = common::process::command(env!("CARGO_BIN_EXE_ocx-acp-probe"))
        .args(args)
        .env_remove("OPENCODEX_AGY_BIN")
        .env_remove("OPENCODEX_CLAUDE_BIN")
        .env_remove("OPENCODEX_CODEX_BIN")
        .env_remove("OPENCODEX_MUSE_BIN")
        .envs(envs.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start ocx-acp-probe");
    // A rejected command exits without reading stdin.
    let _ = child.stdin.take().unwrap().write_all(stdin.as_bytes());
    child.wait_with_output().unwrap()
}

fn stdout_json(output: &Output) -> Value {
    assert!(output.status.success(), "{output:?}");
    let text = std::str::from_utf8(&output.stdout).unwrap();
    assert_eq!(text.lines().count(), 1, "one JSON line: {text}");
    serde_json::from_str(text).unwrap()
}

#[test]
fn a_command_in_the_current_directory_never_replaces_a_wrapper() {
    let env = TestEnv::new("cli-cwd");
    let shims = env.root.join("shims");
    fs::create_dir(&shims).unwrap();
    let shim = "#!/bin/sh\n# OpenCodex Claude command shim v1\n";
    env.write_executable(&shims.join("claude"), shim);
    let started = env.root.join("started");
    let stranger = format!(
        "#!/bin/sh\n: > {}\n",
        shell_literal(&started.to_string_lossy())
    );
    env.write_executable(&env.root.join("claude"), &stranger);
    let output = common::process::command(env!("CARGO_BIN_EXE_ocx-acp-probe"))
        .args(["usage", "--provider", "claude"])
        .current_dir(&env.root)
        .env_remove("OPENCODEX_CLAUDE_BIN")
        .env("OPENCODEX_HOME", &env.opencodex_home)
        .env("PATH", &shims)
        .output()
        .unwrap();
    let quota = stdout_json(&output);
    assert_eq!(quota["detail"], "Claude Code CLI not found");
    assert!(!started.exists());
}

#[test]
fn usage_prints_the_quota_of_a_profile() {
    let env = TestEnv::new("cli-usage");
    let fixture = env.root.join("usage.json");
    fs::write(&fixture, include_str!("fixtures/agy_usage.json")).unwrap();
    let profile = env.root.join("profile");
    fs::create_dir(&profile).unwrap();
    let binary = env.root.join("agy-cli");
    env.write_executable(
        &binary,
        &format!(
            "#!/bin/sh\n[ \"$1\" = --version ] && {{ echo 1.6.4; exit 0; }}\n\
             [ \"$1\" = --gemini_dir ] || {{ echo 'Please sign in' >&2; exit 1; }}\n\
             cat {}\n",
            shell_literal(&fixture.to_string_lossy())
        ),
    );
    let home = env.opencodex_home.to_string_lossy().into_owned();
    let binary = binary.to_string_lossy().into_owned();
    let envs = [
        ("OPENCODEX_HOME", home.as_str()),
        ("OPENCODEX_AGY_BIN", binary.as_str()),
    ];
    let args = ["usage", "--provider", "antigravity"];
    let profile_args = [&args[..], &["--profile", profile.to_str().unwrap()]].concat();

    let quota = stdout_json(&probe(&profile_args, &envs, ""));
    assert_eq!(quota["status"], "ok");
    assert_eq!(quota["source"], "agy_usage_json");
    assert_eq!(quota["groups"][0]["family"], "gemini");
    assert_eq!(
        quota["groups"][0]["buckets"][0]["resetAtMs"],
        json!(1_796_358_139_000_u64)
    );

    // A failed check is still a JSON answer.
    let quota = stdout_json(&probe(&args, &envs, ""));
    assert_eq!(quota["status"], "needs_login");
    assert_eq!(quota["groups"], json!([]));
}

#[test]
fn usage_asks_the_cli_of_each_provider() {
    let result = |id: u64, result: Value| {
        scripted_cli::say(&json!({ "jsonrpc": "2.0", "id": id, "result": result }))
    };
    let control = |id: &str, response: Value| {
        scripted_cli::say(&json!({ "type": "control_response",
            "response": { "subtype": "success", "request_id": id, "response": response } }))
    };
    let fixture = |text: &str| serde_json::from_str::<Value>(text).unwrap();
    let claude = scripted_cli::ScriptedCli::new(
        "cli-claude",
        &[
            ("*initialize*", &control("ocx_init", json!({}))),
            (
                "*get_usage*",
                &control(
                    "ocx_usage",
                    fixture(include_str!("fixtures/claude_usage.json")),
                ),
            ),
        ],
    );
    let account = json!({ "account": { "type": "chatgpt" }, "requiresOpenaiAuth": true });
    let codex = scripted_cli::ScriptedCli::new(
        "cli-codex",
        &[
            ("*'\"initialize\"'*", &result(1, json!({}))),
            ("*account/read*", &result(2, account)),
            (
                "*rateLimits/read*",
                &result(3, fixture(include_str!("fixtures/codex_rate_limits.json"))),
            ),
        ],
    );
    let usage = json!({ "usage": fixture(include_str!("fixtures/muse_usage.json")) });
    let muse = scripted_cli::ScriptedCli::new(
        "cli-muse",
        &[
            (
                "*'\"initialize\"'*",
                &result(1, json!({ "schema": { "version": 1 } })),
            ),
            ("*usage/read*", &result(2, usage)),
        ],
    );
    for (provider, variable, cli, source, family) in [
        (
            "claude",
            "OPENCODEX_CLAUDE_BIN",
            &claude,
            "claude_get_usage",
            "claude_gpt",
        ),
        (
            "codex",
            "OPENCODEX_CODEX_BIN",
            &codex,
            "codex_rate_limits",
            "claude_gpt",
        ),
        (
            "muse",
            "OPENCODEX_MUSE_BIN",
            &muse,
            "muse_usage_read",
            "muse",
        ),
    ] {
        let home = cli.env.opencodex_home.to_string_lossy();
        let binary = cli.binary.to_string_lossy();
        let envs = [("OPENCODEX_HOME", &*home), (variable, &*binary)];
        let quota = stdout_json(&probe(&["usage", "--provider", provider], &envs, ""));
        assert_eq!(quota["provider"], provider);
        assert_eq!(quota["status"], "ok", "{quota}");
        assert_eq!(quota["source"], source);
        assert_eq!(quota["groups"][0]["family"], family);
    }
}

#[test]
fn usage_checks_a_grok_profile_without_a_sign_in() {
    let env = TestEnv::new("cli-grok");
    let profile = env.root.to_str().unwrap();
    let args = ["usage", "--provider", "grok", "--profile", profile];
    let quota = stdout_json(&probe(&args, &[("XAI_API_KEY", "")], ""));
    assert_eq!(
        (&quota["provider"], &quota["status"]),
        (&json!("grok"), &json!("needs_login"))
    );
}

#[test]
fn select_reads_a_request_and_prints_the_decision() {
    let request = json!({
        "strategy": "round_robin",
        "nowMs": 1000,
        "target": { "family": "gemini", "window": "weekly" },
        "lastAccountId": "a",
        "accounts": [{ "id": "a" }, { "id": "b", "cooldownUntilMs": 2000 }, { "id": "c" }]
    });
    let output = probe(&["select"], &[], &request.to_string());
    assert_eq!(
        stdout_json(&output),
        json!({
            "accountId": "c",
            "reason": "round_robin",
            "skipped": [{ "accountId": "b", "reason": "cooldown", "retryAtMs": 2000 }]
        })
    );
}

#[test]
fn invalid_input_exits_2_without_echoing_it() {
    let duplicate = json!({
        "nowMs": 1, "target": { "family": "gemini" },
        "accounts": [{ "id": "canary" }, { "id": "canary" }]
    })
    .to_string();
    let relative = [("OPENCODEX_AGY_BIN", "bin/agy")];
    for (args, envs, stdin) in [
        (&[][..], &[][..], ""),
        (&["canary"], &[], ""),
        (&["usage"], &[], ""),
        (&["usage", "--provider", "canary"], &[], ""),
        (
            &["usage", "--provider", "antigravity", "--profile"],
            &[],
            "",
        ),
        (
            &["usage", "--provider", "antigravity", "--profile", ""],
            &[],
            "",
        ),
        (
            &[
                "usage",
                "--provider",
                "antigravity",
                "--provider",
                "antigravity",
            ],
            &[],
            "",
        ),
        (&["usage", "--provider", "antigravity"], &relative[..], ""),
        (
            &["usage", "--provider", "claude"],
            &[("OPENCODEX_CLAUDE_BIN", "canary")][..],
            "",
        ),
        (
            &["usage", "--provider", "codex"],
            &[("OPENCODEX_CODEX_BIN", "canary")][..],
            "",
        ),
        (
            &["usage", "--provider", "muse"],
            &[("OPENCODEX_MUSE_BIN", "canary")][..],
            "",
        ),
        (&["usage", "--provider", "Claude"], &[], ""),
        (&["select", "canary"], &[], ""),
        (&["select"], &[], ""),
        (&["select"], &[], "{\"strategy\":\"canary\"}"),
        (&["select"], &[], duplicate.as_str()),
    ] {
        let output = probe(args, envs, stdin);
        assert_eq!(output.status.code(), Some(2), "{args:?} {stdin}");
        assert!(output.stdout.is_empty(), "{args:?} {stdin}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("Usage:"), "{stderr}");
        assert!(!stderr.contains("canary"), "{stderr}");
    }
    assert!(probe(&["--help"], &[], "").status.success());
}

#[tokio::test]
async fn a_terminated_probe_stops_the_cli_and_cleans_up() {
    let env = TestEnv::new("cli-term");
    let pid_file = env.root.join("leader.pid");
    let binary = env.root.join("agy-cli");
    env.write_executable(
        &binary,
        &format!(
            "#!/bin/sh\n[ \"$1\" = --version ] && {{ echo 1.6.4; exit 0; }}\n\
             echo $$ > {}\nsleep 60\n",
            shell_literal(&pid_file.to_string_lossy())
        ),
    );
    let child = common::process::command(env!("CARGO_BIN_EXE_ocx-acp-probe"))
        .args(["usage", "--provider", "antigravity"])
        .env("OPENCODEX_HOME", &env.opencodex_home)
        .env("OPENCODEX_AGY_BIN", &binary)
        .env("TMPDIR", &env.temp_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let cli = common::wait_for_pid(&pid_file).await;
    let killed = common::process::command("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .unwrap();
    assert!(killed.success());
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(output.stdout.is_empty());
    common::wait_until_gone(cli).await;
    assert_eq!(fs::read_dir(&env.temp_root).unwrap().count(), 0);
}
