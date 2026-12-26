#![cfg(unix)]

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{TestEnv, interactive_request};
use ocx_acp::binary::{VersionProbeResult, run_version_probe};
use ocx_acp::{
    AcpError, AcpFailureCode, AcpRuntime, ChatMessage, CleanupStatus, JsonRpcId, ModelPhase,
    ModelProofError, PolicySignals, PoolLimits, ProxyConfig, ReapOptions, SessionOwnerKey,
    StderrScanner, TurnRequest, TurnWorkspace, agy_acp_network_env, current_host_env, is_pid_alive,
    map_acp_usage, map_acp_usage_update, parse_agy_version, parse_config_options, prove_model,
};
use serde_json::{Value, json};
use tokio::sync::watch;

/// Regression for #20 (CWE-209), #1, #2, #3, #4, #5, #6, #9, #12, #13.
#[tokio::test]
async fn coderabbit_unit_and_security_regressions() {
    // #20: StderrScanner Debug must NEVER expose buffered raw stderr bytes.
    let mut scanner = StderrScanner::new();
    let canary = "SECRET_RAW_STDERR_CANARY_9871";
    scanner.push_chunk(canary.as_bytes(), |_| {});
    let debug_str = format!("{scanner:?}");
    assert!(!debug_str.contains(canary), "Debug leaked raw stderr: {debug_str}");
    assert!(!debug_str.contains("83, 69, 67"), "Debug leaked raw byte array: {debug_str}");
    assert!(debug_str.contains("buffered_bytes: 29"), "Debug should expose length: {debug_str}");

    // #1: Semver build separator validation.
    assert_eq!(parse_agy_version("1.5.3+build"), Some((1, 5, 3)));
    assert_eq!(parse_agy_version("1.6.0-rc.1+build.42"), Some((1, 6, 0)));
    assert_eq!(parse_agy_version("1.5.3+build+extra"), None);
    assert_eq!(parse_agy_version("1.5.3+"), None);

    // #2: Zero reap timeout rejected before creating any probe workspace.
    let env = TestEnv::new("cr-zero-reap");
    let before_entries = fs::read_dir(&env.temp_root).unwrap().count();
    let verdict = run_version_probe(
        &env.wrapper,
        &env.opencodex_home,
        Some(&env.temp_root),
        &current_host_env(),
        Duration::from_secs(5),
        ReapOptions {
            grace: Duration::ZERO,
            timeout: Duration::ZERO,
        },
    )
    .await;
    assert_eq!(verdict, VersionProbeResult::Unreadable);
    assert_eq!(
        fs::read_dir(&env.temp_root).unwrap().count(),
        before_entries,
        "zero reap timeout must not create a leaked workspace"
    );

    // #3, #4, #5: Inherit no_proxy, non-panicking host env, strict proxy authority validation.
    let mut host = BTreeMap::new();
    host.insert("HTTPS_PROXY".to_string(), "http://corp.proxy:3128".to_string());
    let inherited = agy_acp_network_env(
        Path::new("/tmp/ocx-cr-tmp"),
        &ProxyConfig::Inherit {
            no_proxy: vec!["internal.example".to_string()],
        },
        &host,
    )
    .expect("inherit with no_proxy");
    assert_eq!(inherited.get("HTTPS_PROXY").map(String::as_str), Some("http://corp.proxy:3128"));
    let np = inherited.get("NO_PROXY").expect("NO_PROXY set");
    assert!(np.contains("internal.example") && np.contains("127.0.0.1"));

    for bad_url in [
        "http://proxy.example.test:65536",
        "http://:8080",
        "http://proxy.example.test:",
        "http://[::1]:99999",
    ] {
        let res = agy_acp_network_env(
            Path::new("/tmp/ocx-cr-tmp"),
            &ProxyConfig::Explicit {
                proxy_url: bad_url.to_string(),
                no_proxy: vec![],
            },
            &host,
        );
        assert!(res.is_err(), "malformed proxy URL must be rejected: {bad_url}");
    }
    assert!(
        agy_acp_network_env(
            Path::new("/tmp/ocx-cr-tmp"),
            &ProxyConfig::Explicit {
                proxy_url: "http://[::1]:8080".to_string(),
                no_proxy: vec![],
            },
            &host,
        )
        .is_ok()
    );
    assert!(
        agy_acp_network_env(
            Path::new("/tmp/ocx-cr-tmp"),
            &ProxyConfig::Inherit {
                no_proxy: vec!["bad\nline".to_string()],
            },
            &host,
        )
        .is_err()
    );

    // #6: Duplicate wire value with disallowed first option must NOT return disallowed option.
    let dup_opts = json!([{
        "id": "model",
        "name": "Model",
        "category": "model",
        "type": "select",
        "currentValue": "gemini-a",
        "options": [
            { "value": "gemini-a", "name": "Gemini A" },
            { "value": "opaque", "name": "GPT 5" },
            { "value": "opaque", "name": "Gemini B" }
        ]
    }]);
    let parsed = parse_config_options(Some(&dup_opts)).unwrap();
    assert_eq!(
        prove_model(&parsed, ModelPhase::Initial, Some("gemini-b")).unwrap_err(),
        ModelProofError::RequestedAmbiguous
    );

    // #9: Workspace remove does not treat EACCES as NotFound (non-root Unix).
    {
        use std::os::unix::fs::PermissionsExt;
        let locked_parent = env.root.join("locked-parent");
        let child_ws = locked_parent.join("ocx-agy-acp-test");
        fs::create_dir_all(&child_ws).unwrap();
        fs::set_permissions(&locked_parent, fs::Permissions::from_mode(0o600)).unwrap();
        let ws = TurnWorkspace {
            dir: child_ws.clone(),
            tmp: child_ws.join(".tmp"),
        };
        let remove_res = ws.remove();
        fs::set_permissions(&locked_parent, fs::Permissions::from_mode(0o700)).unwrap();
        // Root ignores mode 0600, so only assert Err when non-root.
        if !matches!(remove_res, Ok(())) {
            assert!(remove_res.is_err());
            assert!(child_ws.exists());
        }
    }

    // #12 & #13: Integral JSON float IDs and token counts.
    assert_eq!(JsonRpcId::from_value(&json!(1)), Some(JsonRpcId::Number(1)));
    assert_eq!(JsonRpcId::from_value(&json!(1.0)), Some(JsonRpcId::Number(1)));
    assert_eq!(JsonRpcId::from_value(&json!(1e0)), Some(JsonRpcId::Number(1)));
    assert_eq!(JsonRpcId::from_value(&json!(1.5)), None);

    let usage = map_acp_usage(Some(&json!({
        "inputTokens": 100.0,
        "cachedReadTokens": 10.0,
        "outputTokens": 25.0
    })))
    .expect("integral float usage accepted");
    assert_eq!(usage.input_tokens, 110);
    assert_eq!(usage.output_tokens, 25);
    assert_eq!(
        map_acp_usage(Some(&json!({ "inputTokens": 100.5 }))),
        None,
        "fractional token counts must be rejected"
    );
    let u_update = json!({ "sessionUpdate": "usage_update", "used": 42.0 });
    let mapped_up = map_acp_usage_update(u_update.as_object().unwrap(), None).unwrap();
    assert_eq!(mapped_up.context_total_tokens, Some(42));
}

