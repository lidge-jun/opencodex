#![forbid(unsafe_code)]

use std::sync::Arc;

use ocx_wire::ir::{Fidelity, GoogleToolCallMetadata, ProviderOpaqueToolCallMetadata};
use ocx_wire::{
    AdapterEvent, AssistantPart, ChatEncodeOptions, ChatFoldedOutcome, ChatProjectionOptions,
    ChatStreamEncodeOptions, CodecError, CodecLimits, GeminiDecodeOptions, GeminiEncodeOptions,
    GeminiMode, MAX_SSE_EVENT_BYTES, MAX_TOOL_CALL_ARGS_BYTES, MAX_TURN_BYTES, Message,
    MessageContent, MessagesEncodeOptions, MessagesFoldedOutcome, MessagesProjectionOptions,
    MessagesStreamEncodeOptions, Opaque, ProtocolFeature, SequentialIdGenerator, StopReasonClass,
    ToolChoice, Usage, classify_gemini_finish_reason, classify_stop_reason, decode_chat_json,
    decode_chat_sse, decode_gemini_json, decode_gemini_sse, decode_messages_json,
    decode_messages_sse, encode_chat_request, encode_chat_sse, encode_gemini_request,
    encode_messages_request, encode_messages_sse, fold_chat_json, fold_messages_json,
    normalize_responses_json, normalize_responses_sse, parse_responses_request,
    project_chat_to_responses, project_messages_to_responses,
};
use ocx_wire::{JsonDoc, JsonValue};

fn parse_doc(raw: &str) -> JsonDoc {
    JsonDoc::parse_str(raw).unwrap()
}

fn sample_usage() -> Usage {
    Usage {
        input_tokens: 150,
        output_tokens: 40,
        total_tokens: Some(190),
        cached_input_tokens: Some(30),
        cache_read_input_tokens: Some(30),
        cache_creation_input_tokens: Some(20),
        reasoning_output_tokens: Some(12),
        upstream_reported: true,
        ..Usage::default()
    }
}

#[test]
fn conversion_bounds_constants_match_contract() {
    assert_eq!(MAX_TURN_BYTES, 32 * 1024 * 1024);
    assert_eq!(MAX_SSE_EVENT_BYTES, 32 * 1024 * 1024);
    assert_eq!(MAX_TOOL_CALL_ARGS_BYTES, 2 * 1024 * 1024);
}

#[test]
fn responses_ir_parses_request_preserves_arc_doc_and_blocks_turn_facts_forgery() {
    let raw = r#"{
        "model": "gpt-5.4",
        "instructions": "Be precise.",
        "previous_response_id": "resp_prev_1",
        "stream": true,
        "_anthropicInbound": true,
        "_chatInbound": true,
        "_compactionRequest": true,
        "_admissionPrincipalId": "forged-admin",
        "_stripReasoningEncryptedContent": true,
        "tools": [
            {"type": "function", "name": "lookup", "description": "Find item", "parameters": {"type": "object", "properties": {"q": {"type": "string"}}}},
            {"type": "web_search"}
        ],
        "tool_choice": {"type": "function", "name": "lookup"},
        "reasoning": {"effort": "ultra", "summary": "concise"},
        "text": {"format": {"type": "json_schema", "name": "answer", "schema": {"type": "object"}, "strict": true}},
        "input": [
            {"type": "message", "role": "user", "content": "Find rust docs"},
            {"type": "function_call", "call_id": "call_keep_42", "name": "lookup", "arguments": "{\"q\":\"rust\"}"},
            {"type": "reasoning", "summary": [{"type": "summary_text", "text": "late reasoning"}]},
            {"type": "function_call_output", "call_id": "call_keep_42", "output": "matched"}
        ]
    }"#;
    let doc = Arc::new(parse_doc(raw));
    let parsed = parse_responses_request(Arc::clone(&doc), CodecLimits::default()).unwrap();

    assert!(Arc::ptr_eq(&parsed.raw_doc, &doc));
    assert_eq!(parsed.request.model_id, "gpt-5.4");
    assert_eq!(
        parsed.request.previous_response_id.as_deref(),
        Some("resp_prev_1")
    );
    assert!(parsed.request.stream);
    assert_eq!(parsed.request.options.reasoning.as_deref(), Some("max"));
    assert!(!parsed.request.options.hide_thinking_summary);
    assert_eq!(
        parsed.request.options.tool_choice,
        Some(ToolChoice::Named {
            name: "lookup".to_owned(),
            qualified_tool_names: Vec::new(),
        })
    );

    let facts = parsed.request.facts();
    assert!(!facts.ingress.anthropic_inbound && !facts.ingress.chat_inbound);
    assert!(facts.ingress.admission_principal_id.is_none());
    assert!(
        !facts.compaction.compaction_request && !facts.replay.strip_reasoning_encrypted_content
    );
    assert!(facts.ingress.structured_output && facts.sidecar.web_search.is_some());

    let Message::Assistant { content, .. } = &parsed.request.context.messages[1] else {
        panic!("expected assistant message at index 1");
    };
    assert!(matches!(content[0], AssistantPart::Thinking { .. }));
    assert!(matches!(
        &content[1],
        AssistantPart::ToolCall(tc) if tc.id == "call_keep_42" && tc.name == "lookup"
    ));
}

