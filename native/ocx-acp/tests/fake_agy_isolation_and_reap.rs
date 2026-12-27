#![cfg(unix)]

mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{TestEnv, interactive_request};
use ocx_acp::{
    AGY_IDLE_RESUME_CLARIFICATION, AcpError, AcpFailureCode, AcpRuntime, ChatMessage,
    PolicySignals, SessionOwnerKey, TurnRequest, is_pid_alive, is_process_group_alive,
    resolve_program, spawn_locked,
};
use serde_json::Value;
use tokio::sync::watch;

fn acp_spawn_count(env: &TestEnv) -> usize {
    env.recorded_launches()
        .iter()
        .filter(|(args, _)| args.first().map(String::as_str) == Some("acp"))
        .count()
}

/// Scenario 5: Keyed same-owner reuse & cold idle-resume vs cross-key & keyless isolation.
#[tokio::test]
async fn scenario_5_keyed_resume_cross_key_isolation_and_keyless_isolation() {
    let env = TestEnv::new("s5-isolation");
    let runtime = AcpRuntime::new(env.config());

    // --- Part A: Keyed caller A reuses live fake-agy.ts across turn 1 -> turn 2 ---
    let turn1_a = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: Some("be brief".to_string()),
                messages: vec![ChatMessage::user("hello")],
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("api-key-alpha", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .expect("keyed A turn 1");
    assert_eq!(turn1_a.text, "fake acp answer for gemini-4-argon");
    assert!(!turn1_a.reused_live_process);
    assert!(
        is_pid_alive(turn1_a.child_pid),
        "live kept child should stay running"
    );
    assert_eq!(acp_spawn_count(&env), 1);

    let history_for_turn2 = vec![
        ChatMessage::user("hello"),
        ChatMessage::assistant(&turn1_a.text),
        ChatMessage::user("again"),
    ];

    // Cross-key caller B with identical conversation MUST NOT touch caller A's live session!
    let turn_b = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: Some("be brief".to_string()),
                messages: history_for_turn2.clone(),
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("api-key-beta", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .expect("keyed B turn");
    assert!(
        !turn_b.reused_live_process,
        "caller B must never reuse caller A's live process"
    );
    assert!(!turn_b.resumed_cold_session);
    assert_ne!(turn_b.child_pid, turn1_a.child_pid);
    assert_eq!(acp_spawn_count(&env), 2);

    // Caller A's turn 2 reuses caller A's ORIGINAL live fake-agy.ts process (no new spawn!).
    let turn2_a = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: Some("be brief".to_string()),
                messages: history_for_turn2,
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("api-key-alpha", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .expect("keyed A turn 2");
    assert!(
        turn2_a.reused_live_process,
        "caller A must reuse its live fake-agy process"
    );
    assert_eq!(turn2_a.child_pid, turn1_a.child_pid);
    assert_eq!(
        acp_spawn_count(&env),
        2,
        "live reuse must not spawn a new acp child"
    );

    // --- Part B: Planned idle reclaim -> cold `session/resume` on fresh child ---
    let reclaimed_pids = runtime.reclaim_idle_live(true).await;
    assert!(reclaimed_pids.contains(&turn1_a.child_pid));
    assert!(
        !is_pid_alive(turn1_a.child_pid),
        "idle-reclaimed child must be reaped"
    );
    assert_eq!(runtime.live_process_count().await, 0);
    assert!(runtime.kept_session_count().await >= 1);

    let turn3_a = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: Some("be brief".to_string()),
                messages: vec![
                    ChatMessage::user("hello"),
                    ChatMessage::assistant(&turn1_a.text),
                    ChatMessage::user("again"),
                    ChatMessage::assistant(&turn2_a.text),
                    ChatMessage::user("third turn after idle reclaim"),
                ],
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("api-key-alpha", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .expect("keyed A turn 3 cold resume");
    assert!(!turn3_a.reused_live_process);
    assert!(
        turn3_a.resumed_cold_session,
        "must cold-resume via session/resume"
    );
    assert_eq!(turn3_a.session_id, turn1_a.session_id);
    assert_ne!(turn3_a.child_pid, turn1_a.child_pid);

    // Shutdown cleanly reaps all kept live processes & removes workspaces.
    let live_pid = turn3_a.child_pid;
    let live_ws = turn3_a.workspace_dir.clone();
    runtime.shutdown().await;
    assert!(!is_pid_alive(live_pid), "shutdown must reap live child");
    assert!(!is_process_group_alive(live_pid));
    assert!(!live_ws.exists(), "shutdown must clean up kept workspace");

    // --- Part C: Keyless caller gets a fresh isolated process on EVERY turn ---
    let before_keyless = acp_spawn_count(&env);
    let k1 = runtime
        .run_turn(interactive_request("keyless turn 1", None), None, |_| {})
        .await
        .expect("keyless turn 1");
    assert!(!k1.reused_live_process);
    assert!(!is_pid_alive(k1.child_pid));
    assert!(!k1.workspace_dir.exists());

    let k2 = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: None,
                messages: vec![
                    ChatMessage::user("keyless turn 1"),
                    ChatMessage::assistant(&k1.text),
                    ChatMessage::user("keyless turn 2"),
                ],
                policy: PolicySignals::local_interactive(),
                session_owner: None,
            },
            None,
            |_| {},
        )
        .await
        .expect("keyless turn 2");
    assert!(!k2.reused_live_process);
    assert!(!k2.resumed_cold_session);
    assert_ne!(k1.child_pid, k2.child_pid);
    assert!(!is_pid_alive(k2.child_pid));
    assert!(!k2.workspace_dir.exists());
    assert_eq!(acp_spawn_count(&env), before_keyless + 2);
}

/// Scenario 5b: Planned idle resume suppresses false `"server restart"` notice & injects clarification.
#[tokio::test]
async fn scenario_5b_idle_resume_suppresses_false_restart_notice() {
    let env = TestEnv::new("s5-notice");
    let prompt_log = env.root.join("resume-prompt.txt");
    let script = r#"
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("1.5.8\n"); process.exit(0); }
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
const cfg = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-argon",
  options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }] }];
