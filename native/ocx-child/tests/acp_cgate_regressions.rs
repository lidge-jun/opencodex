#![forbid(unsafe_code)]

//! Regression tests for C-Gate Round 1 findings:
//! - P1-1: Clean cancellation and process-tree/workspace reaping on daemon stop (both fallback
//!   turns and quota probes) plus refusal of turns started after shutdown.
//! - P1-2: Complete SSE event sequences and stop-reason mapping across `/v1/responses`,
//!   `/v1/chat/completions`, and `/v1/messages` for `EndTurn`, `MaxTokens`, and `Refusal`.
//! - P1-3: Declining requests with unsupported stateful/output options (`previous_response_id`,
//!   `conversation`, `text.format`, `response_format`, `max_tokens`, `stop`, `n != 1`, non-string
//!   `instructions`), while permitting harmless `tool_choice: "auto"` without tools.

mod common;

use std::path::PathBuf;
#[cfg(unix)]
use std::sync::Arc;
#[cfg(unix)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(unix)]
use std::thread;
#[cfg(unix)]
use std::time::{Duration, Instant};

use ocx_acp::protocol::AcpUsage;
use ocx_acp::stderr::StderrStats;
use ocx_acp::types::{CleanupStatus, TurnOutcome, TurnStopReason};
#[cfg(unix)]
use ocx_child::acp_fallback::{
    AcpFallbackAccount, AcpFallbackConfig, AcpFallbackRouter, FallbackDecision,
    FallbackDeclineReason,
};
use ocx_child::acp_fallback::{
    EligibilityError, FallbackEndpoint, parse_fallback_request, write_fallback_http_response,
};
#[cfg(unix)]
use ocx_child::acp_quota::{AcpQuotaCollector, AcpQuotaConfig};
#[cfg(unix)]
use ocx_child::http_wire::HttpRequestHead;
use serde_json::{Value, json};

#[cfg(unix)]
static SEQ: AtomicU64 = AtomicU64::new(1);

#[cfg(unix)]
fn temp_dir(label: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "ocx-child-cgate-{label}-{}-{n}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn synthetic_outcome(stop_reason: TurnStopReason, text: &str, thinking: &str) -> TurnOutcome {
    TurnOutcome {
        session_id: "sess-test".to_owned(),
        stop_reason,
        text: text.to_owned(),
        thinking: thinking.to_owned(),
        events: Vec::new(),
        usage: Some(AcpUsage {
            input_tokens: 17,
            output_tokens: 9,
            cached_read_tokens: None,
            cached_write_tokens: None,
            reasoning_output_tokens: None,
            context_total_tokens: None,
        }),
        permission_refusals: 0,
        rejected_requests: 0,
        reused_live_process: false,
        resumed_cold_session: false,
        suppressed_false_restart_notice: false,
        child_pid: 0,
        workspace_dir: PathBuf::new(),
        stderr_stats: StderrStats::default(),
        cleanup_status: CleanupStatus::Clean,
    }
}

fn parse_sse_events(raw_http: &str) -> Vec<(Option<String>, String)> {
    let body = raw_http.split("\r\n\r\n").nth(1).unwrap_or("");
    body.split("\n\n")
        .filter(|block| !block.trim().is_empty())
        .map(|block| {
            let mut event = None;
            let mut data = String::new();
            for line in block.lines() {
                if let Some(ev) = line.strip_prefix("event: ") {
                    event = Some(ev.to_owned());
                } else if let Some(d) = line.strip_prefix("data: ") {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(d);
                }
            }
            (event, data)
        })
        .collect()
}