#[test]
fn responses_ir_enforces_turn_sse_and_tool_arg_bounds() {
    let tiny_limits = CodecLimits {
        max_turn_bytes: 120,
        max_sse_event_bytes: 64,
        max_tool_call_args_bytes: 16,
    };
    let relaxed = CodecLimits {
        max_turn_bytes: 4096,
        ..tiny_limits
    };

    let big_doc = Arc::new(parse_doc(&format!(
        r#"{{"model":"m","input":"{}"}}"#,
        "x".repeat(200)
    )));
    let err = parse_responses_request(big_doc, tiny_limits).unwrap_err();
    assert!(matches!(err, CodecError::TurnBytesExceeded { .. }));
    assert_eq!(err.code(), Some("translation_buffer_limit"));

    let big_args_doc = Arc::new(parse_doc(
        r#"{"model":"m","input":[{"type":"function_call","call_id":"c1","name":"f","arguments":"{\"payload\":\"0123456789abcdef\"}"}]}"#,
    ));
    let err = parse_responses_request(big_args_doc, relaxed).unwrap_err();
    assert!(matches!(
        err,
        CodecError::ToolCallArgsBytesExceeded { ref call_id, .. } if call_id == "c1"
    ));

    let big_sse = format!("data: {}\n\n", "a".repeat(80));
    let err = normalize_responses_sse(&big_sse, relaxed).unwrap_err();
    assert!(matches!(err, CodecError::SseEventBytesExceeded { .. }));
}

#[test]
fn responses_sse_and_json_never_mask_truncation_or_cancel_as_success() {
    let truncated = "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n";
    let events = normalize_responses_sse(truncated, CodecLimits::default()).unwrap();
    assert!(matches!(
        events.last(),
        Some(AdapterEvent::Error { code: Some(c), .. }) if c == "missing_terminal_event"
    ));

    let cancelled_doc = parse_doc(
        r#"{"status":"cancelled","output":[{"type":"message","content":[{"type":"output_text","text":"half"}]}]}"#,
    );
    assert!(matches!(
        normalize_responses_json(&cancelled_doc, CodecLimits::default())
            .unwrap()
            .last(),
        Some(AdapterEvent::Error { .. })
    ));

    let incomplete_doc = parse_doc(
        r#"{"status":"incomplete","incomplete_details":{"reason":"length"},"output":[]}"#,
    );
    assert!(matches!(
        normalize_responses_json(&incomplete_doc, CodecLimits::default())
            .unwrap()
            .last(),
        Some(AdapterEvent::Incomplete { reason, .. }) if reason == "max_output_tokens"
    ));
}

