mod common;

use std::fs;
use std::io;
use std::process::Stdio;

use hyper::{Method, StatusCode};
use ocx_host::config::HostConfig;
use serde_json::Value;

use common::{TestHome, send_http, spawn_host};

#[tokio::test]
async fn e1_healthz_exposes_build_sha_and_build_dirty() {
    let home = TestHome::new("e1_healthz");
    let server = spawn_host(&home, HostConfig::default()).await;

    let (status, _, body) = send_http(server.port(), Method::GET, "/healthz", None, None).await;
    assert_eq!(status, StatusCode::OK);
    let parsed: Value = serde_json::from_slice(&body).expect("valid healthz json");
    assert_eq!(parsed["status"], "ok");
    assert_eq!(parsed["engine"], "rust-m1");

    let build_sha = parsed["buildSha"]
        .as_str()
        .expect("buildSha must be string");
    assert!(
        build_sha == "unknown"
            || (build_sha.len() == 40 && build_sha.bytes().all(|b| b.is_ascii_hexdigit())),
        "unexpected buildSha: {build_sha}"
    );
    let build_sha_source = parsed["buildShaSource"]
        .as_str()
        .expect("buildShaSource must be string");
    assert!(
        matches!(build_sha_source, "git" | "env"),
        "unexpected buildShaSource: {build_sha_source}"
    );
    assert!(
        parsed["buildDirty"].is_boolean(),
        "buildDirty must be boolean: {parsed}"
    );
    server.shutdown().await;
}

#[test]
fn e5_config_rejects_unsupported_and_unknown_fields_fail_closed() {
    let cases = [
        (r#"{"upstreamWebsocket": true}"#, "upstreamWebsocket"),
        (r#"{"retryOnReset": true}"#, "retryOnReset"),
        (
            r#"{"retryOnReset": {"enabled": true, "replacements": 1}}"#,
            "retryOnReset",
        ),
        (r#"{"bogusUnsupportedKey": 1}"#, "unknown field"),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "bogusProviderKey": true}}}"#,
            "unknown field",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "authMode": "oauth"}}}"#,
            "authMode",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "adapter": "anthropic"}}}"#,
            "adapter",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "upstreamWebsocket": true}}}"#,
            "upstreamWebsocket",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "retryOnReset": true}}}"#,
            "retryOnReset",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "transientRetryOn5xx": {"attempts": 0}}}}"#,
            "attempts",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "transientRetryOn5xx": {"attempts": 11}}}}"#,
            "attempts",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "transientRetryOn5xx": {"bogus": 1}}}}"#,
            "unknown field",
        ),
    ];

    for (raw, expected_substr) in cases {
        let err = HostConfig::parse_and_validate(raw)
            .expect_err(&format!("expected failure for config: {raw}"));
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "config: {raw}");
        assert!(
            err.to_string().contains(expected_substr),
            "expected '{expected_substr}' in error '{err}' for config: {raw}"
        );
    }
}

#[test]
fn e5_config_accepts_legitimate_m1_engine_runner_config() {
    // Matches native/ocx-e2e/verifier/engine-runner.ts `buildIsolatedConfig`.
    let valid_m1 = r#"{
        "hostname": "127.0.0.1",
        "port": 0,
        "defaultProvider": "p1",
        "providers": {
            "p1": {
                "adapter": "openai-responses",
                "baseUrl": "http://127.0.0.1:18080/p1/v1",
                "authMode": "key",
                "apiKey": "synth-key",
                "allowPrivateNetwork": true,
                "upstreamWebsocket": false,
                "transientRetryOn5xx": {
                    "enabled": true,
                    "attempts": 1
                }
            },
            "p2": {
                "adapter": "openai-responses",
                "baseUrl": "http://127.0.0.1:18080/p2/v1",
                "authMode": "key",
                "apiKey": "synth-key",
                "allowPrivateNetwork": true,
                "upstreamWebsocket": false,
                "retryOnReset": false,
                "transientRetryOn5xx": {
                    "enabled": true,
                    "attempts": 3
                }
            }
        },
        "combos": {
            "ov": {
                "strategy": "failover",
                "waitForCooldownMs": 0,
                "targets": [
                    { "provider": "p1", "model": "m-combo-fail" },
                    { "provider": "p2", "model": "m2" }
                ]
            }
        }
    }"#;

    let cfg = HostConfig::parse_and_validate(valid_m1).expect("valid M1 config must succeed");
    assert_eq!(cfg.default_provider.as_deref(), Some("p1"));
    assert_eq!(cfg.providers.len(), 2);
    assert_eq!(cfg.combos.len(), 1);
}

