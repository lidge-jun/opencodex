#![cfg(unix)]
//! Regression tests for PR #9871 CodeRabbit Round 2 review findings (items #1-#17).

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Instant;

use common::{TestEnv, interactive_request, resolve_bun_binary, shell_literal};
use ocx_acp::pool::{KeptSession, LiveProcess, SessionLiveState, TakeOutcome};
use ocx_acp::{
    AcpRuntime, ChatMessage, ClassifiedFrame, JsonRpcId, LaunchSpec, ManagedChild,
    NdjsonLineDecoder, PoolLimits, ProxyConfig, SessionOwnerKey, SessionPool, TurnWorkspace,
    agy_acp_network_env, classify_frame, map_acp_usage,
};
use serde_json::Value;

#[tokio::test]
async fn r2_unit_proxy_idna_safe_int_workspace_mode_and_generation_guard() {
    let env = TestEnv::new("r2-unit");
    let host = BTreeMap::new();

    // #1: Internationalized proxy hostname normalizes cleanly via WHATWG URL / IDNA.
    let idna_http = agy_acp_network_env(
        Path::new("/tmp/ocx-r2-tmp"),
        &ProxyConfig::Explicit {
            proxy_url: "http://büro.example:8080".to_string(),
            no_proxy: vec![],
        },
        &host,
    )
    .expect("IDNA http proxy URL must succeed");
    assert_eq!(
        idna_http.get("HTTPS_PROXY").map(String::as_str),
        Some("http://xn--bro-hoa.example:8080/")
    );
    let idna_socks = agy_acp_network_env(
        Path::new("/tmp/ocx-r2-tmp"),
        &ProxyConfig::Explicit {
            proxy_url: "socks5://büro.example:1080".to_string(),
            no_proxy: vec![],
        },
        &host,
    )
    .expect("IDNA socks5 proxy URL must succeed");
    assert_eq!(
        idna_socks.get("ALL_PROXY").map(String::as_str),
        Some("socks5://büro.example:1080")
    );
    for bad in ["http://büro.example:65536", "http://büro.example:"] {
        assert!(
            agy_acp_network_env(
                Path::new("/tmp/ocx-r2-tmp"),
                &ProxyConfig::Explicit {
                    proxy_url: bad.to_string(),
                    no_proxy: vec![],
                },
                &host,
            )
            .is_err(),
            "malformed IDNA proxy URL must fail: {bad}"
        );
    }

    // #4 (CWE-732): Workspace dir and .tmp both have mode 0o700 on Unix.
    let ws = TurnWorkspace::create(&env.opencodex_home, Some(&env.temp_root)).expect("workspace");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir_mode = fs::metadata(&ws.dir).unwrap().permissions().mode() & 0o777;
        let tmp_mode = fs::metadata(&ws.tmp).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "workspace dir must be 0700");
        assert_eq!(tmp_mode, 0o700, "workspace .tmp must be 0700");
    }
    ws.remove().expect("remove workspace");

    // #8: Raw NDJSON safe boundary decimals preserve exact precision (float_roundtrip).
    let mut dec = NdjsonLineDecoder::new();
    let raw = concat!(
        "{\"jsonrpc\":\"2.0\",\"id\":9007199254740991,\"result\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":9007199254740991.0,\"result\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":9.007199254740991e15,\"result\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":-9007199254740991.0,\"result\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":9007199254740992.0,\"result\":{}}\n",
        "{\"inputTokens\":9007199254740991.0,\"outputTokens\":0}\n",
    );
    let frames = dec.push_bytes(raw.as_bytes()).expect("decode raw NDJSON");
    assert_eq!(frames.len(), 6);
    assert!(matches!(
        classify_frame(&frames[0]),
        ClassifiedFrame::Response {
            id: JsonRpcId::Number(9_007_199_254_740_991),
            ..
        }
    ));
    assert!(matches!(
        classify_frame(&frames[1]),
        ClassifiedFrame::Response {
            id: JsonRpcId::Number(9_007_199_254_740_991),
            ..
        }
    ));
    assert!(matches!(
        classify_frame(&frames[2]),
        ClassifiedFrame::Response {
            id: JsonRpcId::Number(9_007_199_254_740_991),
            ..
        }
    ));
    assert!(matches!(
        classify_frame(&frames[3]),
        ClassifiedFrame::Response {
            id: JsonRpcId::Number(-9_007_199_254_740_991),
            ..
        }
    ));
    assert!(matches!(
        classify_frame(&frames[4]),
        ClassifiedFrame::Invalid
    ));
    let usage = map_acp_usage(Some(&frames[5])).expect("boundary usage");
    assert_eq!(usage.input_tokens, 9_007_199_254_740_991);

    // #6 [Major]: Stale reclaim ticket must NOT mutate or remove a replacement entry under same key.
    let mut pool = SessionPool::new(PoolLimits {
        max_kept_sessions: 4,
        max_live: 0,
        ..PoolLimits::default()
    });
    let owner = SessionOwnerKey::http("owner-gen", Some("thread-1")).unwrap();
    let ws1 = TurnWorkspace::create(&env.opencodex_home, Some(&env.temp_root)).unwrap();
    let ws2 = TurnWorkspace::create(&env.opencodex_home, Some(&env.temp_root)).unwrap();
    let mut spawn_env = BTreeMap::new();
    if let Some(p) = std::env::var_os("PATH") {
        spawn_env.insert("PATH".to_string(), p.to_string_lossy().into_owned());
    }
    let spec1 = LaunchSpec {
        program: Path::new("/bin/sh").to_path_buf(),
        args: vec!["-c".to_string(), "exit 0".to_string()],
        cwd: ws1.dir.clone(),
        env: spawn_env.clone(),
    };
    let spec2 = LaunchSpec {
        program: Path::new("/bin/sh").to_path_buf(),
        args: vec!["-c".to_string(), "exit 0".to_string()],
        cwd: ws2.dir.clone(),
        env: spawn_env,
    };
    let child1 = ManagedChild::spawn(&spec1).unwrap();
    let child2 = ManagedChild::spawn(&spec2).unwrap();
    let entry1 = KeptSession {
        session_id: "sid-old".to_string(),
        workspace: ws1.clone(),
        model: "gemini-4-argon".to_string(),
        system_key: ocx_acp::pool::system_key_of(None),
        profile_key: "prof".to_string(),
        restrict_to_local_interactive: false,
        kept_at: Instant::now(),
        state: SessionLiveState::Live(Box::new(LiveProcess {
            child: child1,
            stdout_monitor: None,
            next_id: 2,
            executable_identity: "fp".to_string(),
            profile_key: "prof".to_string(),
            restrict_to_local_interactive: false,
            last_used: Instant::now(),
        })),
    };
    let entry2 = KeptSession {
        session_id: "sid-new".to_string(),
        workspace: ws2.clone(),
        model: "gemini-4-argon".to_string(),
        system_key: ocx_acp::pool::system_key_of(None),
        profile_key: "prof".to_string(),
        restrict_to_local_interactive: false,
        kept_at: Instant::now(),
        state: SessionLiveState::Live(Box::new(LiveProcess {
            child: child2,
            stdout_monitor: None,
            next_id: 2,
            executable_identity: "fp".to_string(),
            profile_key: "prof".to_string(),
            restrict_to_local_interactive: false,
            last_used: Instant::now(),
        })),
    };
    let end_key = ocx_acp::pool::end_turn_session_key(
        "gemini-4-argon",
        &[ChatMessage::user("hi"), ChatMessage::assistant("ok")],
    )
    .unwrap();
    let (_, mut tickets1) = pool.keep(&owner, &end_key, entry1);
    let mut t1 = tickets1.pop().expect("ticket 1");
    let (retired, mut tickets2) = pool.keep(&owner, &end_key, entry2);
    assert_eq!(retired.len(), 1);
    assert_eq!(retired[0].session_id, "sid-old");
    let mut t2 = tickets2.pop().expect("ticket 2");
    assert_ne!(t1.generation, t2.generation);

    // Complete stale ticket 1 with failure: replacement entry 2 must remain intact & Reclaiming.
    let _ = t1.live.child.reap_process_tree(Default::default()).await;
    let (_, ws_ret) = pool.finish_reclaim(
        &t1.pool_key,
        t1.generation,
        &t1.profile_key,
        &t1.session_id,
        false,
        true,
        None,
        t1.tx,
    );
    assert!(ws_ret.is_none());
    assert_eq!(
        pool.kept_count(),
        1,
        "replacement entry must not be removed"
    );
    assert!(pool.is_entry_reclaiming(&t2.pool_key));

    // Complete ticket 2 cleanly: entry 2 becomes Cold and is retrievable as "sid-new".
    let _ = t2.live.child.reap_process_tree(Default::default()).await;
    pool.finish_reclaim(
        &t2.pool_key,
        t2.generation,
        &t2.profile_key,
        &t2.session_id,
        true,
        true,
        None,
        t2.tx,
    );
    let (take, _) = pool.take_for_turn(
        &owner,
        false,
        "gemini-4-argon",
        None,
        &[
            ChatMessage::user("hi"),
            ChatMessage::assistant("ok"),
            ChatMessage::user("next"),
        ],
        Instant::now(),
    );
    match take {
        TakeOutcome::Found(found) => assert_eq!(found.session_id, "sid-new"),
        _ => panic!("expected replacement session sid-new to remain available"),
    }
    let _ = ws1.remove();
    let _ = ws2.remove();
}

