#![cfg(unix)]

mod common;

use std::collections::BTreeMap;
use std::fs;

use common::{TestEnv, interactive_request};
use ocx_acp::{
    AcpFailureCode, AcpRuntime, DENIED_ENV_KEYS, ProxyConfig, STDERR_LINE_LIMIT, TurnEvent,
    TurnRequest, TurnStopReason, is_pid_alive,
};
use serde_json::{Value, json};

/// Scenario 1: Local interactive streaming turn succeeds against real `fake-agy.ts` (Bun).
#[tokio::test]
async fn scenario_1_local_interactive_streaming_turn_succeeds() {
    let env = TestEnv::new("s1-stream");
    let runtime = AcpRuntime::new(env.config());

    let mut streamed = Vec::new();
    let outcome = runtime
        .run_turn(interactive_request("hello", None), None, |ev| {
            streamed.push(ev.clone());
        })
        .await
        .expect("interactive turn succeeds");

    assert_eq!(outcome.stop_reason, TurnStopReason::EndTurn);
    assert_eq!(outcome.text, "fake acp answer for gemini-4-argon");
    assert!(streamed.contains(&TurnEvent::TextDelta(
        "fake acp answer for gemini-4-argon".to_string()
    )));
    assert!(!outcome.reused_live_process);
    assert!(
        !outcome.workspace_dir.exists(),
        "keyless workspace must be cleaned up"
    );
    assert!(
        !is_pid_alive(outcome.child_pid),
        "keyless child must be reaped"
    );

    let launches = env.recorded_launches();
    assert_eq!(
        launches.iter().map(|(a, _)| a.clone()).collect::<Vec<_>>(),
        vec![vec!["--version"], vec!["acp", "--sandbox"]]
    );
    assert!(launches[1].1.contains("ocx-agy-acp-"));
    assert!(
        !launches[1]
            .1
            .starts_with(env.opencodex_home.to_string_lossy().as_ref())
    );

    // Reasoning-first fixture preserves thinking before text delta.
    let reasoning = runtime
        .run_turn(
            interactive_request("fixture reasoning first", None),
            None,
            |_| {},
        )
        .await
        .expect("reasoning turn succeeds");
    assert_eq!(reasoning.thinking, "o");
    assert_eq!(reasoning.text, "short answer.");
    assert_eq!(
        reasoning.events,
        vec![
            TurnEvent::ThinkingDelta("o".to_string()),
            TurnEvent::TextDelta("short answer.".to_string()),
        ]
    );

    // Global effort on a model without thought_level (gemini-4-argon) succeeds cleanly.
    let mut with_effort = interactive_request("hello", None);
    with_effort.reasoning_effort = Some("high".to_string());
    let effort_out = runtime
        .run_turn(with_effort, None, |_| {})
        .await
        .expect("fixed thinking model succeeds");
    assert_eq!(effort_out.text, "fake acp answer for gemini-4-argon");

    // Refusal stopReason surfaces Refusal + usage.
    let refusal = runtime
        .run_turn(interactive_request("fixture refusal", None), None, |_| {})
        .await
        .expect("refusal settles cleanly");
    assert_eq!(refusal.stop_reason, TurnStopReason::Refusal);
    let usage = refusal.usage.expect("refusal carries usage");
    assert_eq!(usage.input_tokens, 7);
    assert_eq!(usage.output_tokens, 2);
}

/// Scenario 1b: UTF-8 BOM prefix + banner + extra unknown fields are parsed leniently.
#[tokio::test]
async fn scenario_1b_utf8_bom_and_lenient_fields_and_version_guard() {
    let env = TestEnv::new("s1-bom");
    // Version < 1.5.3 must be refused before `acp` spawns.
    fs::write(&env.version_file, r#"{"stdout":"1.5.2\n","exitCode":0}"#).unwrap();
    let rt_old = AcpRuntime::new(env.config());
    let err = rt_old
        .run_turn(interactive_request("hello", None), None, |_| {})
        .await
        .unwrap_err();
    assert_eq!(err.code(), AcpFailureCode::Unavailable.as_str());
    assert_eq!(
        env.recorded_launches()
            .iter()
            .map(|(a, _)| a.clone())
            .collect::<Vec<_>>(),
        vec![vec!["--version"]]
    );

    // Custom Bun ACP child that prepends a UTF-8 BOM + banner + unknown extra fields.
    let bom_script = r#"
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.10\n"); process.exit(0); }
const cfg = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-argon",
  extraField: { nested: [1, 2, 3] }, options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon", futureFlag: true }] }];
let first = true;
const send = (obj: unknown) => {
  const prefix = first ? "\uFEFFstartup banner before first json frame\n\uFEFF" : "";
  first = false;
  process.stdout.write(prefix + JSON.stringify(obj) + "\n");
};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c: string) => {
  buf += c;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const f = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (f.method === "initialize") send({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, unknownCap: 42, agentCapabilities: {} } });
    else if (f.method === "session/new") send({ jsonrpc: "2.0", id: f.id, result: { sessionId: "bom-1", configOptions: cfg, extra: "ok" } });
    else if (f.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "bom-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "bom-ok", extra: 9 } } } });
      send({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn", unknownResultField: true } });
    }
  }
});
"#;
    let bin = env.install_custom_bun_script("bom-agy", bom_script, &[]);
    let rt_bom = AcpRuntime::new(env.config_with_binary(&bin));
    let out = rt_bom
        .run_turn(interactive_request("hello", None), None, |_| {})
        .await
        .expect("BOM + unknown fields accepted");
    assert_eq!(out.text, "bom-ok");
}

