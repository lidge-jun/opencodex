#![cfg(unix)]
//! Regression tests for PR #9871 CodeRabbit Round 2 lifecycle/turn-I/O findings
//! (#5, #9, #10, #11, #12, #13, #14, #15, #17).

mod common;

use std::fs;
use std::time::Duration;

use common::{TestEnv, interactive_request, resolve_bun_binary, shell_literal};
use ocx_acp::{
    AcpError, AcpFailureCode, AcpRuntime, ChatMessage, TurnEvent, TurnRequest, is_pid_alive,
};
use tokio::sync::watch;

#[tokio::test]
async fn r2_cancel_between_frames_blocked_stdin_stderr_and_model_switch_cancel() {
    let env = TestEnv::new("r2-turn-io");
    let bun = resolve_bun_binary();

    // #15: Cancellation triggered inside on_event between same-read text delta and end_turn.
    let same_read_script = env.root.join("same-read.ts");
    fs::write(
        &same_read_script,
        r#"
if (process.argv.includes("--version")) { console.log("2.0.0"); process.exit(0); }
const rl = require("node:readline").createInterface({ input: process.stdin });
const opts = [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "gemini-4-argon", options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }] }];
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
rl.on("line", (line: string) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-same", configOptions: opts } });
  else if (msg.method === "session/prompt") {
    const chunk = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-same", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first" } } } })
      + "\n" + JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\n";
    process.stdout.write(chunk);
  }
});
"#,
    )
    .unwrap();
    let bin_same = env.root.join("agy-same");
    env.write_executable(
        &bin_same,
        &format!(
            "#!/bin/sh\nexec {} {} \"$@\"\n",
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&same_read_script.to_string_lossy()),
        ),
    );
    let rt_same = AcpRuntime::new(env.config_with_binary(&bin_same));
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let err = rt_same
        .run_turn(
            interactive_request("same-read", None),
            Some(cancel_rx),
            |ev| {
                if matches!(ev, TurnEvent::TextDelta(_)) {
                    let _ = cancel_tx.send(true);
                }
            },
        )
        .await
        .expect_err("cancel between frames in same read must return Cancelled");
    assert!(matches!(err, AcpError::Cancelled { .. }), "got {err:?}");

    // #14: Fatal stderr emitted while stdin write is blocked on a full pipe fails with HarnessFailed.
    let blocked_script = env.root.join("blocked-stdin.ts");
    fs::write(
        &blocked_script,
        r#"
if (process.argv.includes("--version")) { console.log("2.0.0"); process.exit(0); }
let buf = "";
const opts = [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "gemini-4-argon", options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }] }];
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    else if (msg.method === "session/new") {
      process.stdin.pause();
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-block", configOptions: opts } });
      setTimeout(() => { process.stderr.write("error: corrupted signature for thinking block\n"); }, 40);
      return;
    }
  }
});
setInterval(() => {}, 10000);
"#,
    )
    .unwrap();
    let bin_block = env.root.join("agy-block");
    env.write_executable(
        &bin_block,
        &format!(
            "#!/bin/sh\nexec {} {} \"$@\"\n",
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&blocked_script.to_string_lossy()),
        ),
    );
    let mut cfg_block = env.config_with_binary(&bin_block);
    cfg_block.turn_timeout = Duration::from_secs(5);
    let rt_block = AcpRuntime::new(cfg_block);
    let huge_prompt = "x".repeat(512 * 1024);
    let err_block = rt_block
        .run_turn(interactive_request(&huge_prompt, None), None, |_| {})
        .await
        .expect_err("fatal stderr during blocked stdin write must fail with HarnessFailed");
    assert!(
        matches!(
            err_block,
            AcpError::Failure {
                code: AcpFailureCode::HarnessFailed,
                ..
            }
        ),
        "expected HarnessFailed, got {err_block:?}"
    );

    // #17: Caller cancel during model-switch cancel write propagates Cancelled instead of ModelSwitched.
    let switch_script = env.root.join("switch-cancel.ts");
    fs::write(
        &switch_script,
        r#"
if (process.argv.includes("--version")) { console.log("2.0.0"); process.exit(0); }
let buf = "";
const opts = (m: string) => [{ id: "model", category: "model", name: "Model", type: "select", currentValue: m, options: [{ value: "gemini-4-argon", name: "Flash" }, { value: "gemini-2.5-pro", name: "Pro" }] }];
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-sw", configOptions: opts("gemini-4-argon") } });
    else if (msg.method === "session/prompt") {
      process.stdin.pause();
      let out = "";
      for (let i = 1000; i < 3500; i++) {
        out += JSON.stringify({ jsonrpc: "2.0", id: `req-${i}-${"p".repeat(60)}`, method: "fs/noop", params: {} }) + "\n";
      }
      out += JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-sw", update: { sessionUpdate: "config_option_update", configOptions: opts("gemini-2.5-pro") } } }) + "\n";
      process.stdout.write(out);
      return;
    }
  }
});
setInterval(() => {}, 10000);
"#,
    )
    .unwrap();
    let bin_sw = env.root.join("agy-sw");
    env.write_executable(
        &bin_sw,
        &format!(
            "#!/bin/sh\nexec {} {} \"$@\"\n",
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&switch_script.to_string_lossy()),
        ),
    );
    let rt_sw = AcpRuntime::new(env.config_with_binary(&bin_sw));
    let (sw_cancel_tx, sw_cancel_rx) = watch::channel(false);
    common::spawn_fixture(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = sw_cancel_tx.send(true);
    });
    let err_sw = rt_sw
        .run_turn(interactive_request("sw", None), Some(sw_cancel_rx), |_| {})
        .await
        .expect_err("cancel during model-switch write must return Cancelled");
    assert!(
        matches!(err_sw, AcpError::Cancelled { .. }),
        "got {err_sw:?}"
    );
}