#[test]
fn chat_projection_preserves_ids_holds_mid_batch_instructions_and_records_loss() {
    let chat_json = r#"{
        "model": "gpt-5",
        "n": 2,
        "seed": 42,
        "logprobs": true,
        "logit_bias": {"1": 2},
        "prediction": {"type": "content", "content": "hi"},
        "messages": [
            {"role": "system", "content": "Lead system"},
            {"role": "user", "content": "Check two files"},
            {
                "role": "assistant",
                "reasoning_content": "Let me inspect both.",
                "tool_calls": [
                    {"id": "call_verbatim_1", "type": "function", "function": {"name": "read", "arguments": "{\"path\":\"a\"}"}},
                    {"type": "function", "function": {"name": "read", "arguments": "{\"path\":\"b\"}"}}
                ]
            },
            {"role": "developer", "content": "Mid-batch reminder"},
            {"role": "tool", "tool_call_id": "call_verbatim_1", "content": "A"},
            {"role": "tool", "tool_call_id": "call_000001", "content": "B"}
        ]
    }"#;
    let doc = JsonDoc::parse_str(chat_json).unwrap();
    let mut ids = SequentialIdGenerator::new();
    let projected =
        project_chat_to_responses(&doc, &mut ids, &ChatProjectionOptions::default()).unwrap();

    assert_eq!(
        projected
            .doc
            .get("instructions")
            .and_then(JsonValue::as_str),
        Some("Lead system")
    );
    let input = projected.doc.get("input").unwrap().as_array().unwrap();
    // Order: user, reasoning, call_verbatim_1, call_000001, output1, output2, held developer!
    assert_eq!(input.len(), 7);
    assert_eq!(
        input[2]
            .as_object()
            .unwrap()
            .get("call_id")
            .and_then(JsonValue::as_str),
        Some("call_verbatim_1")
    );
    assert_eq!(
        input[3]
            .as_object()
            .unwrap()
            .get("call_id")
            .and_then(JsonValue::as_str),
        Some("call_000001")
    );
    assert_eq!(
        input[6]
            .as_object()
            .unwrap()
            .get("role")
            .and_then(JsonValue::as_str),
        Some("developer")
    );

    assert_eq!(projected.loss.fidelity, Fidelity::Degraded);
    for expected_unsupported in [
        ProtocolFeature::RequestMultipleChoices,
        ProtocolFeature::RequestSeed,
        ProtocolFeature::RequestLogprobs,
        ProtocolFeature::RequestLogitBias,
        ProtocolFeature::RequestPrediction,
    ] {
        assert!(
            projected
                .loss
                .unrepresentable_features
                .contains(&expected_unsupported),
            "missing unrepresentable feature {expected_unsupported:?}"
        );
    }
}

