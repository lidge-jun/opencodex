#![cfg(unix)]
//! Regression tests for PR #9871 CodeRabbit round-3 findings.

mod common;

use std::fs;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{TestEnv, interactive_request, resolve_bun_binary, shell_literal};
use ocx_acp::{AcpError, AcpRuntime, TurnEvent};
use tokio::sync::watch;

#[tokio::test]
async fn r3_cancel_uses_prompt_reply_already_decoded_in_the_same_read() {
    let env = TestEnv::new("r3-cancel-decoded");
    let bun = resolve_bun_binary();
    // The text delta and the prompt reply arrive in one write; stdout then stays open.
    let script = env.root.join("same-read.ts");
    fs::write(
        &script,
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
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-same", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first" } } } })
      + "\n" + JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\n");
  }
});
"#,
    )
    .unwrap();
    let bin = env.root.join("agy-same");
    env.write_executable(
        &bin,
        &format!(
            "#!/bin/sh\nexec {} {} \"$@\"\n",
            shell_literal(&bun.to_string_lossy()),
            shell_literal(&script.to_string_lossy()),
        ),
    );
    let mut cfg = env.config_with_binary(&bin);
    // Long enough that waiting for new stdout is unmistakable.
    cfg.cancel_grace = Duration::from_secs(4);
    let rt = AcpRuntime::new(cfg);
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let cancelled_at: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
    let cancelled_at_c = Arc::clone(&cancelled_at);
    let err = rt
        .run_turn(
            interactive_request("same-read", None),
            Some(cancel_rx),
            |ev| {
                if matches!(ev, TurnEvent::TextDelta(_)) {
                    *cancelled_at_c.lock().unwrap() = Some(Instant::now());
                    let _ = cancel_tx.send(true);
                }
            },
        )
        .await
        .expect_err("cancel between frames in the same read returns Cancelled");
    assert!(matches!(err, AcpError::Cancelled { .. }), "got {err:?}");
    let since_cancel = cancelled_at
        .lock()
        .unwrap()
        .expect("cancel fired")
        .elapsed();
    assert!(
        since_cancel < Duration::from_secs(2),
        "cancellation waited for new stdout despite a decoded prompt reply: {since_cancel:?}"
    );
}
