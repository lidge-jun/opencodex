use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use ocx_acp::{
    AGY_ACP_MIN_VERSION, AcpFailureCode, AcpTerminal, DENIED_ENV_KEYS, JsonRpcId, ModelPhase,
    ModelProofError, NdjsonLineDecoder, ProxyConfig, STDERR_LINE_LIMIT, StderrFailureAction,
    StderrScanner, acp_terminal, agy_acp_network_env, agy_acp_probe_env, initialize_frame,
    map_acp_usage, parse_agy_version, parse_config_options, permission_cancelled_frame,
    prove_model, version_at_least,
};
use serde_json::json;

#[test]
fn cargo_and_source_invariants_hold() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let workspace_root = crate_root.parent().expect("workspace root");
    let manifest = fs::read_to_string(crate_root.join("Cargo.toml")).expect("read Cargo.toml");
    let workspace_manifest =
        fs::read_to_string(workspace_root.join("Cargo.toml")).expect("read workspace Cargo.toml");
    let lockfile =
        fs::read_to_string(workspace_root.join("Cargo.lock")).expect("read workspace Cargo.lock");

    assert!(
        workspace_manifest.contains("debug = false"),
        "dev profile must disable debug"
    );
    assert!(
        workspace_manifest.contains("incremental = false"),
        "dev profile must disable incremental"
    );
    assert!(
        manifest.contains("[lints]")
            && manifest.contains("workspace = true")
            && workspace_manifest.contains("[workspace.lints.rust]")
            && workspace_manifest.contains("unsafe_code = \"forbid\""),
        "Cargo.toml must inherit [workspace.lints.rust] unsafe_code = \"forbid\""
    );
    assert!(
        !manifest.contains("preserve_order"),
        "serde_json/preserve_order is forbidden"
    );
    assert!(
        !manifest.contains("agent-client-protocol"),
        "agent-client-protocol crate is forbidden"
    );
    assert!(!lockfile.contains("name = \"agent-client-protocol\""));

    let lib_rs = fs::read_to_string(crate_root.join("src/lib.rs")).expect("read src/lib.rs");
    assert!(
        lib_rs.starts_with("#![forbid(unsafe_code)]"),
        "lib.rs must forbid unsafe_code"
    );

    for entry in fs::read_dir(crate_root.join("src")).expect("read src") {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("rs") {
            continue;
        }
        let src = fs::read_to_string(&path).unwrap();
        let line_count = src.lines().count();
        assert!(
            line_count <= 600,
            "{} has {line_count} lines (must be <= 600)",
            path.display()
        );
        let code_lines: Vec<&str> = src
            .lines()
            .filter(|l| {
                let t = l.trim_start();
                !t.starts_with("//")
            })
            .collect();
        assert!(
            !code_lines.iter().any(|l| l.contains("pre_exec")),
            "{} must not use pre_exec (macOS _os_once_gate_corruption_abort)",
            path.display()
        );
    }
}

#[test]
fn initialize_has_empty_client_capabilities_and_permission_always_cancels() {
    let init = initialize_frame(&JsonRpcId::Number(1), "2.35.0");
    assert_eq!(init["params"]["protocolVersion"], json!(1));
    assert_eq!(init["params"]["clientCapabilities"], json!({}));

    let cancel = permission_cancelled_frame(&JsonRpcId::String("p-42".to_string()));
    assert_eq!(
        cancel,
        json!({
            "jsonrpc": "2.0",
            "id": "p-42",
            "result": { "outcome": { "outcome": "cancelled" } }
        })
    );
}

#[test]
fn env_builders_scrub_all_16_denied_keys_and_validate_proxy() {
    assert_eq!(DENIED_ENV_KEYS.len(), 16);
    let mut host = BTreeMap::new();
    host.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
    host.insert("HOME".to_string(), "/home/tester".to_string());
    host.insert("OPENAI_API_KEY".to_string(), "sk-secret".to_string());
    for key in DENIED_ENV_KEYS {
        host.insert(key.to_string(), "bad".to_string());
    }
    let tmp = Path::new("/tmp/ocx-unit-tmp");
    let probe = agy_acp_probe_env(tmp, &host);
    for key in DENIED_ENV_KEYS {
        assert!(!probe.contains_key(key), "probe leaked {key}");
    }
    assert!(!probe.contains_key("OPENAI_API_KEY"));
    assert_eq!(probe.get("NO_COLOR").map(String::as_str), Some("1"));
    assert_eq!(
        probe.get("AGY_CLI_DISABLE_AUTO_UPDATE").map(String::as_str),
        Some("1")
    );

    // Invalid proxy URL fails closed.
    let bad = agy_acp_network_env(
        tmp,
        &ProxyConfig::Explicit {
            proxy_url: "ftp://invalid.proxy".to_string(),
            no_proxy: vec![],
        },
        &host,
    );
    assert!(bad.is_err());

    // Valid SOCKS5 sets ALL_PROXY + loopback NO_PROXY.
    let ok = agy_acp_network_env(
        tmp,
        &ProxyConfig::Explicit {
            proxy_url: "socks5://127.0.0.1:1080".to_string(),
            no_proxy: vec!["corp.internal".to_string()],
        },
        &host,
    )
    .expect("valid socks5 proxy");
    assert_eq!(
        ok.get("ALL_PROXY").map(String::as_str),
        Some("socks5://127.0.0.1:1080")
    );
    assert!(ok.get("NO_PROXY").unwrap().contains("127.0.0.1"));
    assert!(ok.get("NO_PROXY").unwrap().contains("corp.internal"));
    for key in DENIED_ENV_KEYS {
        assert!(!ok.contains_key(key), "network env leaked {key}");
    }
}