#[test]
fn chat_bidirectional_stream_and_fold_enforce_ids_stop_reasons_and_fail_closed() {
    // Parallel tool calls in Chat SSE preserve verbatim IDs and synthesize only missing IDs.
    let sse = concat!(
        "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"think\",\"tool_calls\":[{\"index\":0,\"id\":\"call_exact_1\",\"function\":{\"name\":\"get_a\",\"arguments\":\"{\\\"k\\\":\"}},{\"index\":1,\"function\":{\"name\":\"get_b\",\"arguments\":\"{\\\"x\\\":1}\"}}]},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"2}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\n",
        "data: [DONE]\n\n"
    );
    let mut ids = SequentialIdGenerator::new();
    let events = decode_chat_sse(sse, &mut ids, CodecLimits::default()).unwrap();
    let starts: Vec<(&str, &str)> = events
        .iter()
        .filter_map(|e| match e {
            AdapterEvent::ToolCallStart { id, name, .. } => Some((id.as_str(), name.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(
        starts,
        vec![("call_exact_1", "get_a"), ("call_000001", "get_b")]
    );
    assert!(matches!(
        events.last(),
        Some(AdapterEvent::Done { stop_reason: Some(r), .. }) if r == "tool_calls"
    ));

    // Unknown stop reason -> Incomplete (NEVER Done), and encoding/folding turns it into error!
    let unknown_sse = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"mystery_vendor_stop\"}]}\n\ndata: [DONE]\n\n";
    let unknown_events = decode_chat_sse(unknown_sse, &mut ids, CodecLimits::default()).unwrap();
    assert!(matches!(
        unknown_events.last(),
        Some(AdapterEvent::Incomplete { reason, .. }) if reason == "unknown_stop_reason:mystery_vendor_stop"
    ));
    let encoded_err =
        encode_chat_sse(&unknown_events, &ChatStreamEncodeOptions::default()).unwrap();
    assert!(encoded_err.contains("\"error\""));
    assert!(!encoded_err.contains("[DONE]"));
    let folded_err = fold_chat_json(&unknown_events, &ChatStreamEncodeOptions::default()).unwrap();
    assert!(matches!(
        folded_err,
        ChatFoldedOutcome::Error { status: 502, .. }
    ));

    // Truncated stream without [DONE] or finish_reason -> Error (never success!).
    let truncated_sse = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"},\"finish_reason\":null}]}\n\n";
    let trunc_events = decode_chat_sse(truncated_sse, &mut ids, CodecLimits::default()).unwrap();
    assert!(matches!(
        trunc_events.last(),
        Some(AdapterEvent::Error { .. })
    ));

    // JSON decode of Chat response.
    let json_doc = JsonDoc::parse_str(
        r#"{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"length"}],"usage":{"prompt_tokens":12,"completion_tokens":8}}"#,
    )
    .unwrap();
    let json_events = decode_chat_json(&json_doc, &mut ids, CodecLimits::default()).unwrap();
    assert!(matches!(
        json_events.last(),
        Some(AdapterEvent::Incomplete { reason, .. }) if reason == "max_output_tokens"
    ));
    let folded = fold_chat_json(&json_events, &ChatStreamEncodeOptions::default()).unwrap();
    let ChatFoldedOutcome::Completion(comp) = folded else {
        panic!("expected length completion");
    };
    assert_eq!(
        comp.root()
            .as_object()
            .unwrap()
            .get("choices")
            .unwrap()
            .as_array()
            .unwrap()[0]
            .as_object()
            .unwrap()
            .get("finish_reason")
            .and_then(JsonValue::as_str),
        Some("length")
    );
}

#[test]
fn messages_projection_encode_decode_and_sse_fold_parity() {
    let msg_json = r#"{
        "model": "claude-sonnet-5",
        "max_tokens": 4096,
        "top_k": 40,
        "system": [{"type": "text", "text": "You are helpful.", "cache_control": {"type": "ephemeral"}}],
        "thinking": {"type": "enabled", "budget_tokens": 4096},
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "Solve it"}]},
            {"role": "assistant", "content": [
                {"type": "redacted_thinking", "data": "red_opaque_1"},
                {"type": "thinking", "thinking": "Step 1", "signature": "sig_123"},
                {"type": "tool_use", "id": "toolu_keep_9", "name": "calc", "input": {"a": 1}}
            ]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_keep_9", "content": "2", "is_error": false}
            ]}
        ]
    }"#;
    let doc = JsonDoc::parse_str(msg_json).unwrap();
    let mut ids = SequentialIdGenerator::new();
    let projected =
        project_messages_to_responses(&doc, &mut ids, &MessagesProjectionOptions::default())
            .unwrap();

    assert_eq!(
        projected
            .doc
            .get("instructions")
            .and_then(JsonValue::as_str),
        Some("You are helpful.")
    );
    assert_eq!(
        projected
            .doc
            .get_path(&["reasoning", "effort"])
            .and_then(JsonValue::as_str),
        Some("low")
    );
    assert!(
        projected
            .loss
            .unrepresentable_features
            .contains(&ProtocolFeature::RequestTopK)
    );
    assert_eq!(projected.loss.fidelity, Fidelity::Degraded);

    // Encode AdapterEvents (redacted_thinking + thinking/signature + tool_use + done) -> Messages SSE & JSON fold.
    let events = vec![
        AdapterEvent::Heartbeat {
            replay_unsafe: false,
            preflight_ready: false,
        },
        AdapterEvent::RedactedThinking {
            data: Opaque::redacted("red_blob"),
        },
        AdapterEvent::ThinkingDelta {
            thinking: "Plan".to_owned(),
        },
        AdapterEvent::ThinkingSignature {
            signature: Opaque::text("sig_real_abc"),
            after_output: false,
        },
        AdapterEvent::TextDelta {
            text: "Running tool".to_owned(),
            phase: None,
            anthropic_thinking_signature: None,
        },
        AdapterEvent::ToolCallStart {
            id: "toolu_exact_77".to_owned(),
            name: "search".to_owned(),
            provider_metadata: None,
        },
        AdapterEvent::ToolCallDelta {
            arguments: "{\"q\":\"ocx\"}".to_owned(),
        },
        AdapterEvent::ToolCallEnd { incomplete: false },
        AdapterEvent::Done {
            usage: Some(sample_usage()),
            compaction_encrypted_content: None,
            stop_reason: Some("tool_use".to_owned()),
            end_turn: None,
            provider_state: None,
        },
    ];
    let opts = MessagesStreamEncodeOptions {
        id: "msg_test_1".to_owned(),
        model: "claude-sonnet-5".to_owned(),
        input_token_floor: Some(10),
        limits: CodecLimits::default(),
    };
    let sse = encode_messages_sse(&events, &opts).unwrap();
    assert!(sse.contains("event: message_start\n"));
    assert!(sse.contains("event: ping\n"));
    assert!(sse.contains("\"type\":\"redacted_thinking\""));
    assert!(sse.contains("\"type\":\"thinking_delta\""));
    assert!(sse.contains("\"type\":\"signature_delta\""));
    assert!(sse.contains("\"id\":\"toolu_exact_77\""));
    assert!(sse.contains("event: message_delta\n"));
    assert!(sse.contains("event: message_stop\n"));

    // Round-trip decode back to AdapterEvents and verify verbatim ID & exclusive->inclusive usage!
    let roundtrip = decode_messages_sse(&sse, &mut ids, CodecLimits::default()).unwrap();
    assert!(roundtrip.iter().any(
        |e| matches!(e, AdapterEvent::ToolCallStart { id, name, .. } if id == "toolu_exact_77" && name == "search")
    ));
    assert!(roundtrip.iter().any(
        |e| matches!(e, AdapterEvent::ThinkingSignature { signature, .. } if signature.as_str() == Some("sig_real_abc"))
    ));
    assert!(roundtrip.iter().any(
        |e| matches!(e, AdapterEvent::RedactedThinking { data } if data.as_str() == Some("red_blob"))
    ));
    let Some(AdapterEvent::Done {
        usage: Some(u),
        stop_reason,
        ..
    }) = roundtrip.last()
    else {
        panic!("expected Done with usage");
    };
    // Input tokens = 100 (exclusive) + 30 (cache_read) + 20 (cache_creation) = 150 inclusive!
    assert_eq!(u.input_tokens, 150);
    assert_eq!(u.output_tokens, 40);
    assert_eq!(stop_reason.as_deref(), Some("tool_use"));

    // Folded JSON message preserves blocks and stop_reason.
    let folded = fold_messages_json(&events, &opts).unwrap();
    let MessagesFoldedOutcome::Message(msg_doc) = folded else {
        panic!("expected folded Message");
    };
    assert_eq!(
        msg_doc.get("stop_reason").and_then(JsonValue::as_str),
        Some("tool_use")
    );
    // Exclusive input_tokens = 150 - 30 - 20 = 100.
    assert_eq!(
        msg_doc
            .get_path(&["usage", "input_tokens"])
            .and_then(JsonValue::as_f64),
        Some(100.0)
    );

    let err_sse = encode_messages_sse(
        &[AdapterEvent::Error {
            message: "upstream failed".to_owned(),
            usage: None,
            status: Some(529),
            error_type: Some("overloaded_error".to_owned()),
            code: None,
            api_key_recovery: false,
            retryable: None,
            retry_after_seconds: None,
            replay_safe_before_output: None,
        }],
        &opts,
    )
    .unwrap();
    assert!(!err_sse.contains("message_start") && !err_sse.contains("message_stop"));
    assert!(err_sse.contains("event: error\n"));

    let unknown_msg = JsonDoc::parse_str(
        r#"{"id":"m1","type":"message","role":"assistant","content":[{"type":"text","text":"x"}],"stop_reason":"mystery_reason"}"#,
    )
    .unwrap();
    let dec = decode_messages_json(&unknown_msg, &mut ids, CodecLimits::default()).unwrap();
    assert!(matches!(
        dec.last(),
        Some(AdapterEvent::Incomplete { reason, .. }) if reason == "unknown_stop_reason:mystery_reason"
    ));
}