#[tokio::test]
async fn r2_zero_limits_stderr_cancelled_reclaim_and_startup_workspace_cleanup() {
    let env = TestEnv::new("r2-life");
    let bun = resolve_bun_binary();

    let life_script = env.root.join("life.ts");
    fs::write(
        &life_script,
        r#"
if (process.argv.includes("--version")) { console.log("2.0.0"); process.exit(0); }
const rl = require("node:readline").createInterface({ input: process.stdin });
const opts = [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "gemini-4-argon", options: [{ value: "gemini-4-argon", name: "Flash" }] }];
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
process.on("SIGTERM", () => {
  if (process.env.EMIT_RETIRE_ON_TERM === "1") {
    process.stderr.write("error: corrupted signature for thinking block\n");
  }
  setTimeout(() => process.exit(0), 120);
});
let sid = `sess-${process.pid}`;
rl.on("line", (line: string) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: opts } });
  else if (msg.method === "session/resume") { sid = msg.params.sessionId; send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: opts } }); }
  else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
setInterval(() => {}, 10000);
"#,
    )
    .unwrap();
    let bin_slow = env.root.join("agy-slow");
    env.write_executable(
        &bin_slow,
        &format!(
            "#!/bin/sh\nexec {} {} \"$@\"\n",
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&life_script.to_string_lossy()),
        ),
    );

    // #5 & #11: Cancelling reclaim_idle_live mid-reap still completes cleanup via independent owner.
    let rt_reclaim = std::sync::Arc::new(AcpRuntime::new(env.config_with_binary(&bin_slow)));
    let out1 = rt_reclaim
        .run_turn(
            interactive_request("hello", Some("reclaim-cancel-owner")),
            None,
            |_| {},
        )
        .await
        .expect("turn 1");
    let pid1 = out1.child_pid;
    let rt_bg = std::sync::Arc::clone(&rt_reclaim);
    let reclaim_task = common::spawn_fixture(async move { rt_bg.reclaim_idle_live(true).await });
    tokio::time::sleep(Duration::from_millis(25)).await;
    reclaim_task.abort();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(
        !is_pid_alive(pid1),
        "child PID {pid1} must be reaped despite caller abort"
    );
    let mut req2 = interactive_request("follow", Some("reclaim-cancel-owner"));
    req2.messages = vec![
        ChatMessage::user("hello"),
        ChatMessage::assistant("ok"),
        ChatMessage::user("follow"),
    ];
    let out2 = rt_reclaim
        .run_turn(req2, None, |_| {})
        .await
        .expect("turn 2 resumes cold session cleanly");
    assert!(out2.resumed_cold_session);
    rt_reclaim.shutdown().await;

    // #10: Startup fingerprint mismatch on checked-out session removes its workspace (no leak).
    let bin_swap = env.root.join("agy-swap");
    env.write_executable(
        &bin_swap,
        &format!(
            "#!/bin/sh\nexec {} {} \"$@\"\n",
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&life_script.to_string_lossy()),
        ),
    );
    let mut cfg_swap = env.config_with_binary(&bin_swap);
    cfg_swap.pool_limits.live_idle_ttl = Duration::from_millis(5);
    let rt_swap = AcpRuntime::new(cfg_swap);
    let swap1 = rt_swap
        .run_turn(
            interactive_request("swap1", Some("swap-owner")),
            None,
            |_| {},
        )
        .await
        .unwrap();
    let ws_swap = swap1.workspace_dir.clone();
    assert!(ws_swap.is_dir());
    // Wait past live_idle_ttl so turn 2 checks out `taken` with `stale_live_to_reap` (120ms exit).
    tokio::time::sleep(Duration::from_millis(20)).await;
    // Mutate binary while step 1 is reaping the stale child -> hits step 5 fingerprint mismatch!
    let bin_swap_bg = bin_swap.clone();
    common::spawn_fixture(async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        let mut content = fs::read_to_string(&bin_swap_bg).unwrap_or_default();
        content.push_str("# mutated-during-startup\n");
        let _ = fs::write(&bin_swap_bg, content);
    });
    let mut req_swap2 = interactive_request("swap2", Some("swap-owner"));
    req_swap2.messages = vec![
        ChatMessage::user("swap1"),
        ChatMessage::assistant("ok"),
        ChatMessage::user("swap2"),
    ];
    let err_swap2 = rt_swap
        .run_turn(req_swap2, None, |_| {})
        .await
        .expect_err("binary mutated during startup must fail fingerprint check");
    assert!(
        matches!(
            err_swap2,
            AcpError::Failure {
                code: AcpFailureCode::Unavailable,
                ..
            }
        ),
        "expected Unavailable, got {err_swap2:?}"
    );
    assert!(
        !ws_swap.exists(),
        "checked-out workspace must be removed on startup failure: {}",
        ws_swap.display()
    );
    rt_swap.shutdown().await;

    // #12 & #13: max_live = 0 and max_kept_sessions = 0 surface shutdown FailAndRetire as HarnessFailed.
    let bin_retire = env.root.join("agy-retire");
    env.write_executable(
        &bin_retire,
        &format!(
            "#!/bin/sh\nEMIT_RETIRE_ON_TERM=1 exec {} {} \"$@\"\n",
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&life_script.to_string_lossy()),
        ),
    );
    for (max_kept, max_live) in [(4, 0), (0, 0)] {
        let mut cfg = env.config_with_binary(&bin_retire);
        cfg.pool_limits.max_kept_sessions = max_kept;
        cfg.pool_limits.max_live = max_live;
        let rt = AcpRuntime::new(cfg);
        let err = rt
            .run_turn(interactive_request("z", Some("zero-owner")), None, |_| {})
            .await
            .expect_err("shutdown FailAndRetire during keep must fail turn with HarnessFailed");
        assert!(
            matches!(
                err,
                AcpError::Failure {
                    code: AcpFailureCode::HarnessFailed,
                    ..
                }
            ),
            "limits=({max_kept},{max_live}) expected HarnessFailed, got {err:?}"
        );
        rt.shutdown().await;
    }

    // #9: Executable identity change reaps old live child and retires session if shutdown emits FailAndRetire.
    let bin_upgrade = env.root.join("agy-upgrade");
    let script_v1 = format!(
        "#!/bin/sh\n# v1\nEMIT_RETIRE_ON_TERM=1 exec {} {} \"$@\"\n",
        shell_literal(&bun.to_string_lossy()),
        shell_literal(&life_script.to_string_lossy()),
    );
    env.write_executable(&bin_upgrade, &script_v1);
    let rt_upg = AcpRuntime::new(env.config_with_binary(&bin_upgrade));
    let upg1 = rt_upg
        .run_turn(interactive_request("u1", Some("upg-owner")), None, |_| {})
        .await
        .expect("upg1");
    let script_v2 = format!(
        "#!/bin/sh\n# v2-longer-content\nexec {} {} \"$@\"\n",
        shell_literal(&bun.to_string_lossy()),
        shell_literal(&life_script.to_string_lossy()),
    );
    env.write_executable(&bin_upgrade, &script_v2);
    let mut req_upg2 = TurnRequest {
        messages: vec![
            ChatMessage::user("u1"),
            ChatMessage::assistant("ok"),
            ChatMessage::user("u2"),
        ],
        ..interactive_request("u2", Some("upg-owner"))
    };
    req_upg2.model = "gemini-4-argon".to_string();
    let upg2 = rt_upg
        .run_turn(req_upg2, None, |_| {})
        .await
        .expect("upg2 starts fresh session after old live retired");
    assert!(
        !upg2.resumed_cold_session && upg2.session_id != upg1.session_id,
        "retired session from older binary must NOT be resumed"
    );
    rt_upg.shutdown().await;
}
