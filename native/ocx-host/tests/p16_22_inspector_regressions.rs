#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use ocx_host::inspector::{
    CaptureTurnBytesInput, FinalizeTurnInput, MemoryLimits, ParsePromptOptions, PromptBlockKind,
    ResponseCaptureProtocol, ResponseCaptureTap, SessionInspectorStore, WireFormat,
    parse_prompt_payload, serialize_bounded_raw_body,
};
use serde_json::json;

fn unique_temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ocx-p16-22-reg-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn redaction_preserves_token_counts_and_scrubs_hyphenated_and_non_string_secrets() {
    let payload = json!({
        "model": "claude-sonnet-4-6",
        "max_tokens": 4096,
        "max_output_tokens": 2048,
        "max_completion_tokens": 1024,
        "thinking": { "type": "enabled", "budget_tokens": 8192 },
        "api-key": "raw-provider-secret-1",
        "proxy-authorization": "Basic dXNlcjpwYXNz",
        "x-goog-api-key": "goog-secret-2",
        "x-opencodex-api-key": "ocx-secret-3",
        "x-openai-agent-assertion": "assertion-4",
        "set-cookie2": "sid=5",
        "profile_arn": "arn:aws:iam::123456:role/test",
        "secret": { "nested": 42 },
        "messages": [{ "role": "user", "content": "hi" }]
    });

    let (raw_json, _) = serialize_bounded_raw_body(&payload, true);
    let raw = raw_json.expect("raw body json");
    assert!(raw.contains("\"max_tokens\": 4096"));
    assert!(raw.contains("\"max_output_tokens\": 2048"));
    assert!(raw.contains("\"max_completion_tokens\": 1024"));
    assert!(raw.contains("\"budget_tokens\": 8192"));
    for leaked in [
        "raw-provider-secret-1",
        "dXNlcjpwYXNz",
        "goog-secret-2",
        "ocx-secret-3",
        "assertion-4",
        "sid=5",
        "arn:aws:iam::123456:role/test",
        "nested",
    ] {
        assert!(!raw.contains(leaked), "leaked sensitive value: {leaked}");
    }

    let parsed = parse_prompt_payload(
        &payload,
        &ParsePromptOptions {
            redact_secrets: true,
            ..Default::default()
        },
    );
    assert_eq!(parsed.request_metadata["max_tokens"], 4096);
    assert_eq!(parsed.request_metadata["thinking"]["budget_tokens"], 8192);
}

#[test]
fn relocation_and_failed_finalize_never_strand_in_flight_turns() {
    let root = unique_temp_dir("relocate");
    let mut store = SessionInspectorStore::new(&root, true);
    store.update_settings(&json!({ "persistToDisk": false }), 1_000);

    let body = json!({ "model": "gpt-5.4", "input": [{ "role": "user", "content": "Hello" }] })
        .to_string();
    // 1. Inbound capture has no conversation_id -> lands in `anon-req-move`.
    assert!(store.capture_turn_bytes(&CaptureTurnBytesInput {
        request_id: "req-move",
        conversation_id: None,
        provider: "openai",
        model: "gpt-5.4",
        client: None,
        inbound_protocol: None,
        wire_format_hint: Some("openai-responses"),
        payload_source: "inbound-fallback",
        endpoint_path: None,
        headers: None,
        body: body.as_bytes(),
        now_ms: 1_000,
    }));
    assert_eq!(store.list_sessions(None, false, 1_000).len(), 1);

    // 2. Outbound capture resolves real conversation_id -> atomically relocates without leaving an orphan.
    assert!(store.capture_turn_bytes(&CaptureTurnBytesInput {
        request_id: "req-move",
        conversation_id: Some("conv-real"),
        provider: "openai",
        model: "gpt-5.4",
        client: None,
        inbound_protocol: None,
        wire_format_hint: Some("openai-responses"),
        payload_source: "outbound",
        endpoint_path: None,
        headers: None,
        body: body.as_bytes(),
        now_ms: 1_100,
    }));
    let sessions = store.list_sessions(None, false, 1_100);
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "conv-real");

    // 3. Tighten memory cap so finalize_turn admission fails; turn must still clear in_flight.
    store.set_memory_limits(MemoryLimits {
        max_turn_bytes: 128,
        max_session_bytes: 128,
        max_total_bytes: 128,
    });
    assert!(!store.finalize_turn(FinalizeTurnInput {
        request_id: "req-move".to_owned(),
        provider: None,
        model: None,
        client: None,
        status: 200,
        duration_ms: 10,
        first_output_ms: None,
        usage: None,
        now_ms: 1_200,
    }));
    let turn = store.get_session_turn("conv-real", "req-move").unwrap();
    assert!(!turn.in_flight, "failed finalize must clear in_flight");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn streaming_utf8_carry_and_openai_responses_delta_merge_preserve_output() {
    // 1. Split multi-byte UTF-8 ("한글 — 🚀") 1 byte at a time through ResponseCaptureTap.
    let sse = "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n\
               data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"한글 — 🚀\"}}\n\n";
    let mut tap = ResponseCaptureTap::new(true, ResponseCaptureProtocol::Anthropic);
    for byte in sse.as_bytes() {
        tap.push_bytes(&[*byte]);
    }
    let (blocks, _) = tap.finish(true).expect("decoded blocks");
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].text.as_deref(), Some("한글 — 🚀"));

    // 2. OpenAI Responses `output_item.done` with empty arguments must NOT wipe streamed deltas.
    let mut rtap = ResponseCaptureTap::new(true, ResponseCaptureProtocol::OpenaiResponses);
    rtap.push_bytes(
        concat!(
            "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"id\":\"fc_1\",\"type\":\"function_call\",\"name\":\"read_file\",\"call_id\":\"call_1\",\"arguments\":\"\"}}\n\n",
            "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"fc_1\",\"delta\":\"{\\\"path\\\":\\\"a.rs\\\"}\"}\n\n",
            "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"id\":\"fc_1\",\"type\":\"function_call\",\"name\":\"read_file\",\"call_id\":\"call_1\",\"arguments\":\"\"}}\n\n"
        )
        .as_bytes(),
    );
    let (rblocks, _) = rtap.finish(true).expect("responses blocks");
    assert_eq!(rblocks.len(), 1);
    assert_eq!(rblocks[0].kind, PromptBlockKind::ToolCall);
    assert_eq!(rblocks[0].tool_name.as_deref(), Some("read_file"));
    assert!(rblocks[0].text.as_deref().unwrap().contains("a.rs"));
}