/// Scenario 3: `session/request_permission` is unconditionally cancelled/refused (0 approvals).
#[tokio::test]
async fn scenario_3_permission_requests_unconditionally_cancelled() {
    let env = TestEnv::new("s3-perm");
    let log_file = env.root.join("client-replies.jsonl");

    let perm_script = r#"
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.5\n"); process.exit(0); }
const log = (obj: unknown) => appendFileSync(process.env.PERM_LOG!, JSON.stringify(obj) + "\n");
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
const cfg = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-argon",
  options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }] }];
let promptId: number | null = null;
let promptText = "";
let gotPermReply = false;
let gotFsReply = false;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c: string) => {
  buf += c;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const f = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (f.method === "initialize") {
      log({ kind: "init_caps", caps: f.params?.clientCapabilities });
      write({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (f.method === "session/new") {
      write({ jsonrpc: "2.0", id: f.id, result: { sessionId: "perm-s1", configOptions: cfg } });
    } else if (f.method === "session/prompt") {
      promptId = f.id;
      promptText = f.params?.prompt?.[0]?.text ?? "";
      write({
        jsonrpc: "2.0", id: "perm-req-1", method: "session/request_permission",
        params: {
          sessionId: "perm-s1",
          toolCall: { toolCallId: "tc-1", title: "Run dangerous shell command" },
          options: [
            { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" }
          ]
        }
      });
      write({
        jsonrpc: "2.0", id: "fs-req-2", method: "fs/read_text_file",
        params: { path: "/etc/passwd" }
      });
    } else if (f.id === "perm-req-1") {
      log({ kind: "perm_reply", frame: f });
      gotPermReply = true;
    } else if (f.id === "fs-req-2") {
      log({ kind: "fs_reply", frame: f });
      gotFsReply = true;
    }
    if (promptId !== null && gotPermReply && gotFsReply) {
      if (promptText.includes("cancel-after-deny")) {
        write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
      } else {
        write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "perm-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "continued without tool" } } } });
        write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      }
      promptId = null;
    }
  }
});
"#;

    let bin = env.install_custom_bun_script(
        "perm-agy",
        perm_script,
        &[("PERM_LOG", log_file.to_string_lossy().into_owned())],
    );
    let runtime = AcpRuntime::new(env.config_with_binary(&bin));

    // Case A: Child continues with text after refusal -> succeeds with permission_refusals == 1.
    let out = runtime
        .run_turn(
            interactive_request("recover-after-deny", None),
            None,
            |_| {},
        )
        .await
        .expect("turn recovers after permission cancelled");
    assert_eq!(out.text, "continued without tool");
    assert_eq!(out.permission_refusals, 1);
    assert_eq!(out.rejected_requests, 1);

    // Case B: Child stops with `cancelled` after refusal -> fails with agy_acp_cancelled.
    let err = runtime
        .run_turn(interactive_request("cancel-after-deny", None), None, |_| {})
        .await
        .expect_err("cancelled turn fails");
    assert_eq!(err.code(), AcpFailureCode::Cancelled.as_str());

    // Verify exact wire replies captured by the real child process!
    let records: Vec<Value> = fs::read_to_string(&log_file)
        .expect("read perm log")
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let init_caps: Vec<&Value> = records
        .iter()
        .filter(|r| r["kind"] == "init_caps")
        .collect();
    assert_eq!(init_caps.len(), 2);
    for ic in init_caps {
        assert_eq!(
            ic["caps"],
            json!({}),
            "clientCapabilities MUST be empty {{}}"
        );
    }
    let perm_replies: Vec<&Value> = records
        .iter()
        .filter(|r| r["kind"] == "perm_reply")
        .collect();
    assert_eq!(perm_replies.len(), 2);
    for pr in perm_replies {
        assert_eq!(
            pr["frame"],
            json!({
                "jsonrpc": "2.0",
                "id": "perm-req-1",
                "result": { "outcome": { "outcome": "cancelled" } }
            })
        );
    }
    let fs_replies: Vec<&Value> = records.iter().filter(|r| r["kind"] == "fs_reply").collect();
    assert_eq!(fs_replies.len(), 2);
    for fr in fs_replies {
        assert_eq!(fr["frame"]["error"]["code"], json!(-32601));
    }
}

/// Scenario 4: All 16 denied env vars are scrubbed + 32 KiB stderr cap & content-free errors.
#[tokio::test]
async fn scenario_4_env_scrub_16_keys_and_32kib_stderr_cap() {
    let env = TestEnv::new("s4-env-stderr");
    let env_dump = env.root.join("child-env.json");

    let script = r#"
import { writeFileSync, writeSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.5\n"); process.exit(0); }
writeFileSync(process.env.ENV_DUMP_FILE!, JSON.stringify(process.env));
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
    else if (f.method === "session/new") write({ jsonrpc: "2.0", id: f.id, result: { sessionId: "env-s1", configOptions: cfg } });
    else if (f.method === "session/prompt") {
      const prompt = f.params?.prompt?.[0]?.text ?? "";
      // Flood > 64 KiB of newline-free stderr + 40 KiB oversized line synchronously before reply.
      writeSync(2, "X".repeat(65536) + "\n");
      writeSync(2, "Y".repeat(40000) + " SECRET_OVERSIZE_PAYLOAD\n");
      if (prompt.includes("trigger-harness-failure")) {
        writeSync(2, "E1219 05:00:00.123456 99 local_connection.py:42] harness stderr: Agent run failed: SECRET_STDERR_CANARY\n");
        setTimeout(() => {}, 5000);
        return;
      }
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "env-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "env-clean-ok" } } } });
      write({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } });
    }
  }
});
"#;

    let bin = env.install_custom_bun_script(
        "env-agy",
        script,
        &[("ENV_DUMP_FILE", env_dump.to_string_lossy().into_owned())],
    );

    let mut host_env: BTreeMap<String, String> = ocx_acp::current_host_env();
    // Inject ALL 16 denied keys + unrelated host secrets.
    for key in DENIED_ENV_KEYS {
        host_env.insert(key.to_string(), format!("FORBIDDEN_VALUE_{key}"));
    }
    host_env.insert(
        "gemini_api_key".to_string(),
        "FORBIDDEN_LOWERCASE".to_string(),
    );
    host_env.insert(
        "OPENAI_API_KEY".to_string(),
        "sk-secret-openai-host".to_string(),
    );
    host_env.insert(
        "ANTHROPIC_API_KEY".to_string(),
        "sk-ant-secret-host".to_string(),
    );
    host_env.insert(
        "SSL_CERT_FILE".to_string(),
        "/fixture/test-ca.pem".to_string(),
    );

    let mut cfg = env.config_with_binary(&bin);
    cfg.host_env_override = Some(host_env);
    cfg.proxy = ProxyConfig::Explicit {
        proxy_url: "http://proxy.example.test:8080".to_string(),
        no_proxy: vec!["internal.local".to_string()],
    };
    let runtime = AcpRuntime::new(cfg);

    let out = runtime
        .run_turn(interactive_request("check-env", None), None, |_| {})
        .await
        .expect("env & stderr flood turn succeeds");
    assert_eq!(out.text, "env-clean-ok");
    assert!(
        out.stderr_stats.peak_buffered_bytes <= STDERR_LINE_LIMIT,
        "stderr buffer exceeded 32 KiB: {}",
        out.stderr_stats.peak_buffered_bytes
    );
    assert!(
        out.stderr_stats.dropped_oversize_lines >= 2,
        "expected >= 2 dropped oversize lines, got {:?}",
        out.stderr_stats
    );

    // Inspect child's real received environment.
    let child_env: BTreeMap<String, String> =
        serde_json::from_str(&fs::read_to_string(&env_dump).expect("read child env dump")).unwrap();
    for key in DENIED_ENV_KEYS {
        assert!(
            !child_env.contains_key(key),
            "denied env key {key} leaked into child process!"
        );
    }
    assert!(!child_env.contains_key("gemini_api_key"));
    assert!(!child_env.contains_key("OPENAI_API_KEY"));
    assert!(!child_env.contains_key("ANTHROPIC_API_KEY"));
    assert_eq!(
        child_env.get("HTTPS_PROXY").map(String::as_str),
        Some("http://proxy.example.test:8080/")
    );
    assert_eq!(
        child_env.get("SSL_CERT_FILE").map(String::as_str),
        Some("/fixture/test-ca.pem")
    );
    let no_proxy = child_env.get("NO_PROXY").expect("NO_PROXY set");
    assert!(no_proxy.contains("internal.local") && no_proxy.contains("127.0.0.1"));

    // Harness failure on stderr fails turn with fixed text and NEVER leaks raw stderr canary.
    let err = runtime
        .run_turn(
            TurnRequest {
                messages: vec![ocx_acp::ChatMessage::user("trigger-harness-failure")],
                ..interactive_request("", None)
            },
            None,
            |_| {},
        )
        .await
        .expect_err("harness stderr failure must abort turn");
    assert_eq!(err.code(), AcpFailureCode::HarnessFailed.as_str());
    let rendered = err.to_string();
    assert!(
        !rendered.contains("SECRET_STDERR_CANARY"),
        "raw stderr leaked: {rendered}"
    );
    assert!(
        !rendered.contains("SECRET_OVERSIZE_PAYLOAD"),
        "raw stderr leaked: {rendered}"
    );
}