let resumed = false;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c: string) => {
  buf += c;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const f = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (f.method === "initialize") write({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    else if (f.method === "session/new") write({ jsonrpc: "2.0", id: f.id, result: { sessionId: "idle-s1", configOptions: cfg } });
    else if (f.method === "session/resume") {
      resumed = true;
      write({ jsonrpc: "2.0", id: f.id, result: { sessionId: f.params.sessionId, configOptions: cfg } });
    } else if (f.method === "session/prompt") {
      if (resumed) {
        writeFileSync(process.env.RESUME_PROMPT_FILE!, f.params.prompt[0].text);
        write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "idle-s1", update: {
          sessionUpdate: "notice",
          title: "Server restart",
          description: "All your subagents and background tasks have been stopped due to server restart."
        } } });
      }
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "idle-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: resumed ? "resumed-ok" : "first-ok" } } } });
      write({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } });
    }
  }
});
"#;
    let bin = env.install_custom_bun_script(
        "idle-notice",
        script,
        &[(
            "RESUME_PROMPT_FILE",
            prompt_log.to_string_lossy().into_owned(),
        )],
    );
    let runtime = AcpRuntime::new(env.config_with_binary(&bin));

    let t1 = runtime
        .run_turn(
            interactive_request("first", Some("owner-idle")),
            None,
            |_| {},
        )
        .await
        .expect("turn 1");
    assert_eq!(t1.text, "first-ok");

    runtime.reclaim_idle_live(true).await;

    let t2 = runtime
        .run_turn(
            TurnRequest {
                model: "antigravity-acp/gemini-4-argon".to_string(),
                reasoning_effort: None,
                system_prompt: None,
                messages: vec![
                    ChatMessage::user("first"),
                    ChatMessage::assistant("first-ok"),
                    ChatMessage::user("second"),
                ],
                policy: PolicySignals::local_interactive(),
                session_owner: SessionOwnerKey::http("owner-idle", Some("thread-1")),
            },
            None,
            |_| {},
        )
        .await
        .expect("turn 2 resumed");
    assert!(t2.resumed_cold_session);
    assert!(t2.suppressed_false_restart_notice);
    assert_eq!(t2.text, "resumed-ok");
    let captured_prompt = fs::read_to_string(&prompt_log).expect("read resume prompt");
    assert!(captured_prompt.contains(AGY_IDLE_RESUME_CLARIFICATION));
    runtime.shutdown().await;
}