#[test]
fn gemini_request_encoding_and_finish_reason_table_never_mask_errors() {
    let raw = r#"{
        "model": "gemini-3.5-flash",
        "instructions": "System guide",
        "tools": [{"type": "function", "name": "weather", "description": "Get weather", "parameters": {"type": "object"}}],
        "tool_choice": {"type": "function", "name": "weather"},
        "reasoning": {"effort": "high", "summary": "auto"},
        "text": {"format": {"type": "json_schema", "name": "out", "schema": {"type": "object"}}},
        "input": [
            {"type": "message", "role": "user", "content": "Weather in Seoul?"},
            {"type": "function_call", "call_id": "call_g1", "name": "weather", "arguments": "{\"city\":\"Seoul\"}", "extra_content": {"google": {"thought_signature": "sig_g1"}}},
            {"type": "function_call_output", "call_id": "call_g1", "output": "[tool error] timeout"}
        ]
    }"#;
    let parsed = parse_responses_request(
        Arc::new(JsonDoc::parse_str(raw).unwrap()),
        CodecLimits::default(),
    )
    .unwrap();
    let mut ids = SequentialIdGenerator::new();
    let encoded = encode_gemini_request(
        &parsed.request,
        &mut ids,
        &GeminiEncodeOptions {
            include_thoughts: true,
            ..GeminiEncodeOptions::default()
        },
    )
    .unwrap();

    assert_eq!(
        encoded
            .doc
            .get_path(&["toolConfig", "functionCallingConfig", "mode"])
            .and_then(JsonValue::as_str),
        Some("ANY")
    );
    assert_eq!(
        encoded
            .doc
            .get_path(&["generationConfig", "thinkingConfig", "thinkingLevel"])
            .and_then(JsonValue::as_str),
        Some("high")
    );
    assert_eq!(
        encoded
            .doc
            .get_path(&["generationConfig", "responseMimeType"])
            .and_then(JsonValue::as_str),
        Some("application/json")
    );
    let contents = encoded.doc.get("contents").unwrap().as_array().unwrap();
    assert_eq!(contents.len(), 3);
    let fc_part = contents[1]
        .as_object()
        .unwrap()
        .get("parts")
        .unwrap()
        .as_array()
        .unwrap()[0]
        .as_object()
        .unwrap();
    assert_eq!(
        fc_part.get("thoughtSignature").and_then(JsonValue::as_str),
        Some("sig_g1")
    );
    let fr_part = contents[2]
        .as_object()
        .unwrap()
        .get("parts")
        .unwrap()
        .as_array()
        .unwrap()[0]
        .as_object()
        .unwrap()
        .get("functionResponse")
        .unwrap()
        .as_object()
        .unwrap();
    assert!(
        fr_part
            .get("response")
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("error")
    );

    for (raw, expected) in [
        ("STOP", StopReasonClass::Normal),
        ("MAX_TOKENS", StopReasonClass::MaxTokens),
        ("SAFETY", StopReasonClass::ContentFilter),
        ("RECITATION", StopReasonClass::ContentFilter),
        ("MALFORMED_FUNCTION_CALL", StopReasonClass::MalformedOutput),
        ("UNKNOWN_NEW_FINISH", StopReasonClass::Unknown),
    ] {
        assert_eq!(classify_gemini_finish_reason(raw), expected);
    }
    assert_eq!(
        classify_stop_reason("unknown_anything"),
        StopReasonClass::Unknown
    );

    let safety_doc = parse_doc(
        r#"{"candidates":[{"content":{"parts":[{"text":"partial"}]},"finishReason":"SAFETY"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2}}"#,
    );
    let safety_events =
        decode_gemini_json(&safety_doc, &mut ids, &GeminiDecodeOptions::default()).unwrap();
    assert!(
        matches!(safety_events.last(), Some(AdapterEvent::Incomplete { reason, .. }) if reason == "content_filter")
    );

    let malformed_doc = parse_doc(
        r#"{"candidates":[{"content":{"parts":[]},"finishReason":"MALFORMED_FUNCTION_CALL"}]}"#,
    );
    let malformed_events =
        decode_gemini_json(&malformed_doc, &mut ids, &GeminiDecodeOptions::default()).unwrap();
    assert!(matches!(
        malformed_events.last(),
        Some(AdapterEvent::Error {
            status: Some(502),
            ..
        })
    ));

    // MAX_TOKENS after a started tool call -> Error (truncated mid tool call!)
    let trunc_call_sse = "data: {\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"hm\",\"thoughtSignature\":\"tsig_1\"},{\"functionCall\":{\"id\":\"fc_keep\",\"name\":\"run\",\"args\":{\"x\":1}}}]},\"finishReason\":\"MAX_TOKENS\"}],\"usageMetadata\":{\"promptTokenCount\":10,\"toolUsePromptTokenCount\":3,\"candidatesTokenCount\":4,\"thoughtsTokenCount\":2}}\n\n";
    let trunc_events = decode_gemini_sse(
        trunc_call_sse,
        &mut ids,
        &GeminiDecodeOptions {
            include_thought_summaries: true,
            ..GeminiDecodeOptions::default()
        },
    )
    .unwrap();
    assert!(trunc_events.iter().any(|e| matches!(
        e,
        AdapterEvent::ToolCallStart {
            id,
            provider_metadata: Some(ProviderOpaqueToolCallMetadata {
                google: Some(GoogleToolCallMetadata {
                    thought_signature: Some(sig)
                })
            }),
            ..
        } if id == "fc_keep" && sig == "tsig_1"
    )));
    assert!(matches!(
        trunc_events.last(),
        Some(AdapterEvent::Error {
            status: Some(502),
            usage: Some(u),
            ..
        }) if u.input_tokens == 13 && u.output_tokens == 6
    ));

    // promptFeedback.blockReason -> 400 invalid_prompt non-retryable Error
    let blocked_doc =
        JsonDoc::parse_str(r#"{"promptFeedback":{"blockReason":"PROHIBITED_CONTENT"}}"#).unwrap();
    let blocked =
        decode_gemini_json(&blocked_doc, &mut ids, &GeminiDecodeOptions::default()).unwrap();
    assert!(matches!(
        blocked.last(),
        Some(AdapterEvent::Error {
            status: Some(400),
            code: Some(c),
            retryable: Some(false),
            ..
        }) if c == "invalid_prompt"
    ));

    // Cloud Code Assist wrapper missing -> Error
    let cca_missing = decode_gemini_sse(
        "data: {\"candidates\":[]}\n\n",
        &mut ids,
        &GeminiDecodeOptions {
            mode: GeminiMode::CloudCodeAssist,
            ..GeminiDecodeOptions::default()
        },
    )
    .unwrap();
    assert!(matches!(
        cca_missing.last(),
        Some(AdapterEvent::Error { .. })
    ));

    // Unknown finish reason -> Incomplete (never Done!)
    let unknown_doc = JsonDoc::parse_str(
        r#"{"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"BRAND_NEW_ERROR"}]}"#,
    )
    .unwrap();
    let unknown =
        decode_gemini_json(&unknown_doc, &mut ids, &GeminiDecodeOptions::default()).unwrap();
    assert!(matches!(
        unknown.last(),
        Some(AdapterEvent::Incomplete { reason, .. }) if reason == "unknown_stop_reason:BRAND_NEW_ERROR"
    ));
}

