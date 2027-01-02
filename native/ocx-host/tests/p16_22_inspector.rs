#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use ocx_host::inspector::{
    BranchReason, CaptureTurnBytesInput, CapturedTurnUsage, FinalizeTurnInput, MAX_SESSION_BYTES,
    MAX_TOTAL_BYTES, MAX_TURN_BYTES, MemoryLimits, ParsePromptOptions, PrefixDivergenceReason,
    PrefixDivergenceStatus, PromptBlockKind, PromptBlockSection, ResponseCaptureProtocol,
    ResponseCaptureTap, SessionInspectorStore, WireFormat, capture_json_response,
    compute_cache_cutoff, compute_prefix_divergence, deserialize_session, expanded_retained_bytes,
    parse_prompt_payload, serialize_session_v2,
};
use serde_json::json;

fn unique_temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ocx-p16-22-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn enable_store(store: &mut SessionInspectorStore, persist: bool) {
    store.update_settings(
        &json!({ "enabled": true, "persistToDisk": persist, "redactSecrets": true }),
        1_000,
    );
}

#[test]
fn disabled_inspector_performs_zero_body_copy_and_zero_disk_io() {
    let root = unique_temp_dir("disabled");
    let mut store = SessionInspectorStore::new(&root, false);
    assert!(!store.is_enabled());

    // Even a huge payload exceeding MAX_TURN_BYTES returns immediately with zero disk writes.
    let huge = vec![b'x'; MAX_TURN_BYTES + 1024];
    let captured = store.capture_turn_bytes(&CaptureTurnBytesInput {
        request_id: "req-disabled",
        conversation_id: Some("conv-disabled"),
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        client: Some("claude"),
        inbound_protocol: Some("anthropic"),
        wire_format_hint: Some("anthropic"),
        payload_source: "outbound",
        endpoint_path: Some("/v1/messages"),
        headers: None,
        body: &huge,
        now_ms: 1_000,
    });
    assert!(!captured);
    assert!(!store.sessions_dir().exists());
    assert!(!store.settings_path().exists());

    // ResponseCaptureTap and capture_json_response are zero-copy no-ops when disabled.
    let mut tap = ResponseCaptureTap::new(false, ResponseCaptureProtocol::Anthropic);
    assert!(!tap.is_active());
    tap.push_bytes(b"data: {\"type\":\"content_block_delta\"}\n\n");
    assert!(tap.finish(true).is_none());

    assert!(
        capture_json_response(
            false,
            br#"{"id":"msg_1","content":[{"type":"text","text":"hello"}]}"#,
            ResponseCaptureProtocol::Anthropic,
            true,
        )
        .is_none()
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn strict_16_64_128_mib_defaults_and_turn_session_total_eviction() {
    assert_eq!(MAX_TURN_BYTES, 16 * 1024 * 1024);
    assert_eq!(MAX_SESSION_BYTES, 64 * 1024 * 1024);
    assert_eq!(MAX_TOTAL_BYTES, 128 * 1024 * 1024);

    let root = unique_temp_dir("caps");
    let mut store = SessionInspectorStore::new(&root, false).with_memory_limits(MemoryLimits {
        max_turn_bytes: 8_000,
        max_session_bytes: 14_000,
        max_total_bytes: 22_000,
    });
    enable_store(&mut store, false);

    // 1. Oversized turn (> max_turn_bytes) is rejected immediately before admission.
    let oversized_body = json!({
        "model": "claude-sonnet-4-6",
        "messages": [{ "role": "user", "content": "x".repeat(9_000) }]
    })
    .to_string();
    assert!(!store.capture_turn_bytes(&CaptureTurnBytesInput {
        request_id: "req-too-big",
        conversation_id: Some("sess-cap"),
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        client: None,
        inbound_protocol: None,
        wire_format_hint: Some("anthropic"),
        payload_source: "outbound",
        endpoint_path: None,
        headers: None,
        body: oversized_body.as_bytes(),
        now_ms: 1_000,
    }));

    // 2. Per-session cap strips raw bodies / evicts completed older turns to stay <= 14_000 bytes.
    for i in 1..=6 {
        let req_id = format!("req-s1-{i}");
        let body = json!({
            "model": "gpt-5.4",
            "input": [{ "role": "user", "content": format!("Turn {i}: {}", "a".repeat(900)) }]
        })
        .to_string();
        assert!(store.capture_turn_bytes(&CaptureTurnBytesInput {
            request_id: &req_id,
            conversation_id: Some("sess-1"),
            provider: "openai",
            model: "gpt-5.4",
            client: Some("codex"),
            inbound_protocol: None,
            wire_format_hint: Some("openai-responses"),
            payload_source: "outbound",
            endpoint_path: None,
            headers: None,
            body: body.as_bytes(),
            now_ms: 1_000 + i * 100,
        }));
        assert!(store.finalize_turn(FinalizeTurnInput {
            request_id: req_id,
            provider: None,
            model: None,
            client: None,
            status: 200,
            duration_ms: 50,
            first_output_ms: Some(10),
            usage: Some(CapturedTurnUsage {
                input_tokens: Some(400),
                output_tokens: Some(50),
                ..Default::default()
            }),
            now_ms: 1_050 + i * 100,
        }));
        let usage = store.memory_usage();
        assert!(
            usage.session_bytes["sess-1"] <= 14_000,
            "session exceeded cap: {}",
            usage.session_bytes["sess-1"]
        );
    }

    // 3. Adding a second and third session triggers total-budget eviction so total <= 22_000 bytes.
    for s in 2..=4 {
        let sid = format!("sess-{s}");
        let req_id = format!("req-s{s}-1");
        let body = json!({
            "model": "gpt-5.4",
            "input": [{ "role": "user", "content": format!("Session {s}: {}", "b".repeat(1_200)) }]
        })
        .to_string();
        assert!(store.capture_turn_bytes(&CaptureTurnBytesInput {
            request_id: &req_id,
            conversation_id: Some(&sid),
            provider: "openai",
            model: "gpt-5.4",
            client: None,
            inbound_protocol: None,
            wire_format_hint: Some("openai-responses"),
            payload_source: "outbound",
            endpoint_path: None,
            headers: None,
            body: body.as_bytes(),
            now_ms: 5_000 + s * 500,
        }));
        store.finalize_turn(FinalizeTurnInput {
            request_id: req_id,
            provider: None,
            model: None,
            client: None,
            status: 200,
            duration_ms: 20,
            first_output_ms: None,
            usage: None,
            now_ms: 5_100 + s * 500,
        });
        let usage = store.memory_usage();
        assert!(
            usage.total_bytes <= 22_000,
            "total store bytes exceeded cap: {}",
            usage.total_bytes
        );
    }

    // Verify expanded_retained_bytes short-circuits cleanly above limit.
    let val = json!({ "big": "z".repeat(2_000) });
    assert_eq!(expanded_retained_bytes(&val, 500), 501);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn reads_legacy_v1_json_and_roundtrips_v2_deduplicated_sessions() {
    let root = unique_temp_dir("legacy-json");
    let sessions_dir = root.join("session-inspector").join("sessions");
    fs::create_dir_all(&sessions_dir).unwrap();

    // Write a legacy V1 `.json` session record directly on disk with stale inFlight=true and stuck turnNumbers.
    let parsed_t1 = parse_prompt_payload(
        &json!({
            "model": "claude-sonnet-4-6",
            "system": "Be helpful.",
            "messages": [{ "role": "user", "content": "Legacy turn one" }]
        }),
        &ParsePromptOptions {
            wire_format_hint: Some("anthropic"),
            redact_secrets: true,
            ..Default::default()
        },
    );
    let parsed_t2 = parse_prompt_payload(
        &json!({
            "model": "claude-sonnet-4-6",
            "system": "Be helpful.",
            "messages": [
                { "role": "user", "content": "Legacy turn one" },
                { "role": "assistant", "content": "Sure." },
                { "role": "user", "content": "Legacy turn two" }
            ]
        }),
        &ParsePromptOptions {
            wire_format_hint: Some("anthropic"),
            redact_secrets: true,
            ..Default::default()
        },
    );

    let legacy_v1 = json!({
        "id": "legacy-sess-01",
        "title": "Legacy session",
        "client": "claude",
        "startedAt": 1_000,
        "lastActivityAt": 2_000,
        "turns": [
            {
                "id": "t1",
                "turnNumber": 1,
                "timestamp": 1_000,
                "inFlight": true,
                "provider": "anthropic",
                "model": "claude-sonnet-4-6",
                "wireFormat": "anthropic",
                "payloadSource": "outbound",
                "requestMetadata": {},
                "settingsSnapshot": parsed_t1.settings_snapshot,
                "settingsFingerprint": parsed_t1.settings_fingerprint,
                "blocks": parsed_t1.blocks,
                "totalEstimatedTokens": parsed_t1.total_estimated_tokens,
                "divergence": { "status": "first", "sharedPrefixBlocks": 0, "parentTotalBlocks": 0, "overlapRatio": 1.0 },
                "cacheCutoff": { "cachedTokens": 0, "confidence": "none", "breakpointBlockIndices": [] },
                "tree": { "parentTurnId": null, "branchId": "main", "branchDepth": 0, "isBranchPoint": false }
            },
            {
                "id": "t2",
                "turnNumber": 1,
                "timestamp": 2_000,
                "inFlight": true,
                "provider": "anthropic",
                "model": "claude-sonnet-4-6",
                "wireFormat": "anthropic",
                "payloadSource": "outbound",
                "requestMetadata": {},
                "settingsSnapshot": parsed_t2.settings_snapshot,
                "settingsFingerprint": parsed_t2.settings_fingerprint,
                "blocks": parsed_t2.blocks,
                "totalEstimatedTokens": parsed_t2.total_estimated_tokens,
                "divergence": { "status": "first", "sharedPrefixBlocks": 0, "parentTotalBlocks": 0, "overlapRatio": 1.0 },
                "cacheCutoff": { "cachedTokens": 0, "confidence": "none", "breakpointBlockIndices": [] },
                "tree": { "parentTurnId": null, "branchId": "main", "branchDepth": 0, "isBranchPoint": false }
            }
        ]
    });
    fs::write(
        sessions_dir.join("legacy-sess-01.json"),
        serde_json::to_vec(&legacy_v1).unwrap(),
    )
    .unwrap();

    // Symlinked JSON files must be skipped safely.
    #[cfg(unix)]
    {
        let external = root.join("outside.json");
        fs::write(&external, serde_json::to_vec(&legacy_v1).unwrap()).unwrap();
        std::os::unix::fs::symlink(&external, sessions_dir.join("evil-symlink.json")).unwrap();
    }

    let mut store = SessionInspectorStore::new(&root, true);
    let detail = store
        .get_session_detail("legacy-sess-01", None, 3_000)
        .expect("legacy session loaded");
    assert_eq!(detail.turns.len(), 2);
    assert!(!detail.turns[0].in_flight);
    assert!(!detail.turns[1].in_flight);
    assert_eq!(detail.turns[0].turn_number, 1);
    assert_eq!(detail.turns[1].turn_number, 2);
    assert_eq!(
        detail.turns[1].divergence.status,
        PrefixDivergenceStatus::AppendOnly
    );
    assert_eq!(detail.turns[1].tree.parent_turn_id.as_deref(), Some("t1"));

    // Verify V2 deduplication round-trips identically and reuses repeated block blobs.
    let loaded = deserialize_session(&legacy_v1, true).unwrap();
    let v2 = serialize_session_v2(&loaded);
    assert_eq!(v2["format"], 2);
    let blobs = v2["blobs"].as_object().unwrap();
    // 2 turns have 2 + 4 = 6 blocks total, but system + first user message are shared -> <= 4 unique blobs!
    assert!(
        blobs.len() <= 4,
        "expected deduplicated blobs, got {}",
        blobs.len()
    );
    let roundtripped = deserialize_session(&v2, true).unwrap();
    assert_eq!(roundtripped.turns.len(), 2);
    assert_eq!(
        roundtripped.turns[0].blocks[0].text,
        loaded.turns[0].blocks[0].text
    );
    assert_eq!(
        roundtripped.turns[1].blocks[3].text,
        loaded.turns[1].blocks[3].text
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn parser_analyzer_and_response_capture_parity_across_wire_formats() {
    // 1. Anthropic sliding cache_control + volatile billing header -> AppendOnly (not diverged!).
    let mut headers = BTreeMap::new();
    headers.insert(
        "anthropic-beta".to_owned(),
        "prompt-caching-2024-07-31".to_owned(),
    );
    let t1 = parse_prompt_payload(
        &json!({
            "model": "claude-sonnet-4-6",
            "tools": [{ "name": "read_file", "description": "Read file", "input_schema": { "type": "object" } }],
            "system": [
                { "type": "text", "text": "x-anthropic-billing-header: turn=1" },
                { "type": "text", "text": "Core system prompt", "cache_control": { "type": "ephemeral", "ttl": "5m" } }
            ],
            "messages": [{ "role": "user", "content": [{ "type": "text", "text": "Hello", "cache_control": { "type": "ephemeral" } }] }]
        }),
        &ParsePromptOptions {
            wire_format_hint: Some("anthropic"),
            headers: Some(&headers),
            redact_secrets: true,
            ..Default::default()
        },
    );
    assert_eq!(t1.wire_format, WireFormat::Anthropic);
    assert_eq!(t1.blocks[1].volatile_header, Some(true));
    assert_eq!(t1.breakpoint_block_indices, vec![2, 3]);

    let t2 = parse_prompt_payload(
        &json!({
            "model": "claude-sonnet-4-6",
            "tools": [{ "name": "read_file", "description": "Read file", "input_schema": { "type": "object" } }],
            "system": [
                { "type": "text", "text": "x-anthropic-billing-header: turn=2" },
                { "type": "text", "text": "Core system prompt" }
            ],
            "messages": [
                { "role": "user", "content": [{ "type": "text", "text": "Hello" }] },
                { "role": "assistant", "content": [{ "type": "text", "text": "Hi!" }] },
                { "role": "user", "content": [{ "type": "text", "text": "Next step", "cache_control": { "type": "ephemeral" } }] }
            ]
        }),
        &ParsePromptOptions {
            wire_format_hint: Some("anthropic"),
            redact_secrets: true,
            ..Default::default()
        },
    );
    let view1 = ocx_host::inspector::analyzer::DivergenceTurnView {
        id: "t1",
        turn_number: 1,
        blocks: &t1.blocks,
        settings_snapshot: &t1.settings_snapshot,
        settings_fingerprint: &t1.settings_fingerprint,
    };
    let div_append = compute_prefix_divergence(
        Some(view1),
        &t2.blocks,
        &t2.settings_snapshot,
        &t2.settings_fingerprint,
    );
    assert_eq!(div_append.status, PrefixDivergenceStatus::AppendOnly);

    // 2. Tool definition edit pinpoints first_divergent_tool_name.
    let t3 = parse_prompt_payload(
        &json!({
            "model": "claude-sonnet-4-6",
            "tools": [{ "name": "read_file", "description": "Read file UPDATED", "input_schema": { "type": "object" } }],
            "system": [
                { "type": "text", "text": "x-anthropic-billing-header: turn=3" },
                { "type": "text", "text": "Core system prompt" }
            ],
            "messages": [{ "role": "user", "content": [{ "type": "text", "text": "Hello" }] }]
        }),
        &ParsePromptOptions {
            wire_format_hint: Some("anthropic"),
            redact_secrets: true,
            ..Default::default()
        },
    );
    let view1_again = ocx_host::inspector::analyzer::DivergenceTurnView {
        id: "t1",
        turn_number: 1,
        blocks: &t1.blocks,
        settings_snapshot: &t1.settings_snapshot,
        settings_fingerprint: &t1.settings_fingerprint,
    };
    let div_tool = compute_prefix_divergence(
        Some(view1_again),
        &t3.blocks,
        &t3.settings_snapshot,
        &t3.settings_fingerprint,
    );
    assert_eq!(div_tool.status, PrefixDivergenceStatus::Diverged);
    assert_eq!(div_tool.reason, Some(PrefixDivergenceReason::ToolsChanged));
    assert_eq!(
        div_tool.first_divergent_tool_name.as_deref(),
        Some("read_file")
    );

    // 3. Cache cutoff calibration.
    let cutoff = compute_cache_cutoff(
        &t2.blocks,
        t2.total_estimated_tokens,
        Some(&CapturedTurnUsage {
            input_tokens: Some(100),
            cache_read_input_tokens: Some(60),
            ..Default::default()
        }),
        None,
        t2.breakpoint_block_indices.clone(),
    );
    assert_eq!(cutoff.confidence, "reported");
    assert_eq!(cutoff.hit_rate, Some(0.6));
    assert!(cutoff.estimated_cutoff_block_index.is_some());

    // 4. OpenAI Chat + Google + OpenAI Responses parsing & secret redaction.
    let secret_token = concat!("sk-", "inspector-unit-secret-998877");
    let chat = parse_prompt_payload(
        &json!({
            "model": "gpt-4o",
            "messages": [
                { "role": "system", "content": format!("Never leak {secret_token}") },
                { "role": "user", "content": "Hi" }
            ]
        }),
        &ParsePromptOptions {
            redact_secrets: true,
            ..Default::default()
        },
    );
    assert_eq!(chat.wire_format, WireFormat::OpenaiChat);
    assert!(
        !chat.blocks[0]
            .text
            .as_deref()
            .unwrap()
            .contains(secret_token)
    );

    let google = parse_prompt_payload(
        &json!({
            "systemInstruction": { "parts": [{ "text": "Gemini system" }] },
            "contents": [{ "role": "user", "parts": [{ "text": "Explain Rust" }] }]
        }),
        &ParsePromptOptions {
            redact_secrets: true,
            ..Default::default()
        },
    );
    assert_eq!(google.wire_format, WireFormat::Google);
    assert_eq!(google.blocks[0].section, PromptBlockSection::System);

    // 5. SSE response capture across Anthropic & OpenAI Responses + attach to store + tree fork.
    let mut tap = ResponseCaptureTap::new(true, ResponseCaptureProtocol::Anthropic);
    tap.push_bytes(
        concat!(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_abc\"}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Plan A\"}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Done!\"}}\n\n"
        )
        .as_bytes(),
    );
    let (resp_blocks, upstream_id) = tap.finish(true).expect("captured response");
    assert_eq!(upstream_id.as_deref(), Some("msg_abc"));
    assert_eq!(resp_blocks.len(), 2);
    assert_eq!(resp_blocks[0].kind, PromptBlockKind::Thinking);
    assert_eq!(resp_blocks[1].text.as_deref(), Some("Done!"));

    let root = unique_temp_dir("tree-fork");
    let mut store = SessionInspectorStore::new(&root, true);
    store.update_settings(&json!({ "persistToDisk": false }), 1_000);
    let b1 = json!({ "model": "gpt-5.4", "instructions": "Sys", "input": [{ "role": "user", "content": "A" }] }).to_string();
    let b2 = json!({ "model": "gpt-5.4", "instructions": "Sys", "input": [{ "role": "user", "content": "A" }, { "role": "assistant", "content": "B" }, { "role": "user", "content": "C" }] }).to_string();
    let b3_fork = json!({ "model": "gpt-5.4", "instructions": "Sys", "input": [{ "role": "user", "content": "A" }, { "role": "user", "content": "Fork D" }] }).to_string();
    for (id, body, ts) in [("r1", b1, 1_000), ("r2", b2, 2_000), ("r3", b3_fork, 3_000)] {
        assert!(store.capture_turn_bytes(&CaptureTurnBytesInput {
            request_id: id,
            conversation_id: Some("fork-sess"),
            provider: "openai",
            model: "gpt-5.4",
            client: None,
            inbound_protocol: None,
            wire_format_hint: Some("openai-responses"),
            payload_source: "outbound",
            endpoint_path: None,
            headers: None,
            body: body.as_bytes(),
            now_ms: ts,
        }));
    }
    assert!(store.attach_turn_response("r1", resp_blocks, upstream_id, 1_500));
    let detail = store
        .get_session_detail("fork-sess", Some("r3"), 4_000)
        .unwrap();
    assert_eq!(detail.turns[2].tree.parent_turn_id.as_deref(), Some("r1"));
    assert_eq!(detail.turns[2].tree.branch_reason, Some(BranchReason::Fork));
    assert_eq!(
        store
            .get_session_turn("fork-sess", "r1")
            .unwrap()
            .upstream_response_id
            .as_deref(),
        Some("msg_abc")
    );
    let _ = fs::remove_dir_all(&root);
}