#[test]
fn unsupported_stateful_and_output_options_are_declined() {
    let cases = [
        (
            "/v1/responses",
            json!({ "model": "antigravity-acp/gemini-3.8-flash", "input": "hi", "previous_response_id": "resp_1" }),
        ),
        (
            "/v1/responses",
            json!({ "model": "antigravity-acp/gemini-3.8-flash", "input": "hi", "conversation": "conv_1" }),
        ),
        (
            "/v1/responses",
            json!({
                "model": "antigravity-acp/gemini-3.8-flash",
                "input": "hi",
                "text": { "format": { "type": "json_schema", "name": "x" } }
            }),
        ),
        (
            "/v1/responses",
            json!({ "model": "antigravity-acp/gemini-3.8-flash", "input": "hi", "instructions": ["not", "string"] }),
        ),
        (
            "/v1/responses",
            json!({ "model": "antigravity-acp/gemini-3.8-flash", "input": "hi", "prompt": { "id": "pmpt_1" } }),
        ),
        (
            "/v1/responses",
            json!({ "model": "antigravity-acp/gemini-3.8-flash", "input": "hi", "background": true }),
        ),
        (
            "/v1/chat/completions",
            json!({
                "model": "antigravity-acp/gemini-3.8-flash",
                "messages": [{ "role": "user", "content": "hi" }],
                "response_format": { "type": "json_object" }
            }),
        ),
        (
            "/v1/chat/completions",
            json!({
                "model": "antigravity-acp/gemini-3.8-flash",
                "messages": [{ "role": "user", "content": "hi" }],
                "n": 2
            }),
        ),
        (
            "/v1/chat/completions",
            json!({
                "model": "antigravity-acp/gemini-3.8-flash",
                "messages": [{ "role": "user", "content": "hi" }],
                "stop": ["END"]
            }),
        ),
        (
            "/v1/messages",
            json!({
                "model": "antigravity-acp/claude-sonnet-4",
                "max_tokens": 4096,
                "messages": [{ "role": "user", "content": "hi" }],
                "stop_sequences": ["DONE"]
            }),
        ),
        (
            "/v1/messages",
            json!({
                "model": "antigravity-acp/claude-sonnet-4",
                "max_tokens": 4096,
                "messages": [{ "role": "user", "content": "hi" }],
                "output_config": { "format": { "type": "json_schema", "schema": {} } }
            }),
        ),
        (
            "/v1/messages",
            json!({
                "model": "antigravity-acp/claude-sonnet-4",
                "max_tokens": 4096,
                "messages": [{ "role": "user", "content": "hi" }],
                "output_config": { "output_format": { "type": "json_schema", "schema": {} } }
            }),
        ),
    ];
    for (path, payload) in cases {
        let bytes = serde_json::to_vec(&payload).unwrap();
        assert_eq!(
            parse_fallback_request("POST", path, &bytes).unwrap_err(),
            EligibilityError::UnsupportedOption,
            "expected UnsupportedOption for {path} {payload}"
        );
    }

    // Realistic Anthropic /v1/messages request with required max_tokens IS accepted.
    let ok_messages = serde_json::to_vec(&json!({
        "model": "antigravity-acp/claude-sonnet-4",
        "max_tokens": 4096,
        "system": [{ "type": "text", "text": "Be concise." }],
        "messages": [{ "role": "user", "content": [{ "type": "text", "text": "Hello Claude" }] }],
        "output_config": { "effort": "medium" },
        "stream": true
    }))
    .unwrap();
    let parsed_msg = parse_fallback_request("POST", "/v1/messages", &ok_messages).unwrap();
    assert_eq!(parsed_msg.endpoint, FallbackEndpoint::Messages);
    assert_eq!(parsed_msg.bare_model, "claude-sonnet-4");
    assert_eq!(parsed_msg.system_prompt.as_deref(), Some("Be concise."));
    assert_eq!(parsed_msg.reasoning_effort.as_deref(), Some("medium"));
    assert!(parsed_msg.stream);

    // Token limits on Responses and Chat Completions + harmless tool_choice: "auto" ARE accepted.
    let ok_resp = serde_json::to_vec(&json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "hi",
        "max_output_tokens": 1024
    }))
    .unwrap();
    assert!(parse_fallback_request("POST", "/v1/responses", &ok_resp).is_ok());

    let ok_chat = serde_json::to_vec(&json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "messages": [{ "role": "user", "content": "hi" }],
        "max_tokens": 1024,
        "tools": [],
        "tool_choice": "auto",
        "response_format": { "type": "text" },
        "n": 1,
        "stream": true,
        "stream_options": { "include_usage": true }
    }))
    .unwrap();
    let parsed = parse_fallback_request("POST", "/v1/chat/completions", &ok_chat).unwrap();
    assert!(parsed.stream);
    assert!(parsed.include_usage);
}