#[tokio::test]
async fn r2_idle_monitor_drains_buffered_switch_ignores_null_sid_and_replies_parked_requests() {
    let env = TestEnv::new("r2-idle");
    let wire_log = env.root.join("wire.jsonl");
    let script_path = env.root.join("idle-script.ts");
    let bun = resolve_bun_binary();

    let script = r#"
import { appendFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("2.0.0"); process.exit(0); }
const logPath = process.env.WIRE_LOG!;
const rl = require("node:readline").createInterface({ input: process.stdin });
let turn = 0;
let currentModel = "gemini-4-argon";
const opts = (m: string) => [{
  id: "model", category: "model", name: "Model", type: "select", currentValue: m,
  options: [
    { value: "gemini-4-argon", name: "Gemini 4 Argon" },
    { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
  ],
}];
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
rl.on("line", (line: string) => {
  const msg = JSON.parse(line);
  appendFileSync(logPath, line + "\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-idle-1", configOptions: opts(currentModel) } });
  } else if (msg.method === "session/set_config_option") {
    currentModel = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts(currentModel) } });
  } else if (msg.method === "session/prompt") {
    turn += 1;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-idle-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply-${turn}` } } } });
    if (turn === 1) {
      // Same write: end_turn + null-sessionId poisoned update (#3) + parked permission & fs requests (#16).
      const batch = [
        JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }),
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: null, update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", category: "model", currentValue: "gpt-4o-mini", options: [{ value: "gpt-4o-mini", name: "GPT" }] }] } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 700, method: "session/request_permission", params: { sessionId: "sess-idle-1" } }),
        JSON.stringify({ jsonrpc: "2.0", id: 701, method: "fs/read_text_file", params: { path: "/etc/hosts" } }),
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-idle-1", update: { sessionUpdate: "config_option_update", configOptions: opts("gemini-2.5-pro") } } }),
      ].join("\n") + "\n";
      currentModel = "gemini-2.5-pro";
      process.stdout.write(batch);
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
"#;
    fs::write(&script_path, script).unwrap();
    let bin = env.root.join("agy-idle");
    env.write_executable(
        &bin,
        &format!(
            "#!/bin/sh\nWIRE_LOG={} exec {} {} \"$@\"\n",
            shell_literal(&wire_log.to_string_lossy()),
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&script_path.to_string_lossy()),
        ),
    );

    let runtime = AcpRuntime::new(env.config_with_binary(&bin));
    let out1 = runtime
        .run_turn(interactive_request("t1", Some("idle-owner")), None, |_| {})
        .await
        .expect("turn 1 succeeds");
    assert_eq!(out1.text, "reply-1");

    // Immediately run turn 2 (testing #2 buffered drain on claim + #3 null sid ignored + #16 replies).
    let mut req2 = interactive_request("t2", Some("idle-owner"));
    req2.messages = vec![
        ChatMessage::user("t1"),
        ChatMessage::assistant("reply-1"),
        ChatMessage::user("t2"),
    ];
    let out2 = runtime
        .run_turn(req2, None, |_| {})
        .await
        .expect("turn 2 reuses live process and re-selects gemini-3-flash");
    assert!(out2.reused_live_process);
    assert_eq!(out2.text, "reply-2");

    let wire_lines: Vec<Value> = fs::read_to_string(&wire_log)
        .unwrap()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    // Verify #16: parked permission request (id=700) cancelled & fs request (id=701) rejected -32601.
    assert!(
        wire_lines.iter().any(|v| {
            v.get("id") == Some(&Value::from(700))
                && v.pointer("/result/outcome/outcome").and_then(Value::as_str) == Some("cancelled")
        }),
        "parked permission request must be answered with cancelled: {wire_lines:?}"
    );
    assert!(
        wire_lines.iter().any(|v| {
            v.get("id") == Some(&Value::from(701))
                && v.pointer("/error/code").and_then(Value::as_i64) == Some(-32601)
        }),
        "parked fs request must be answered with -32601: {wire_lines:?}"
    );
    // Verify #2: runtime observed switched model and sent session/set_config_option back to gemini-3-flash.
    assert!(
        wire_lines.iter().any(|v| {
            v.get("method").and_then(Value::as_str) == Some("session/set_config_option")
                && v.pointer("/params/value").and_then(Value::as_str) == Some("gemini-4-argon")
        }),
        "turn 2 must re-select gemini-3-flash after idle config_option_update: {wire_lines:?}"
    );
    runtime.shutdown().await;
}