#[test]
fn e5_binary_refuses_startup_on_unsupported_config_json() {
    let home = TestHome::new("e5_bin_fail");
    fs::write(
        home.dir.join("config.json"),
        r#"{"upstreamWebsocket": true}"#,
    )
    .unwrap();

    let out = common::process::command(env!("CARGO_BIN_EXE_ocx-host"))
        .args(["--port", "0"])
        .env("OPENCODEX_HOME", &home.dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("run ocx-host");

    assert!(!out.status.success(), "ocx-host must exit non-zero");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("upstreamWebsocket"),
        "stderr should explain rejection: {stderr}"
    );
}

#[test]
fn p13_02_build_rs_marks_dirty_for_any_workspace_dependency_crate() {
    let home = TestHome::new("p13_02_build_dirty");
    let repo = home.dir.join("repo");
    let native = repo.join("native");
    let host_dir = native.join("ocx-host");
    let proto_dir = native.join("ocx-protocol");
    let direct_dep_dir = native.join("ocx-dep-direct");
    let transitive_dep_dir = native.join("ocx-dep-transitive");
    let ws_dep_dir = native.join("ocx-dep-workspace");
    let multiline_dep_dir = native.join("ocx-dep-multiline");
    let ws_dotted_dir = native.join("ocx-dep-ws-dotted");
    let ws_quoted_dir = native.join("ocx-dep-ws-quoted");
    let patched_dep_dir = native.join("ocx-dep-patched");
    let unrelated_dir = native.join("ocx-unrelated");

    for dir in [
        &host_dir,
        &proto_dir,
        &direct_dep_dir,
        &transitive_dep_dir,
        &ws_dep_dir,
        &multiline_dep_dir,
        &ws_dotted_dir,
        &ws_quoted_dir,
        &patched_dep_dir,
        &unrelated_dir,
    ] {
        fs::create_dir_all(dir.join("src")).expect("create src dir");
    }

    fs::write(
        native.join("Cargo.toml"),
        r#"[workspace]
resolver = "2"
members = [
  "ocx-host",
  "ocx-protocol",
  "ocx-dep-direct",
  "ocx-dep-transitive",
  "ocx-dep-workspace",
  "ocx-dep-multiline",
  "ocx-dep-ws-dotted",
  "ocx-dep-ws-quoted",
  "ocx-dep-patched",
  "ocx-unrelated",
]

[workspace.dependencies]
ocx-dep-workspace = { path = "ocx-dep-workspace" }
ocx-dep-ws-dotted.path = "ocx-dep-ws-dotted"
"ocx-dep-ws-quoted" = {
  path = "ocx-dep-ws-quoted",
  features = [
    "f1",
  ],
}
"#,
    )
    .unwrap();
    fs::write(native.join("Cargo.lock"), "version = 4\n").unwrap();
    fs::write(
        host_dir.join("Cargo.toml"),
        r#"[package]
name = "ocx-host"
version = "0.1.0"
edition = "2024"

[dependencies]
ocx-protocol = { path = "../ocx-protocol" }
ocx-dep-direct = { path = "../ocx-dep-direct" }
ocx-dep-workspace = { workspace = true }
ocx-dep-multiline = {
  path = "../ocx-dep-multiline",
  features = [
    "alpha",
  ],
}
ocx-dep-ws-dotted = {
  workspace = true,
  features = [
    "beta",
  ],
}
ocx-dep-ws-quoted.workspace = true

[patch."https://example.test/org/repo"]
ocx-dep-patched = { path = "../ocx-dep-patched" }
"#,
    )
    .unwrap();
    fs::write(host_dir.join("src/lib.rs"), "pub fn host() {}\n").unwrap();
    fs::copy(
        concat!(env!("CARGO_MANIFEST_DIR"), "/build.rs"),
        host_dir.join("build.rs"),
    )
    .unwrap();

    fs::write(
        proto_dir.join("Cargo.toml"),
        r#"[package]
name = "ocx-protocol"
version = "0.1.0"
edition = "2024"

[dependencies.ocx-dep-transitive]
path = "../ocx-dep-transitive"
"#,
    )
    .unwrap();
    fs::write(proto_dir.join("src/lib.rs"), "pub fn proto() {}\n").unwrap();

    for (dir, name) in [
        (&direct_dep_dir, "ocx-dep-direct"),
        (&transitive_dep_dir, "ocx-dep-transitive"),
        (&ws_dep_dir, "ocx-dep-workspace"),
        (&multiline_dep_dir, "ocx-dep-multiline"),
        (&ws_dotted_dir, "ocx-dep-ws-dotted"),
        (&ws_quoted_dir, "ocx-dep-ws-quoted"),
        (&patched_dep_dir, "ocx-dep-patched"),
        (&unrelated_dir, "ocx-unrelated"),
    ] {
        fs::write(
            dir.join("Cargo.toml"),
            format!("[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nedition = \"2024\"\n"),
        )
        .unwrap();
        fs::write(dir.join("src/lib.rs"), "pub fn marker() -> u8 { 1 }\n").unwrap();
    }

    let scrub_git_env = |cmd: &mut std::process::Command| {
        for (key, _) in std::env::vars_os() {
            if let Some(name) = key.to_str() {
                let upper = name.to_ascii_uppercase();
                if upper.starts_with("GIT_") {
                    cmd.env_remove(&key);
                }
            }
        }
    };

    let git = |args: &[&str]| {
        let mut cmd = common::process::command("git");
        scrub_git_env(&mut cmd);
        let fixture_email = format!("{}@{}", "fixture", "example.test");
        let out = cmd
            .args(args)
            .current_dir(&repo)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "OpenCodex Fixture")
            .env("GIT_AUTHOR_EMAIL", &fixture_email)
            .env("GIT_COMMITTER_NAME", "OpenCodex Fixture")
            .env("GIT_COMMITTER_EMAIL", &fixture_email)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    git(&["init", "--quiet"]);
    git(&["add", "-A"]);
    git(&["commit", "--quiet", "-m", "initial"]);

    let bin_path = home.dir.join(if cfg!(windows) {
        "ocx_host_build_probe.exe"
    } else {
        "ocx_host_build_probe"
    });
    let rustc_out = common::process::command("rustc")
        .args(["--edition=2024", "-o"])
        .arg(&bin_path)
        .arg(host_dir.join("build.rs"))
        .output()
        .expect("compile build.rs");
    assert!(
        rustc_out.status.success(),
        "rustc build.rs failed: {}",
        String::from_utf8_lossy(&rustc_out.stderr)
    );

    let run_build_rs = || -> String {
        let mut cmd = common::process::command(&bin_path);
        scrub_git_env(&mut cmd);
        cmd.env_remove("OCX_BUILD_SHA");
        cmd.env_remove("OCX_BUILD_DIRTY");
        let out = cmd
            .env("CARGO_MANIFEST_DIR", &host_dir)
            .current_dir(&host_dir)
            .output()
            .expect("run build.rs");
        assert!(
            out.status.success(),
            "build.rs exited non-zero: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).expect("utf8 stdout")
    };

    let clean_out = run_build_rs();
    assert!(
        clean_out.contains("cargo:rustc-env=OCX_BUILD_DIRTY=false"),
        "clean workspace must report buildDirty=false:\n{clean_out}"
    );
    for dep_name in [
        "ocx-dep-direct",
        "ocx-dep-transitive",
        "ocx-dep-workspace",
        "ocx-dep-multiline",
        "ocx-dep-ws-dotted",
        "ocx-dep-ws-quoted",
        "ocx-dep-patched",
    ] {
        assert!(
            clean_out.contains(&format!("{dep_name}/src"))
                || clean_out.contains(&format!("{dep_name}\\src")),
            "clean build.rs must emit rerun hint for {dep_name}:\n{clean_out}"
        );
    }

    for (label, target) in [
        ("direct dependency", direct_dep_dir.join("src/lib.rs")),
        (
            "transitive dependency",
            transitive_dep_dir.join("src/lib.rs"),
        ),
        ("workspace dependency", ws_dep_dir.join("src/lib.rs")),
        ("multiline inline dep", multiline_dep_dir.join("src/lib.rs")),
        ("dotted workspace dep", ws_dotted_dir.join("src/lib.rs")),
        ("quoted workspace dep", ws_quoted_dir.join("src/lib.rs")),
        ("url-patched dep", patched_dep_dir.join("src/lib.rs")),
    ] {
        fs::write(&target, "pub fn marker() -> u8 { 2 }\n").unwrap();
        let dirty_out = run_build_rs();
        assert!(
            dirty_out.contains("cargo:rustc-env=OCX_BUILD_DIRTY=true"),
            "modifying {label} must flip OCX_BUILD_DIRTY to true:\n{dirty_out}"
        );
        fs::write(&target, "pub fn marker() -> u8 { 1 }\n").unwrap();
        let restored_out = run_build_rs();
        assert!(
            restored_out.contains("cargo:rustc-env=OCX_BUILD_DIRTY=false"),
            "restoring {label} must return OCX_BUILD_DIRTY to false:\n{restored_out}"
        );
    }

    let direct_lib = direct_dep_dir.join("src/lib.rs");
    fs::remove_file(&direct_lib).unwrap();
    let deleted_out = run_build_rs();
    assert!(
        deleted_out.contains("cargo:rustc-env=OCX_BUILD_DIRTY=true"),
        "deleting a tracked file in a workspace dependency must flip OCX_BUILD_DIRTY to true:\n{deleted_out}"
    );
    fs::write(&direct_lib, "pub fn marker() -> u8 { 1 }\n").unwrap();

    fs::write(
        unrelated_dir.join("src/lib.rs"),
        "pub fn marker() -> u8 { 9 }\n",
    )
    .unwrap();
    let unrelated_out = run_build_rs();
    assert!(
        unrelated_out.contains("cargo:rustc-env=OCX_BUILD_DIRTY=false"),
        "modifying an unrelated crate must keep OCX_BUILD_DIRTY=false:\n{unrelated_out}"
    );
}