#[test]
fn streaming_responses_emit_full_sequences_and_real_stop_reasons() {
    for (stop, expected_event, expected_status, expected_reason) in [
        (
            TurnStopReason::EndTurn,
            "response.completed",
            "completed",
            None,
        ),
        (
            TurnStopReason::MaxTokens,
            "response.incomplete",
            "incomplete",
            Some("max_output_tokens"),
        ),
        (
            TurnStopReason::Refusal,
            "response.incomplete",
            "incomplete",
            Some("content_filter"),
        ),
    ] {
        let mut wire = Vec::new();
        let outcome = synthetic_outcome(stop, "partial answer", "");
        write_fallback_http_response(
            &mut wire,
            FallbackEndpoint::Responses,
            true,
            false,
            "antigravity-acp/gemini-3.8-flash",
            "acct-1",
            &outcome,
        )
        .unwrap();
        let events = parse_sse_events(&String::from_utf8(wire).unwrap());
        let names: Vec<&str> = events
            .iter()
            .map(|(n, _)| n.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(
            names,
            vec![
                "response.created",
                "response.in_progress",
                "response.output_item.added",
                "response.content_part.added",
                "response.output_text.delta",
                "response.output_text.done",
                "response.content_part.done",
                "response.output_item.done",
                expected_event,
            ]
        );
        let terminal: Value = serde_json::from_str(&events.last().unwrap().1).unwrap();
        assert_eq!(terminal["response"]["status"], expected_status);
        match expected_reason {
            Some(r) => assert_eq!(terminal["response"]["incomplete_details"]["reason"], r),
            None => assert!(terminal["response"]["incomplete_details"].is_null()),
        }
    }
}

#[test]
fn streaming_messages_and_chat_preserve_thinking_usage_and_stop_reasons() {
    // 1. Anthropic /v1/messages across all three stop reasons.
    for (stop, expected_stop) in [
        (TurnStopReason::EndTurn, "end_turn"),
        (TurnStopReason::MaxTokens, "max_tokens"),
        (TurnStopReason::Refusal, "refusal"),
    ] {
        let mut wire = Vec::new();
        let outcome = synthetic_outcome(stop, "hello", "hmm");
        write_fallback_http_response(
            &mut wire,
            FallbackEndpoint::Messages,
            true,
            false,
            "antigravity-acp/claude-sonnet-4",
            "acct-1",
            &outcome,
        )
        .unwrap();
        let events = parse_sse_events(&String::from_utf8(wire).unwrap());
        let names: Vec<&str> = events
            .iter()
            .map(|(n, _)| n.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(
            names,
            vec![
                "message_start",
                "content_block_start",
                "content_block_delta",
                "content_block_stop",
                "content_block_start",
                "content_block_delta",
                "content_block_stop",
                "message_delta",
                "message_stop",
            ]
        );
        let start: Value = serde_json::from_str(&events[0].1).unwrap();
        assert_eq!(start["message"]["usage"]["input_tokens"], 17);
        let msg_delta: Value = serde_json::from_str(&events[7].1).unwrap();
        assert_eq!(msg_delta["delta"]["stop_reason"], expected_stop);
        assert_eq!(msg_delta["usage"]["output_tokens"], 9);
    }

    // 2. OpenAI /v1/chat/completions across all three stop reasons + reasoning + include_usage.
    for (stop, expected_finish) in [
        (TurnStopReason::EndTurn, "stop"),
        (TurnStopReason::MaxTokens, "length"),
        (TurnStopReason::Refusal, "content_filter"),
    ] {
        let mut wire = Vec::new();
        let outcome = synthetic_outcome(stop, "answer", "thought");
        write_fallback_http_response(
            &mut wire,
            FallbackEndpoint::ChatCompletions,
            true,
            true,
            "antigravity-acp/gemini-3.8-flash",
            "acct-1",
            &outcome,
        )
        .unwrap();
        let events = parse_sse_events(&String::from_utf8(wire).unwrap());
        assert_eq!(events.len(), 5);
        assert_eq!(events[4].1, "[DONE]");
        let reasoning_chunk: Value = serde_json::from_str(&events[0].1).unwrap();
        assert_eq!(
            reasoning_chunk["choices"][0]["delta"]["reasoning_content"],
            "thought"
        );
        let finish_chunk: Value = serde_json::from_str(&events[2].1).unwrap();
        assert_eq!(finish_chunk["choices"][0]["finish_reason"], expected_finish);
        let usage_chunk: Value = serde_json::from_str(&events[3].1).unwrap();
        assert_eq!(usage_chunk["usage"]["prompt_tokens"], 17);
        assert_eq!(usage_chunk["usage"]["completion_tokens"], 9);
    }
}

#[cfg(unix)]
#[test]
fn shutdown_cancels_and_reaps_inflight_fallback_turn_and_blocks_later_turns() {
    let root = temp_dir("shutdown-turn");
    let home = root.join("home");
    let work = root.join("work");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    let pid_file = root.join("turn.pid");
    let fake_bin = root.join("hanging-agy");

    // Ignores closed stdin and sleeps forever during session/prompt so only process-group kill stops it.
    let script = format!(
        r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.20"; exit 0; fi
if [ "$1" = "acp" ]; then
  echo $$ > "{pid}"
  while IFS= read -r line; do
    id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
    case "$line" in
      *'"method":"initialize"'*)
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1,"agentCapabilities":{{"loadSession":false}}}}}}\n' "$id"
        ;;
      *'"method":"session/new"'*)
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"sess-hang","configOptions":[{{"id":"model","type":"select","category":"model","currentValue":"gemini-3.8-flash","options":[{{"value":"gemini-3.8-flash","name":"Gemini 3.8 Flash"}}]}}]}}}}\n' "$id"
        ;;
      *'"method":"session/set_config_option"'*)
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"configOptions":[{{"id":"model","type":"select","category":"model","currentValue":"gemini-3.8-flash","options":[{{"value":"gemini-3.8-flash","name":"Gemini 3.8 Flash"}}]}}]}}}}\n' "$id"
        ;;
      *'"method":"session/prompt"'*)
        trap '' TERM
        sleep 30
        ;;
    esac
  done
  sleep 30