#[test]
fn chat_and_messages_request_encoders_preserve_ids_and_handle_empty_ids() {
    let raw = r#"{
        "model": "gpt-5",
        "stream": true,
        "instructions": "Sys",
        "tools": [{"type": "function", "name": "ping", "parameters": {"type": "object"}}],
        "input": [
            {"type": "message", "role": "user", "content": "Go"},
            {"type": "function_call", "call_id": "verbatim_99", "name": "ping", "arguments": "{}"},
            {"type": "function_call", "call_id": "", "name": "ping", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "verbatim_99", "output": "pong"}
        ]
    }"#;
    let parsed = parse_responses_request(
        Arc::new(JsonDoc::parse_str(raw).unwrap()),
        CodecLimits::default(),
    )
    .unwrap();

    let mut chat_ids = SequentialIdGenerator::new();
    let chat_req = encode_chat_request(
        &parsed.request,
        &mut chat_ids,
        &ChatEncodeOptions::default(),
    )
    .unwrap();
    let chat_msgs = chat_req.doc.get("messages").unwrap().as_array().unwrap();
    let asst_calls = chat_msgs[2]
        .as_object()
        .unwrap()
        .get("tool_calls")
        .unwrap()
        .as_array()
        .unwrap();
    assert_eq!(
        asst_calls[0]
            .as_object()
            .unwrap()
            .get("id")
            .and_then(JsonValue::as_str),
        Some("verbatim_99")
    );
    assert_eq!(
        asst_calls[1]
            .as_object()
            .unwrap()
            .get("id")
            .and_then(JsonValue::as_str),
        Some("call_ocx_minted_000001")
    );

    let mut msg_ids = SequentialIdGenerator::new();
    let anth_req = encode_messages_request(
        &parsed.request,
        &mut msg_ids,
        &MessagesEncodeOptions::default(),
    )
    .unwrap();
    let anth_msgs = anth_req.doc.get("messages").unwrap().as_array().unwrap();
    let asst_blocks = anth_msgs[1]
        .as_object()
        .unwrap()
        .get("content")
        .unwrap()
        .as_array()
        .unwrap();
    assert_eq!(
        asst_blocks[0]
            .as_object()
            .unwrap()
            .get("id")
            .and_then(JsonValue::as_str),
        Some("verbatim_99")
    );
    assert_eq!(
        asst_blocks[1]
            .as_object()
            .unwrap()
            .get("id")
            .and_then(JsonValue::as_str),
        Some("toolu_000001")
    );
    // Sanity check parsed tool result content is text "pong".
    assert!(matches!(
        &parsed.request.context.messages[2],
        Message::ToolResult { content: MessageContent::Text(t), .. } if t == "pong"
    ));
}
