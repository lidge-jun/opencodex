#![cfg(unix)]
//! Admission policy and session isolation against the fake Antigravity CLI.

mod common;

use std::collections::BTreeMap;
use std::fs;

use common::{TestEnv, interactive_request};
use ocx_acp::{
    AGY_ACP_INTERACTIVE_ONLY, AGY_ACP_LOCAL_ONLY, AcpRuntime, ChatMessage, CleanupStatus,
    InboundTransport, PolicySignals, PoolLimits, SessionOwnerKey, TurnRequest,
    classify_request_peer, is_pid_alive,
};
use serde_json::{Value, json};

/// Scenario 2: Unattended and remote requests are refused with 403 BEFORE any child spawn (0 spawns).
#[tokio::test]
async fn scenario_2_unattended_and_remote_refused_403_with_zero_spawns() {
    let env = TestEnv::new("s2-policy");
    let runtime = AcpRuntime::new(env.config());

    let memory_meta = json!({ "request_kind": "memory" }).to_string();
    let spawn_meta = json!({ "subagent_kind": "thread_spawn" }).to_string();
    let auto_compact =
        json!({ "request_kind": "compaction", "compaction": { "trigger": "auto" } }).to_string();

    let unattended_cases: Vec<(&str, PolicySignals)> = vec![
        (
            "parent-thread header",
            PolicySignals::local_interactive().with_header("x-codex-parent-thread-id", "parent-1"),
        ),
        (
            "memgen header",
            PolicySignals::local_interactive().with_header("x-openai-memgen-request", "true"),
        ),
        (
            "memory_consolidation subagent",
            PolicySignals::local_interactive()
                .with_header("x-openai-subagent", "memory_consolidation"),
        ),
        (
            "collab_spawn subagent",
            PolicySignals::local_interactive().with_header("x-openai-subagent", "collab_spawn"),
        ),
        (
            "memory metadata header",
            PolicySignals::local_interactive().with_header("x-codex-turn-metadata", &memory_meta),
        ),
        (
            "thread_spawn metadata header",
            PolicySignals::local_interactive().with_header("x-codex-turn-metadata", &spawn_meta),
        ),
        (
            "auto compaction header",
            PolicySignals::local_interactive().with_header("x-codex-turn-metadata", &auto_compact),
        ),
        (
            "auto compaction body",
            PolicySignals::local_interactive()
                .with_body(json!({ "client_metadata": { "x-codex-turn-metadata": auto_compact } })),
        ),
        (
            "memory body",
            PolicySignals::local_interactive()
                .with_body(json!({ "client_metadata": { "x-codex-turn-metadata": memory_meta } })),
        ),
        (
            "thread_spawn body",
            PolicySignals::local_interactive()
                .with_body(json!({ "client_metadata": { "x-codex-turn-metadata": spawn_meta } })),
        ),
        ("ws spawned handshake unlabeled", {
            let mut s = PolicySignals::local_interactive()
                .with_header("x-codex-turn-metadata", &spawn_meta);
            s.inbound_transport = InboundTransport::WebSocket;
            s
        }),
        ("combo attempt", {
            let mut s = PolicySignals::local_interactive();
            s.combo_attempt = true;
            s
        }),
        ("subagent fallback", {
            let mut s = PolicySignals::local_interactive();
            s.subagent_fallback = true;
            s
        }),
        ("internal decision call", {
            let mut s = PolicySignals::local_interactive();
            s.internal_decision_call = true;
            s
        }),
    ];

    for (name, signals) in unattended_cases {
        let mut req = interactive_request("hello", None);
        req.policy = signals;
        let err = runtime.run_turn(req, None, |_| {}).await.expect_err(name);
        assert_eq!(err.status(), 403, "{name} must return 403");
        assert_eq!(err.code(), AGY_ACP_INTERACTIVE_ONLY, "{name} code mismatch");
    }

    // Remote / relayed / fail-closed locality cases.
    let mut declared_headers = BTreeMap::new();
    declared_headers.insert("content-type".to_string(), "application/json".to_string());
    let declared_proxy = classify_request_peer(
        "public",
        Some("127.0.0.1"),
        &["127.0.0.1".to_string()],
        &declared_headers,
    );
    assert!(!declared_proxy.local);
    let hub_peer = classify_request_peer("hub", Some("127.0.0.1"), &[], &declared_headers);
    assert!(!hub_peer.local);

    let remote_cases: Vec<(&str, PolicySignals)> = vec![
        (
            "unspecified locality fails closed",
            PolicySignals::default(),
        ),
        (
            "explicit remote",
            PolicySignals::default().with_local(false),
        ),
        (
            "declared loopback proxy",
            PolicySignals::default().with_local(declared_proxy.local),
        ),
        (
            "hub ingress",
            PolicySignals::default().with_local(hub_peer.local),
        ),
        (
            "x-forwarded-for",
            PolicySignals::local_interactive().with_header("X-Forwarded-For", "203.0.113.9"),
        ),
        (
            "tailscale-user-login",
            PolicySignals::local_interactive()
                .with_header("Tailscale-User-Login", "user@example.test"),
        ),
        (
            "cf-connecting-ip",
            PolicySignals::local_interactive().with_header("CF-Connecting-IP", "203.0.113.9"),
        ),
    ];

    for (name, signals) in remote_cases {
        let mut req = interactive_request("hello", None);
        req.policy = signals;
        let err = runtime.run_turn(req, None, |_| {}).await.expect_err(name);
        assert_eq!(err.status(), 403, "{name} must return 403");
        assert_eq!(err.code(), AGY_ACP_LOCAL_ONLY, "{name} code mismatch");
    }

    // CRITICAL PROOF: zero child processes spawned across all 21 refused cases!
    assert!(
        !env.args_file.exists(),
        "refused requests must spawn 0 processes, but args_file exists: {:?}",
        env.recorded_launches()
    );

    // Positive control: manual compaction & explicit WS user frame after spawned handshake succeed.
    let manual_compact =
        json!({ "request_kind": "compaction", "compaction": { "trigger": "manual" } }).to_string();
    let mut manual_req = interactive_request("hello", None);
    manual_req.policy =
        PolicySignals::local_interactive().with_header("x-codex-turn-metadata", manual_compact);
    let ok = runtime
        .run_turn(manual_req, None, |_| {})
        .await
        .expect("manual compact allowed");
    assert_eq!(ok.text, "fake acp answer for gemini-4-argon");

    let user_turn_meta = json!({ "request_kind": "turn", "thread_source": "user" }).to_string();
    let mut ws_user_req = interactive_request("hello", None);
    ws_user_req.policy = PolicySignals::local_interactive()
        .with_header("x-codex-turn-metadata", &spawn_meta)
        .with_body(json!({ "client_metadata": { "x-codex-turn-metadata": user_turn_meta } }));
    ws_user_req.policy.inbound_transport = InboundTransport::WebSocket;
    let ok_ws = runtime
        .run_turn(ws_user_req, None, |_| {})
        .await
        .expect("explicit ws user turn allowed");
    assert_eq!(ok_ws.text, "fake acp answer for gemini-4-argon");

    // IPv6 canonicalization: hex IPv4-mapped & expanded ::1 match declared loopback proxy.
    let v6_mapped = classify_request_peer(
        "public",
        Some("127.0.0.1"),
        &["::ffff:7f00:1".to_string()],
        &declared_headers,
    );
    assert!(
        !v6_mapped.local,
        "::ffff:7f00:1 must canonicalize to 127.0.0.1"
    );
    let v6_loopback = classify_request_peer(
        "public",
        Some("::1"),
        &["0:0:0:0:0:0:0:1".to_string()],
        &declared_headers,
    );
    assert!(
        !v6_loopback.local,
        "0:0:0:0:0:0:0:1 must canonicalize to ::1"
    );
}

