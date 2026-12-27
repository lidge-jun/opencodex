#![cfg(unix)]
//! End-to-end tests of the `ocx-acp-probe` binary.

mod common;

use std::fs;
use std::io::Write;
use std::process::{Command, Output, Stdio};

use common::{TestEnv, shell_literal};
use serde_json::{Value, json};

fn probe(args: &[&str], envs: &[(&str, &str)], stdin: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_ocx-acp-probe"))
        .args(args)
        .env_remove("OPENCODEX_AGY_BIN")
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
    let child = Command::new(env!("CARGO_BIN_EXE_ocx-acp-probe"))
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
    let killed = Command::new("kill")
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