/// Scenario 6: Cancellation (unresponsive child) and sudden crash reap ENTIRE process group (0 leaked PIDs).
#[tokio::test]
async fn scenario_6_cancel_and_crash_reap_child_and_grandchild_pids() {
    let env = TestEnv::new("s6-reap");
    let cancel_pids_file = env.root.join("cancel-pids.json");
    let cancel_seen_file = env.root.join("cancel-seen.txt");

    // 6a: Unresponsive child ignores `session/cancel` and spawns a long-running grandchild `sleep 60`.
    let hang_script = r#"
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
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
    if (f.method === "initialize") write({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (f.method === "session/new") write({ jsonrpc: "2.0", id: f.id, result: { sessionId: "hang-s1", configOptions: cfg } });
    else if (f.method === "session/prompt") {
      const gc = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
      writeFileSync(process.env.PIDS_FILE!, JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }));
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "hang-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "started" } } } });
      // Deliberately hang without replying to session/prompt.
    } else if (f.method === "session/cancel") {
      writeFileSync(process.env.CANCEL_SEEN!, "yes");
      // Ignore cancel so ocx-acp must escalate to process-group kill!
    }
  }
});
"#;
    let hang_bin = env.install_custom_bun_script(
        "hang-agy",
        hang_script,
        &[
            ("PIDS_FILE", cancel_pids_file.to_string_lossy().into_owned()),
            (
                "CANCEL_SEEN",
                cancel_seen_file.to_string_lossy().into_owned(),
            ),
        ],
    );
    let runtime_hang = Arc::new(AcpRuntime::new(env.config_with_binary(&hang_bin)));
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
    let mut started_tx = Some(started_tx);

    let rt_task = Arc::clone(&runtime_hang);
    let turn_handle = common::spawn_fixture(async move {
        rt_task
            .run_turn(
                interactive_request("hang forever", None),
                Some(cancel_rx),
                |ev| {
                    if matches!(ev, ocx_acp::TurnEvent::TextDelta(_))
                        && let Some(tx) = started_tx.take()
                    {
                        let _ = tx.send(());
                    }
                },
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(10), started_rx)
        .await
        .expect("child should emit initial delta")
        .expect("oneshot ok");

    let pids: Value =
        serde_json::from_str(&fs::read_to_string(&cancel_pids_file).expect("read pids")).unwrap();
    let child_pid = pids["childPid"].as_u64().unwrap() as u32;
    let grandchild_pid = pids["grandchildPid"].as_u64().unwrap() as u32;
    assert!(
        is_pid_alive(child_pid),
        "child should be alive before cancel"
    );
    assert!(
        is_pid_alive(grandchild_pid),
        "grandchild should be alive before cancel"
    );

    // Cancel the turn -> must send session/cancel, wait cancel_grace, then reap entire group!
    cancel_tx.send(true).expect("send cancel");
    let res = tokio::time::timeout(Duration::from_secs(10), turn_handle)
        .await
        .expect("turn must terminate promptly after cancel")
        .expect("join ok");
    assert!(
        matches!(res, Err(AcpError::Cancelled { .. })),
        "got {res:?}"
    );
    assert_eq!(
        fs::read_to_string(&cancel_seen_file).unwrap_or_default(),
        "yes"
    );

    // Confirm BOTH child and grandchild are dead (0 process leaks).
    let deadline = Instant::now() + Duration::from_secs(2);
    while (is_pid_alive(child_pid) || is_pid_alive(grandchild_pid)) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        !is_pid_alive(child_pid),
        "child PID {child_pid} leaked after cancel!"
    );
    assert!(
        !is_pid_alive(grandchild_pid),
        "grandchild PID {grandchild_pid} leaked after cancel!"
    );
    assert!(
        !is_process_group_alive(child_pid),
        "process group {child_pid} still alive!"
    );

    // 6b: Child crashes immediately after spawning an orphan `sleep 60` grandchild.
    let crash_pids_file = env.root.join("crash-pids.json");
    let crash_script = r#"
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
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
    if (f.method === "initialize") write({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (f.method === "session/new") write({ jsonrpc: "2.0", id: f.id, result: { sessionId: "crash-s1", configOptions: cfg } });
    else if (f.method === "session/prompt") {
      const gc = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
      writeFileSync(process.env.CRASH_PIDS!, JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }));
      process.exit(1);
    }
  }
});
"#;
    let crash_bin = env.install_custom_bun_script(
        "crash-agy",
        crash_script,
        &[("CRASH_PIDS", crash_pids_file.to_string_lossy().into_owned())],
    );
    let runtime_crash = AcpRuntime::new(env.config_with_binary(&crash_bin));
    let crash_err = runtime_crash
        .run_turn(interactive_request("crash now", None), None, |_| {})
        .await
        .expect_err("crash must return protocol error");
    assert_eq!(crash_err.code(), AcpFailureCode::Protocol.as_str());

    let cpids: Value =
        serde_json::from_str(&fs::read_to_string(&crash_pids_file).expect("read crash pids"))
            .unwrap();
    let c_pid = cpids["childPid"].as_u64().unwrap() as u32;
    let gc_pid = cpids["grandchildPid"].as_u64().unwrap() as u32;
    assert!(
        !is_pid_alive(c_pid),
        "crashed child PID {c_pid} still alive!"
    );
    assert!(
        !is_pid_alive(gc_pid),
        "orphan grandchild PID {gc_pid} leaked after crash!"
    );
    assert!(
        !is_process_group_alive(c_pid),
        "process group {c_pid} still alive after crash!"
    );
}

/// Regression guard: nested `spawn_locked` panics cleanly & `resolve_program` pre-resolves to absolute path.
#[test]
fn spawn_guard_and_absolute_program_resolution() {
    let nested = std::panic::catch_unwind(|| spawn_locked(|| spawn_locked(|| ())));
    assert!(nested.is_err(), "nested spawn_locked must panic");
    assert_eq!(spawn_locked(|| 42), 42, "lock guard resets after unwind");

    let resolved = resolve_program(
        Path::new("sh"),
        Some(std::ffi::OsStr::new("/bin:/usr/bin")),
        None,
    )
    .expect("resolve /bin/sh");
    assert!(
        resolved.is_absolute(),
        "resolved path must be absolute: {}",
        resolved.display()
    );
    assert!(resolved.ends_with("sh"));
}