/// Regression test for C-Gate P1 #1: delegation opt-in always couples to local builtin restriction.
#[tokio::test]
async fn delegation_opt_in_always_disables_local_builtins() {
    let env = TestEnv::new("p1-delegation");
    let captured_file = env.root.join("session-new.json");
    let script = r#"
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.5\n"); process.exit(0); }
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
    if (f.method === "initialize") write({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (f.method === "session/new") {
      writeFileSync(process.env.CAP_FILE!, JSON.stringify(f.params));
      write({ jsonrpc: "2.0", id: f.id, result: { sessionId: "del-s1", configOptions: cfg } });
    } else if (f.method === "session/prompt") {
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "del-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "delegated-ok" } } } });
      write({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } });
    }
  }
});
"#;
    let bin = env.install_custom_bun_script(
        "del-agy",
        script,
        &[("CAP_FILE", captured_file.to_string_lossy().into_owned())],
    );
    let mut cfg = env.config_with_binary(&bin);
    cfg.delegation_opt_in = true;
    let runtime = AcpRuntime::new(cfg);
    let mut req = interactive_request("hello", None);
    req.policy = PolicySignals::default().with_header("x-codex-parent-thread-id", "p1");
    let out = runtime
        .run_turn(req, None, |_| {})
        .await
        .expect("delegated turn runs");
    assert_eq!(out.text, "delegated-ok");
    let params: Value = serde_json::from_str(&fs::read_to_string(&captured_file).unwrap()).unwrap();
    let disabled = params["_meta"]["antigravity"]["disabledTools"]
        .as_array()
        .expect("disabledTools array");
    for tool in [
        "schedule",
        "read_file",
        "write_file",
        "edit_file",
        "run_command",
        "invoke_subagent",
    ] {
        assert!(
            disabled.iter().any(|v| v.as_str() == Some(tool)),
            "delegation must disable builtin {tool}, got {disabled:?}"
        );
    }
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
        .run_turn(
            interactive_request("hello", Some("same-owner")),
            None,
            |_| {},
        )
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
    let t2 = delegated
        .run_turn(t2_req, None, |_| {})
        .await
        .expect("delegated turn 2");
    assert!(
        !t2.reused_live_process,
        "delegated turn must not reuse non-restricted live process"
    );
    assert_ne!(t2.child_pid, t1.child_pid);

    let new_logs: Vec<Value> = fs::read_to_string(&log_file)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(new_logs.len(), 2);
    assert!(
        !new_logs[0]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "run_command")
    );
    assert!(
        new_logs[1]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "run_command")
    );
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
        .run_turn(
            interactive_request("hello", Some("owner-cold")),
            None,
            |_| {},
        )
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