#[test]
fn stderr_scanner_enforces_32kib_cap_and_classifies_failures() {
    let mut scanner = StderrScanner::new();
    let mut actions = Vec::new();

    // Split a >32 KiB line across multiple chunks: must drop without exceeding 32 KiB.
    let chunk = vec![b'a'; 10_000];
    for _ in 0..5 {
        scanner.push_chunk(&chunk, |a| actions.push(a));
    }
    scanner.push_chunk(b"\n", |a| actions.push(a));
    assert!(scanner.stats().peak_buffered_bytes <= STDERR_LINE_LIMIT);
    assert_eq!(scanner.stats().dropped_oversize_lines, 1);
    assert!(actions.is_empty());

    // After newline, normal harness failure line is still detected.
    scanner.push_chunk(
        b"E1219 05:00:00.123456 77 server.py:12] Agent connection lost for session s-1\n",
        |a| actions.push(a),
    );
    assert_eq!(actions, vec![StderrFailureAction::Fail]);

    // Corrupted thinking signature retires session.
    actions.clear();
    scanner.push_chunk(
        b"ERROR: thought_signature verification failed for history\n",
        |a| actions.push(a),
    );
    assert_eq!(actions, vec![StderrFailureAction::FailAndRetire]);

    // Quota exhaustion on stderr is ignored (handled cleanly by RPC reply).
    actions.clear();
    scanner.push_chunk(b"ERROR: HTTP 429 RESOURCE_EXHAUSTED\n", |a| actions.push(a));
    assert!(actions.is_empty());
}

#[test]
fn model_proof_rejects_disallowed_families_and_mid_turn_switch() {
    let raw = json!([{
        "id": "model",
        "name": "Model",
        "category": "model",
        "type": "select",
        "currentValue": "gemini-4-argon",
        "options": [
            { "value": "gemini-4-argon", "name": "Gemini 4 Argon" },
            { "value": "claude-sonnet-4", "name": "Claude Sonnet 4" },
            { "value": "gpt-5", "name": "GPT 5" }
        ]
    }]);
    let state = parse_config_options(Some(&raw)).expect("valid configOptions");
    assert!(prove_model(&state, ModelPhase::Initial, Some("gemini-4-argon")).is_ok());
    assert!(prove_model(&state, ModelPhase::Initial, Some("claude-sonnet-4")).is_ok());
    assert_eq!(
        prove_model(&state, ModelPhase::Initial, Some("gpt-5")).unwrap_err(),
        ModelProofError::RequestedNotOffered
    );
    assert_eq!(
        prove_model(&state, ModelPhase::Selected, Some("claude-sonnet-4")).unwrap_err(),
        ModelProofError::NotRequested
    );
}

#[test]
fn decoder_bom_and_version_and_usage_contracts() {
    let mut dec = NdjsonLineDecoder::new();
    let payload = [
        &[0xEF, 0xBB, 0xBF][..],
        b"banner line\n",
        &[0xEF, 0xBB, 0xBF][..],
        b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n",
    ]
    .concat();
    let frames = dec.push_bytes(&payload).expect("BOM frames decode");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["result"]["ok"], json!(true));

    assert_eq!(parse_agy_version("1.5.3\n"), Some((1, 5, 3)));
    assert_eq!(
        parse_agy_version("agy_acp_server_1.6.0-rc.1"),
        Some((1, 6, 0))
    );
    assert_eq!(parse_agy_version("dependency 9.9.9"), None);
    assert!(version_at_least((1, 5, 3), AGY_ACP_MIN_VERSION));
    assert!(!version_at_least((1, 5, 2), AGY_ACP_MIN_VERSION));

    let usage = map_acp_usage(Some(&json!({
        "inputTokens": 100,
        "cachedReadTokens": 40,
        "cachedWriteTokens": 10,
        "outputTokens": 25,
        "thoughtTokens": 5
    })))
    .expect("mapped usage");
    assert_eq!(usage.input_tokens, 150);
    assert_eq!(usage.output_tokens, 25);
    assert_eq!(usage.reasoning_output_tokens, Some(5));

    assert_eq!(
        acp_terminal(Some("end_turn"), false),
        AcpTerminal::Done { max_tokens: false }
    );
    assert_eq!(
        acp_terminal(Some("max_tokens"), false),
        AcpTerminal::Done { max_tokens: true }
    );
    assert_eq!(acp_terminal(Some("refusal"), false), AcpTerminal::Refusal);
    assert_eq!(acp_terminal(Some("cancelled"), true), AcpTerminal::Aborted);
    assert_eq!(
        acp_terminal(Some("cancelled"), false),
        AcpTerminal::Error(AcpFailureCode::Cancelled)
    );
    assert_eq!(
        acp_terminal(Some("unknown"), false),
        AcpTerminal::Error(AcpFailureCode::Protocol)
    );
}