#[test]
fn google_tools_media_and_max_turns_per_session_and_hardlink_rejection() {
    // 1. Google Gemini functionCall, functionResponse, and inlineData parsing.
    let google = parse_prompt_payload(
        &json!({
            "contents": [
                { "role": "user", "parts": [{ "inlineData": { "mimeType": "image/png", "data": "AAAA" } }] },
                { "role": "model", "parts": [{ "functionCall": { "name": "lookup", "args": { "q": "rust" } } }] },
                { "role": "user", "parts": [{ "functionResponse": { "name": "lookup", "response": { "ok": true } } }] }
            ]
        }),
        &ParsePromptOptions {
            redact_secrets: true,
            ..Default::default()
        },
    );
    assert_eq!(google.wire_format, WireFormat::Google);
    assert_eq!(google.blocks.len(), 3);
    assert_eq!(google.blocks[0].kind, PromptBlockKind::Image);
    assert_eq!(google.blocks[1].kind, PromptBlockKind::ToolCall);
    assert_eq!(google.blocks[2].kind, PromptBlockKind::ToolResult);

    // 2. Enforce max_turns_per_session (clamped min 10).
    let root = unique_temp_dir("max-turns");
    let mut store = SessionInspectorStore::new(&root, true);
    store.update_settings(
        &json!({ "persistToDisk": false, "maxTurnsPerSession": 10 }),
        1_000,
    );
    for i in 1..=14 {
        let id = format!("t-{i}");
        let body = json!({ "model": "gpt-5.4", "input": format!("msg {i}") }).to_string();
        assert!(store.capture_turn_bytes(&CaptureTurnBytesInput {
            request_id: &id,
            conversation_id: Some("sess-cap-turns"),
            provider: "openai",
            model: "gpt-5.4",
            client: None,
            inbound_protocol: None,
            wire_format_hint: Some("openai-responses"),
            payload_source: "outbound",
            endpoint_path: None,
            headers: None,
            body: body.as_bytes(),
            now_ms: 1_000 + i * 10,
        }));
        store.finalize_turn(FinalizeTurnInput {
            request_id: id,
            provider: None,
            model: None,
            client: None,
            status: 200,
            duration_ms: 5,
            first_output_ms: None,
            usage: None,
            now_ms: 1_005 + i * 10,
        });
    }
    let detail = store
        .get_session_detail("sess-cap-turns", None, 2_000)
        .unwrap();
    assert_eq!(detail.turns.len(), 10);

    // 3. Hardlinked `.json` file rejected on disk load.
    #[cfg(unix)]
    {
        let sess_dir = store.sessions_dir();
        fs::create_dir_all(&sess_dir).unwrap();
        let src = root.join("hardlink-src.json");
        fs::write(
            &src,
            b"{\"id\":\"hl\",\"title\":\"hl\",\"startedAt\":1,\"lastActivityAt\":1,\"turns\":[]}",
        )
        .unwrap();
        fs::hard_link(&src, sess_dir.join("hl.json")).unwrap();
        let mut fresh = SessionInspectorStore::new(&root, true);
        assert!(fresh.get_session_detail("hl", None, 2_000).is_none());
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn non_base64_data_uri_cannot_bypass_redaction_and_symlink_sessions_dir_never_deletes_external() {
    let sentinel = concat!("sk-", "unit-test-sentinel-value-123456");
    let secret_payload = format!(
        "data:text/plain,Authorization: {} {sentinel} {}",
        "Bearer",
        "x".repeat(600)
    );
    let parsed = parse_prompt_payload(
        &json!({
            "model": "gpt-5.4",
            "prompt_cache_key": secret_payload,
            "tools": [{
                "name": "t1",
                "parameters": { "note": secret_payload }
            }],
            "input": [{ "role": "user", "content": "hi" }]
        }),
        &ParsePromptOptions {
            redact_secrets: true,
            ..Default::default()
        },
    );
    let meta_str = serde_json::to_string(&parsed.request_metadata).unwrap();
    assert!(!meta_str.contains(sentinel));
    assert!(meta_str.contains("[data-uri: text/plain,"));
    let tools_str = serde_json::to_string(&parsed.blocks).unwrap();
    assert!(!tools_str.contains(sentinel));

    #[cfg(unix)]
    {
        let root = unique_temp_dir("symlink-dir");
        let external_dir = root.join("external-victim");
        fs::create_dir_all(&external_dir).unwrap();
        let victim_file = external_dir.join("precious.json");
        fs::write(&victim_file, b"{\"keep\":true}").unwrap();

        let inspector_root = root.join("home").join("session-inspector");
        fs::create_dir_all(&inspector_root).unwrap();
        std::os::unix::fs::symlink(&external_dir, inspector_root.join("sessions")).unwrap();

        let mut store = SessionInspectorStore::new(root.join("home"), true);
        store.clear_sessions();
        assert!(
            victim_file.exists(),
            "clear_sessions must not delete through symlinked sessions dir"
        );
        assert_eq!(store.settings_state(1_000).storage_bytes, 0);
        let _ = fs::remove_dir_all(&root);
    }
}

#[test]
fn media_url_and_slashless_data_uri_redacted_and_symlink_inspector_root_rejected() {
    let api_sentinel = concat!("sk-", "media-url-sentinel-value-998877");
    let media_url =
        format!("https://user:url-pass-5566@cdn.example.com/pic.png?api_key={api_sentinel}");
    let slashless_data = format!("data:{api_sentinel},{}", "y".repeat(600));
    let parsed = parse_prompt_payload(
        &json!({
            "model": "claude-sonnet-4-6",
            "prompt_cache_key": slashless_data,
            "messages": [{
                "role": "user",
                "content": [{
                    "type": "image",
                    "source": { "type": "url", "media_type": "image/png", "url": media_url }
                }]
            }]
        }),
        &ParsePromptOptions {
            wire_format_hint: Some("anthropic"),
            redact_secrets: true,
            ..Default::default()
        },
    );
    let serialized = serde_json::to_string(&parsed.blocks).unwrap();
    assert!(!serialized.contains("url-pass-5566"));
    assert!(!serialized.contains(api_sentinel));
    let meta = serde_json::to_string(&parsed.request_metadata).unwrap();
    assert!(!meta.contains(api_sentinel));
    assert!(meta.contains("[data-uri: binary,"));

    #[cfg(unix)]
    {
        let root = unique_temp_dir("symlink-root");
        let victim = root.join("victim-dir");
        fs::create_dir_all(&victim).unwrap();
        fs::write(
            victim.join("settings.json"),
            br#"{"enabled":true,"redactSecrets":false}"#,
        )
        .unwrap();

        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        std::os::unix::fs::symlink(&victim, home.join("session-inspector")).unwrap();

        // load_settings MUST NOT load attacker settings through symlinked session-inspector dir.
        let mut store = SessionInspectorStore::new(&home, false);
        store.load_settings();
        assert!(!store.is_enabled());
        assert!(store.settings().redact_secrets);

        // update_settings & capture MUST NOT create subdirectories or files in victim dir.
        store.update_settings(&json!({ "enabled": true, "persistToDisk": true }), 1_000);
        let body = json!({ "model": "gpt-5.4", "input": "hi" }).to_string();
        assert!(store.capture_turn_bytes(&CaptureTurnBytesInput {
            request_id: "req-symlink-root",
            conversation_id: Some("sess-symlink-root"),
            provider: "openai",
            model: "gpt-5.4",
            client: None,
            inbound_protocol: None,
            wire_format_hint: Some("openai-responses"),
            payload_source: "outbound",
            endpoint_path: None,
            headers: None,
            body: body.as_bytes(),
            now_ms: 1_000,
        }));
        assert!(
            !victim.join("sessions").exists(),
            "persist_session must not create sessions/ inside symlinked session-inspector dir"
        );
        let _ = fs::remove_dir_all(&root);
    }
}