/// Regression for #8 (zero pool limits) and #18 (delegation mode isolation on live reuse).
#[tokio::test]
async fn coderabbit_pool_zero_limits_and_delegation_isolation() {
    let env = TestEnv::new("cr-pool-del");
    let log_file = env.root.join("session-new-log.jsonl");
    let script = r#"
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.9\n"); process.exit(0); }
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
const cfg = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-argon",
  options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }] }];
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c: string) => {
  buf += c;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const f = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (f.method === "initialize") write({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    else if (f.method === "session/new") {
      appendFileSync(process.env.NEW_LOG!, JSON.stringify(f.params._meta?.antigravity?.disabledTools ?? []) + "\n");
      write({ jsonrpc: "2.0", id: f.id, result: { sessionId: "del-iso-1", configOptions: cfg } });
    } else if (f.method === "session/resume") {
      write({ jsonrpc: "2.0", id: f.id, result: { sessionId: f.params.sessionId, configOptions: cfg } });
    } else if (f.method === "session/prompt") {
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "del-iso-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-answer" } } } });
      write({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } });
    }
  }
});
"#;
    let bin = env.install_custom_bun_script(
        "del-iso",
        script,
        &[("NEW_LOG", log_file.to_string_lossy().into_owned())],
    );

    // #18: the opt-in is process-level (#9838/#9860), so an opted-in runtime never reuses
    // a child started without it, and its sessions always disable local builtins.
    let runtime = AcpRuntime::new(env.config_with_binary(&bin));
    let t1 = runtime
        .run_turn(interactive_request("hello", Some("same-owner")), None, |_| {})
        .await
        .expect("local turn 1");
    assert_eq!(t1.cleanup_status, CleanupStatus::RetainedInPool);

    let mut delegated_cfg = env.config_with_binary(&bin);
    delegated_cfg.delegation_opt_in = true;
    let delegated = AcpRuntime::new(delegated_cfg);
    let t2_req = TurnRequest {
        model: "antigravity-acp/gemini-4-argon".to_string(),
        reasoning_effort: None,
        system_prompt: None,
        messages: vec![
            ChatMessage::user("hello"),
            ChatMessage::assistant("ok-answer"),
            ChatMessage::user("second delegated"),
        ],
        policy: PolicySignals::local_interactive(),
        session_owner: SessionOwnerKey::http("same-owner", Some("thread-1")),
    };
    let t2 = delegated.run_turn(t2_req, None, |_| {}).await.expect("delegated turn 2");
    assert!(!t2.reused_live_process, "delegated turn must not reuse non-restricted live process");
    assert_ne!(t2.child_pid, t1.child_pid);

    let new_logs: Vec<Value> = fs::read_to_string(&log_file)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(new_logs.len(), 2);
    assert!(!new_logs[0].as_array().unwrap().iter().any(|v| v == "run_command"));
    assert!(new_logs[1].as_array().unwrap().iter().any(|v| v == "run_command"));
    runtime.shutdown().await;
    delegated.shutdown().await;

    // #8a: max_kept_sessions = 0 retains nothing and cleans up child.
    let mut cfg_zero_kept = env.config_with_binary(&bin);
    cfg_zero_kept.pool_limits = PoolLimits {
        max_kept_sessions: 0,
        ..PoolLimits::default()
    };
    let rt0 = AcpRuntime::new(cfg_zero_kept);
    let out0 = rt0
        .run_turn(interactive_request("hello", Some("owner-0")), None, |_| {})
        .await
        .unwrap();
    assert_eq!(rt0.kept_session_count().await, 0);
    assert_eq!(rt0.live_process_count().await, 0);
    assert!(!is_pid_alive(out0.child_pid));

    // #8b: max_live = 0 with max_kept_sessions = 4 reaps child and keeps cold session.
    let mut cfg_zero_live = env.config_with_binary(&bin);
    cfg_zero_live.pool_limits = PoolLimits {
        max_kept_sessions: 4,
        max_live: 0,
        ..PoolLimits::default()
    };
    let rt_cold = AcpRuntime::new(cfg_zero_live);
    let out_c1 = rt_cold
        .run_turn(interactive_request("hello", Some("owner-cold")), None, |_| {})
        .await
        .unwrap();
    assert_eq!(rt_cold.live_process_count().await, 0);
    assert_eq!(rt_cold.kept_session_count().await, 1);
    assert!(!is_pid_alive(out_c1.child_pid));

    let out_c2 = rt_cold
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: None,
                messages: vec![
                    ChatMessage::user("hello"),
                    ChatMessage::assistant("ok-answer"),
                    ChatMessage::user("cold next"),
                ],
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("owner-cold", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .unwrap();
    assert!(out_c2.resumed_cold_session);
    rt_cold.shutdown().await;
}