fi
"#,
        pid = pid_file.display()
    );
    common::write_executable(&fake_bin, script.as_bytes());

    let mut cfg = AcpFallbackConfig::disabled(home);
    cfg.enabled = true;
    cfg.temp_root = Some(work.clone());
    cfg.accounts = vec![AcpFallbackAccount::new("acct-1", fake_bin)];
    let router = Arc::new(AcpFallbackRouter::new(cfg));

    let body = serde_json::to_vec(&json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "hang until shutdown"
    }))
    .unwrap();
    let req = HttpRequestHead {
        method: "POST".to_owned(),
        target: "/v1/responses".to_owned(),
        path: "/v1/responses".to_owned(),
        query: String::new(),
        headers: Vec::new(),
    };

    let worker_router = Arc::clone(&router);
    let worker_req = req.clone();
    let worker_body = body.clone();
    let worker =
        thread::spawn(move || worker_router.try_execute_http_turn(&worker_req, &worker_body));

    assert!(
        common::wait_until(Duration::from_secs(5), || pid_file.exists()),
        "fake agy did not start"
    );
    let pid: u32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(ocx_acp::is_pid_alive(pid));

    let t0 = Instant::now();
    router.shutdown();
    let elapsed = t0.elapsed();
    assert!(
        elapsed < Duration::from_secs(3),
        "shutdown exceeded 3s budget: {elapsed:?}"
    );
    assert!(
        !ocx_acp::is_pid_alive(pid),
        "agy pid {pid} survived shutdown()"
    );
    let _ = worker.join().unwrap();

    // Turns arriving after shutdown MUST be refused immediately (no lost watch signal).
    assert!(matches!(
        router.try_execute_http_turn(&req, &body),
        FallbackDecision::Declined(FallbackDeclineReason::ShuttingDown)
    ));
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn cancelled_quota_probe_kills_child_and_removes_temp_workspace() {
    let root = temp_dir("cancel-quota");
    let home = root.join("home");
    let work = root.join("work");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    let pid_file = root.join("probe.pid");
    let fake_bin = root.join("slow-usage-agy");

    let script = format!(
        r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.20"; exit 0; fi
echo $$ > "{pid}"
trap '' TERM
sleep 30
"#,
        pid = pid_file.display()
    );
    common::write_executable(&fake_bin, script.as_bytes());

    let mut cfg = AcpQuotaConfig::new(home);
    cfg.binary = fake_bin;
    cfg.temp_root = Some(work.clone());
    cfg.timeout = Duration::from_secs(15);
    let collector = Arc::new(AcpQuotaCollector::new(cfg));
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);

    let c2 = Arc::clone(&collector);
    let handle = thread::spawn(move || c2.probe_once_cancellable(Some(cancel_rx)));

    assert!(
        common::wait_until(Duration::from_secs(5), || pid_file.exists()),
        "fake usage probe did not start"
    );
    let pid: u32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(ocx_acp::is_pid_alive(pid));

    let t0 = Instant::now();
    cancel_tx.send_replace(true);
    let result = handle.join().unwrap();
    assert!(result.is_none());
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "probe cancellation took too long"
    );
    // Allow brief kernel reap after SIGKILL in ManagedChild::drop.
    assert!(
        common::wait_until(Duration::from_secs(2), || !ocx_acp::is_pid_alive(pid)),
        "quota probe pid {pid} survived cancellation"
    );
    // WorkspaceGuard::drop must have removed the private temp workspace.
    let leftover: Vec<_> = std::fs::read_dir(&work).unwrap().collect();
    assert!(leftover.is_empty(), "leftover workspace dirs: {leftover:?}");

    let _ = std::fs::remove_dir_all(&root);
}