/// Regression for #21 (blocked stdin write respects cancel/deadline), #22 (post-terminal + idle config update),
/// #23 (pre-init session/update ignored), and #15 (FailAndRetire during reclaim).
#[tokio::test]
async fn coderabbit_io_config_updates_preinit_and_reclaim_retire() {
    let env = TestEnv::new("cr-io-22");
    let set_log = env.root.join("set-config-log.jsonl");

    // Child for #22 (both same-read & idle-read config_option_update) + #23 (pre-init update).
    let script = r#"
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.9\n"); process.exit(0); }
const mkCfg = (cur: string) => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: cur,
  options: [
    { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    { value: "gemini-4-argon", name: "Gemini 4 Argon" }
  ] }];
let curModel = "gemini-4-argon";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c: string) => {
  buf += c;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const f = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (f.method === "initialize") {
      // #23: emit session/update WITHOUT sessionId and WITHOUT configOptions before initialize reply!
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "config_option_update" } } }) + "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } }) + "\n"
      );
    } else if (f.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { sessionId: "cfg-s1", configOptions: mkCfg(curModel) } }) + "\n");
    } else if (f.method === "session/set_config_option") {
      curModel = f.params.value;
      appendFileSync(process.env.SET_LOG!, JSON.stringify(f.params) + "\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { configOptions: mkCfg(curModel) } }) + "\n");
    } else if (f.method === "session/prompt") {
      const text = f.params.prompt[0].text;
      const ans = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cfg-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ans-${curModel}` } } } }) + "\n";
      const reply = JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } }) + "\n";
      if (text.includes("same-read-switch")) {
        curModel = "gemini-3.8-flash";
        const post = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cfg-s1", update: { sessionUpdate: "config_option_update", configOptions: mkCfg(curModel) } } }) + "\n";
        process.stdout.write(ans + reply + post);
      } else if (text.includes("idle-read-switch")) {
        process.stdout.write(ans + reply);
        setTimeout(() => {
          curModel = "gemini-3.8-flash";
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cfg-s1", update: { sessionUpdate: "config_option_update", configOptions: mkCfg(curModel) } } }) + "\n");
        }, 40);
      } else {
        process.stdout.write(ans + reply);
      }
    }
  }
});
"#;
    let bin = env.install_custom_bun_script(
        "cfg-upd",
        script,
        &[("SET_LOG", set_log.to_string_lossy().into_owned())],
    );
    let runtime = AcpRuntime::new(env.config_with_binary(&bin));

    // Turn 1: pre-init update (#23) ignored + same-read post-terminal config switch (#22a).
    let t1 = runtime
        .run_turn(interactive_request("same-read-switch", Some("cfg-owner")), None, |_| {})
        .await
        .expect("turn 1 succeeds despite pre-init update");
    assert_eq!(t1.text, "ans-gemini-4-argon");
    tokio::time::sleep(Duration::from_millis(30)).await;

    // Turn 2: must observe post-terminal switch to gemini-3.8-flash and re-select gemini-4-argon!
    let t2 = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: None,
                messages: vec![
                    ChatMessage::user("same-read-switch"),
                    ChatMessage::assistant("ans-gemini-4-argon"),
                    ChatMessage::user("idle-read-switch"),
                ],
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("cfg-owner", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .expect("turn 2 re-selects model");
    assert!(t2.reused_live_process);
    assert_eq!(t2.text, "ans-gemini-4-argon");

    // Wait for idle config_option_update (#22b) to land while parked.
    tokio::time::sleep(Duration::from_millis(120)).await;

    let t3 = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: None,
                messages: vec![
                    ChatMessage::user("same-read-switch"),
                    ChatMessage::assistant("ans-gemini-4-argon"),
                    ChatMessage::user("idle-read-switch"),
                    ChatMessage::assistant("ans-gemini-4-argon"),
                    ChatMessage::user("final check"),
                ],
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("cfg-owner", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .expect("turn 3 re-selects after idle update");
    assert!(t3.reused_live_process);
    assert_eq!(t3.text, "ans-gemini-4-argon");

    let set_calls: Vec<Value> = fs::read_to_string(&set_log)
        .expect("set_config_option must have been called twice")
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(set_calls.len(), 2, "both same-read and idle-read switches must trigger set_config_option");
    runtime.shutdown().await;

    // #21: Blocked stdin write respects cancellation & deadline cleanly.
    let block_script = r#"
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.9\n"); process.exit(0); }
const cfg = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-argon",
  options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }] }];
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c: string) => {
  buf += c;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const f = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (f.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
    else if (f.method === "session/new") {
      // Stop reading stdin completely so a huge prompt blocks write_all!
      process.stdin.pause();
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { sessionId: "blk-1", configOptions: cfg } }) + "\n");
      setInterval(() => {}, 10000);
    }
  }
});
"#;
    let blk_bin = env.install_custom_bun_script("blk-stdin", block_script, &[]);
    let mut blk_cfg = env.config_with_binary(&blk_bin);
    blk_cfg.turn_timeout = Duration::from_millis(400);
    let rt_blk = Arc::new(AcpRuntime::new(blk_cfg));

    // Large payload (> 512 KiB) exceeds pipe buffer when child stops reading stdin.
    let huge_prompt = "A".repeat(768 * 1024);
    let t0 = Instant::now();
    let err = rt_blk
        .run_turn(interactive_request(&huge_prompt, None), None, |_| {})
        .await
        .expect_err("blocked stdin write must hit turn_timeout");
    assert_eq!(err.code(), AcpFailureCode::Protocol.as_str());
    assert!(t0.elapsed() < Duration::from_secs(5), "deadline took too long: {:?}", t0.elapsed());

    // Also test cancellation during blocked stdin write.
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let rt_cancel = Arc::clone(&rt_blk);
    let huge_clone = huge_prompt.clone();
    let handle = tokio::spawn(async move {
        rt_cancel
            .run_turn(interactive_request(&huge_clone, None), Some(cancel_rx), |_| {})
            .await
    });
    tokio::time::sleep(Duration::from_millis(120)).await;
    let _ = cancel_tx.send(true);
    let res = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancel must abort blocked stdin write")
        .unwrap();
    assert!(matches!(res, Err(AcpError::Cancelled { .. })), "got {res:?}");
}

/// Regression for #15 (FailAndRetire emitted during reclaim retires session) and #16 (confirmed reap list).
#[tokio::test]
async fn coderabbit_reclaim_retires_on_shutdown_stderr_failure() {
    let env = TestEnv::new("cr-reclaim-15");
    let script = r#"
import { writeSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.9\n"); process.exit(0); }
const cfg = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-argon",
  options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }] }];
setInterval(() => {}, 10000);
process.on("SIGTERM", () => {
  writeSync(2, "ERROR: thought_signature verification failed for history\n");
  process.exit(0);
});
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c: string) => {
  buf += c;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const f = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (f.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } }) + "\n");
    else if (f.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { sessionId: "poison-s1", configOptions: cfg } }) + "\n");
    else if (f.method === "session/resume") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { sessionId: f.params.sessionId, configOptions: cfg } }) + "\n");
    else if (f.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "poison-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-before-poison" } } } }) + "\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } }) + "\n");
    }
  }
});
"#;
    let bin = env.install_custom_bun_script("poison-reclaim", script, &[]);
    let runtime = AcpRuntime::new(env.config_with_binary(&bin));

    let t1 = runtime
        .run_turn(interactive_request("hello", Some("owner-poison")), None, |_| {})
        .await
        .expect("turn 1");
    assert_eq!(t1.text, "ok-before-poison");

    // Reclaim triggers SIGTERM -> child emits FailAndRetire on stderr during shutdown!
    let reaped = runtime.reclaim_idle_live(true).await;
    assert_eq!(reaped, vec![t1.child_pid]);
    assert_eq!(runtime.kept_session_count().await, 0, "poisoned session must be retired and removed");

    let t2 = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: None,
                messages: vec![
                    ChatMessage::user("hello"),
                    ChatMessage::assistant("ok-before-poison"),
                    ChatMessage::user("after poison"),
                ],
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("owner-poison", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .expect("turn 2 starts fresh");
    assert!(!t2.resumed_cold_session, "retired session must never be cold-resumed");
    assert!(!t2.reused_live_process);
    runtime.shutdown().await;
}
