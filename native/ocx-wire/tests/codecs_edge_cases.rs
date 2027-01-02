#![forbid(unsafe_code)]

use ocx_wire::codecs::chat::{
    ChatFoldedOutcome, ChatProjectionOptions, ChatStreamEncodeOptions, decode_chat_json,
    decode_chat_sse, encode_chat_sse, fold_chat_json, project_chat_to_responses,
};
use ocx_wire::codecs::common::{
    CodecError, CodecLimits, SequentialIdGenerator, terminal_event_for_stop_reason,
};
use ocx_wire::codecs::gemini::{GeminiDecodeOptions, decode_gemini_json};
use ocx_wire::codecs::messages::{
    MessagesFoldedOutcome, MessagesProjectionOptions, MessagesStreamEncodeOptions,
    decode_messages_json, decode_messages_sse, encode_messages_sse, fold_messages_json,
    project_messages_to_responses,
};
use ocx_wire::codecs::responses_ir::normalize_responses_sse;
use ocx_wire::ir::AdapterEvent;
use ocx_wire::json_doc::JsonDoc;

#[test]
fn messages_sse_enforces_cumulative_tool_args_limit() {
    let limits = CodecLimits {
        max_turn_bytes: 1024 * 1024,
        max_sse_event_bytes: 1024 * 1024,
        max_tool_call_args_bytes: 100,
    };
    let opts = MessagesStreamEncodeOptions {
        limits,
        ..MessagesStreamEncodeOptions::default()
    };
    let chunk = "a".repeat(40);
    let events = vec![
        AdapterEvent::ToolCallStart {
            id: "toolu_cum".to_owned(),
            name: "write".to_owned(),
            provider_metadata: None,
        },
        AdapterEvent::ToolCallDelta {
            arguments: chunk.clone(),
        },
        AdapterEvent::ToolCallDelta {
            arguments: chunk.clone(),
        },
        AdapterEvent::ToolCallDelta { arguments: chunk },
    ];
    let err = encode_messages_sse(&events, &opts).unwrap_err();
    assert!(matches!(
        err,
        CodecError::ToolCallArgsBytesExceeded {
            actual: 120,
            limit: 100,
            ..
        }
    ));
}

#[test]
fn unclosed_tool_calls_never_emit_done_across_decoders() {
    let mut ids = SequentialIdGenerator::new();
    let limits = CodecLimits::default();

    let msg_stop_sse = concat!(
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_open\",\"name\":\"bash\",\"input\":{}}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"cmd\\\":\\\"ls\"}}\n\n",
        "event: message_delta\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":5}}\n\n",
        "event: message_stop\n",
        "data: {\"type\":\"message_stop\"}\n\n",
    );
    let events = decode_messages_sse(msg_stop_sse, &mut ids, limits).unwrap();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, AdapterEvent::ToolCallEnd { incomplete: true }))
    );
    assert!(matches!(events.last(), Some(AdapterEvent::Error { .. })));
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, AdapterEvent::Done { .. }))
    );

    let eof_with_stop_sse = concat!(
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_eof\",\"name\":\"bash\",\"input\":{}}}\n\n",
        "event: message_delta\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":3}}\n\n",
    );
    let eof_events = decode_messages_sse(eof_with_stop_sse, &mut ids, limits).unwrap();
    assert!(
        eof_events
            .iter()
            .any(|e| matches!(e, AdapterEvent::ToolCallEnd { incomplete: true }))
    );
    assert!(matches!(
        eof_events.last(),
        Some(AdapterEvent::Error { .. })
    ));
    assert!(
        !eof_events
            .iter()
            .any(|e| matches!(e, AdapterEvent::Done { .. }))
    );

    let resp_sse = concat!(
        "event: response.output_item.added\n",
        "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_open\",\"name\":\"bash\"}}\n\n",
        "event: response.function_call_arguments.delta\n",
        "data: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_1\",\"delta\":\"{\\\"cmd\\\":\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"output\":[]}}\n\n",
    );
    let resp_events = normalize_responses_sse(resp_sse, limits).unwrap();
    assert!(
        resp_events
            .iter()
            .any(|e| matches!(e, AdapterEvent::ToolCallEnd { incomplete: true }))
    );
    assert!(matches!(
        resp_events.last(),
        Some(AdapterEvent::Error { .. })
    ));
    assert!(
        !resp_events
            .iter()
            .any(|e| matches!(e, AdapterEvent::Done { .. }))
    );
}

#[test]
fn incomplete_tool_call_never_encodes_as_completion_or_max_tokens() {
    let broken_done = vec![
        AdapterEvent::ToolCallStart {
            id: "call_broken".to_owned(),
            name: "bash".to_owned(),
            provider_metadata: None,
        },
        AdapterEvent::ToolCallDelta {
            arguments: "{\"cmd\":".to_owned(),
        },
        AdapterEvent::ToolCallEnd { incomplete: true },
        AdapterEvent::Done {
            usage: None,
            stop_reason: None,
            end_turn: None,
            compaction_encrypted_content: None,
            provider_state: None,
        },
    ];
    let broken_incomplete = vec![
        AdapterEvent::ToolCallStart {
            id: "call_broken2".to_owned(),
            name: "bash".to_owned(),
            provider_metadata: None,
        },
        AdapterEvent::ToolCallEnd { incomplete: true },
        AdapterEvent::Incomplete {
            reason: "max_output_tokens".to_owned(),
            message: None,
            usage: None,
            end_turn: None,
            provider_state: None,
            retryable: None,
        },
    ];

    let msg_opts = MessagesStreamEncodeOptions::default();
    let chat_opts = ChatStreamEncodeOptions::default();

    for seq in [&broken_done, &broken_incomplete] {
        let msg_sse = encode_messages_sse(seq, &msg_opts).unwrap();
        assert!(msg_sse.contains("event: error"));
        assert!(!msg_sse.contains("event: message_stop"));
        assert!(!msg_sse.contains("\"stop_reason\":\"tool_use\""));
        assert!(!msg_sse.contains("\"stop_reason\":\"max_tokens\""));

        let msg_fold = fold_messages_json(seq, &msg_opts).unwrap();
        assert!(matches!(msg_fold, MessagesFoldedOutcome::Error { .. }));

        let chat_sse = encode_chat_sse(seq, &chat_opts).unwrap();
        assert!(chat_sse.contains("\"error\""));
        assert!(!chat_sse.contains("data: [DONE]"));
        assert!(!chat_sse.contains("\"finish_reason\":\"tool_calls\""));
        assert!(!chat_sse.contains("\"finish_reason\":\"length\""));

        let chat_fold = fold_chat_json(seq, &chat_opts).unwrap();
        assert!(matches!(chat_fold, ChatFoldedOutcome::Error { .. }));
    }
}

#[test]
fn max_tokens_mid_tool_call_fails_closed_for_all_spellings_and_chat_sse() {
    for reason in [
        "max_tokens",
        "length",
        "max_output_tokens",
        "model_context_window_exceeded",
    ] {
        let ev = terminal_event_for_stop_reason(reason, None, 1, true, "Test");
        assert!(
            matches!(
                ev,
                AdapterEvent::Error {
                    status: Some(502),
                    ..
                }
            ),
            "expected error for {reason}, got {ev:?}"
        );
    }

    let truncated_chat_sse = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"tool_calls\":[{\"index\":0,\"id\":\"call_trunc\",\"type\":\"function\",\"function\":{\"name\":\"write\",\"arguments\":\"{\\\"path\\\":\\\"/etc\"}}]},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
        "data: [DONE]\n\n",
    );
    let mut ids = SequentialIdGenerator::new();
    let events = decode_chat_sse(truncated_chat_sse, &mut ids, CodecLimits::default()).unwrap();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, AdapterEvent::ToolCallEnd { incomplete: true }))
    );
    assert!(matches!(
        events.last(),
        Some(AdapterEvent::Error {
            status: Some(502),
            ..
        })
    ));
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, AdapterEvent::Done { .. }))
    );
}

#[test]
fn responses_sse_tool_arg_bounds_and_cancelled_and_fold_projection_turn_bounds() {
    let mut ids = SequentialIdGenerator::new();
    let tight = CodecLimits {
        max_turn_bytes: 256,
        max_sse_event_bytes: 1024 * 1024,
        max_tool_call_args_bytes: 32,
    };

    let big_args = format!("{{\"k\":\"{}\"}}", "x".repeat(40));
    let done_sse = format!(
        "event: response.output_item.done\ndata: {{\"type\":\"response.output_item.done\",\"item\":{{\"type\":\"function_call\",\"call_id\":\"call_big\",\"name\":\"run\",\"arguments\":{}}}}}\n\n",
        ocx_wire::json_doc::JsonValue::from(big_args).to_json_string()
    );
    let err = normalize_responses_sse(&done_sse, tight).unwrap_err();
    assert!(matches!(err, CodecError::ToolCallArgsBytesExceeded { .. }));

    let cancel_sse = "event: response.cancelled\ndata: {\"type\":\"response.cancelled\",\"response\":{\"id\":\"r1\",\"status\":\"cancelled\"}}\n\n";
    let cancel_events = normalize_responses_sse(cancel_sse, CodecLimits::default()).unwrap();
    assert!(matches!(
        cancel_events.last(),
        Some(AdapterEvent::Error { .. })
    ));

    let big_text_events = vec![
        AdapterEvent::TextDelta {
            text: "z".repeat(300),
            phase: None,
            anthropic_thinking_signature: None,
        },
        AdapterEvent::Done {
            usage: None,
            stop_reason: None,
            end_turn: None,
            compaction_encrypted_content: None,
            provider_state: None,
        },
    ];
    let chat_opts = ChatStreamEncodeOptions {
        limits: tight,
        ..ChatStreamEncodeOptions::default()
    };
    let msg_opts = MessagesStreamEncodeOptions {
        limits: tight,
        ..MessagesStreamEncodeOptions::default()
    };
    assert!(matches!(
        fold_chat_json(&big_text_events, &chat_opts),
        Err(CodecError::TurnBytesExceeded { .. })
    ));
    assert!(matches!(
        fold_messages_json(&big_text_events, &msg_opts),
        Err(CodecError::TurnBytesExceeded { .. })
    ));

    let small_chat_doc = JsonDoc::parse_str(
        r#"{"model":"gpt-5","messages":[{"role":"user","content":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}"#,
    )
    .unwrap();
    let proj_err = project_chat_to_responses(
        &small_chat_doc,
        &mut ids,
        &ChatProjectionOptions {
            limits: tight,
            ..ChatProjectionOptions::default()
        },
    )
    .unwrap_err();
    assert!(matches!(proj_err, CodecError::TurnBytesExceeded { .. }));

    let small_msg_doc = JsonDoc::parse_str(
        r#"{"model":"claude-sonnet-4-5","max_tokens":16,"messages":[{"role":"user","content":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}"#,
    )
    .unwrap();
    let msg_proj_err = project_messages_to_responses(
        &small_msg_doc,
        &mut ids,
        &MessagesProjectionOptions { limits: tight },
    )
    .unwrap_err();
    assert!(matches!(msg_proj_err, CodecError::TurnBytesExceeded { .. }));
}

#[test]
fn non_streaming_empty_and_unnamed_tool_use_fail_closed_and_malformed_anthropic_error() {
    let mut ids = SequentialIdGenerator::new();
    let limits = CodecLimits::default();

    let empty = JsonDoc::parse_str("{}").unwrap();
    let gem = decode_gemini_json(&empty, &mut ids, &GeminiDecodeOptions::default()).unwrap();
    assert!(matches!(gem.last(), Some(AdapterEvent::Error { .. })));

    let msg_empty = decode_messages_json(&empty, &mut ids, limits).unwrap();
    assert!(matches!(msg_empty.last(), Some(AdapterEvent::Error { .. })));

    let unnamed = JsonDoc::parse_str(
        r#"{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"","input":{}}],"stop_reason":"tool_use"}"#,
    )
    .unwrap();
    let unnamed_ev = decode_messages_json(&unnamed, &mut ids, limits).unwrap();
    assert!(matches!(
        unnamed_ev.last(),
        Some(AdapterEvent::Error { .. })
    ));

    let malformed_err_sse = "event: error\ndata: not-valid-json\n\n";
    let err_events = decode_messages_sse(malformed_err_sse, &mut ids, limits).unwrap();
    assert!(matches!(
        err_events.last(),
        Some(AdapterEvent::Error { .. })
    ));
}

#[test]
fn chat_reasoning_signatures_and_cumulative_reasoning_details_parity() {
    let mut ids = SequentialIdGenerator::new();
    let limits = CodecLimits::default();

    let sig = "ErUBCkYIBRgCIkAK7w2Z9sQ1mN8pL4vX0yT3bH6jK2dF5gR8cW1aE4uI7oP9qS2v";
    let chat_req = JsonDoc::parse_str(&format!(
        r#"{{"model":"claude-sonnet-4-5","messages":[{{"role":"user","content":"hi"}},{{"role":"assistant","content":"ok","reasoning_details":[{{"type":"reasoning.encrypted","data":"enc_blob","format":"anthropic-claude-v1"}},{{"type":"reasoning.text","text":"deep thought","signature":"{sig}","format":"anthropic-claude-v1"}}]}},{{"role":"user","content":"next"}}]}}"#
    ))
    .unwrap();
    let signed_proj = project_chat_to_responses(
        &chat_req,
        &mut ids,
        &ChatProjectionOptions {
            accept_anthropic_reasoning_signatures: true,
            ..ChatProjectionOptions::default()
        },
    )
    .unwrap();
    let items = signed_proj
        .doc
        .root()
        .as_object()
        .unwrap()
        .get("input")
        .unwrap()
        .as_array()
        .unwrap();
    let reasoning_item = items
        .iter()
        .filter_map(|v| v.as_object())
        .find(|o| o.get("type").and_then(|t| t.as_str()) == Some("reasoning"))
        .unwrap();
    let enc = reasoning_item
        .get("encrypted_content")
        .and_then(|v| v.as_str())
        .unwrap();
    assert!(enc.starts_with("ocxr1:"));

    let unsigned_proj = project_chat_to_responses(
        &chat_req,
        &mut ids,
        &ChatProjectionOptions {
            accept_anthropic_reasoning_signatures: false,
            ..ChatProjectionOptions::default()
        },
    )
    .unwrap();
    let items_plain = unsigned_proj
        .doc
        .root()
        .as_object()
        .unwrap()
        .get("input")
        .unwrap()
        .as_array()
        .unwrap();
    let plain_item = items_plain
        .iter()
        .filter_map(|v| v.as_object())
        .find(|o| o.get("type").and_then(|t| t.as_str()) == Some("reasoning"))
        .unwrap();
    assert!(plain_item.get("encrypted_content").is_none());

    let chat_json = JsonDoc::parse_str(
        r#"{"choices":[{"index":0,"message":{"role":"assistant","content":"done","reasoning_details":[{"type":"reasoning.text","text":"thought from json"}]},"finish_reason":"stop"}]}"#,
    )
    .unwrap();
    let json_events = decode_chat_json(&chat_json, &mut ids, limits).unwrap();
    assert!(json_events.iter().any(|e| matches!(
        e,
        AdapterEvent::ReasoningRawDelta { text } if text == "thought from json"
    )));

    let cumulative_sse = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_details\":[{\"id\":\"r1\",\"text\":\"step 1\"}]},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_details\":[{\"id\":\"r1\",\"text\":\"step 1, step 2\"}]},\"finish_reason\":null}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n",
        "data: [DONE]\n\n",
    );
    let sse_events = decode_chat_sse(cumulative_sse, &mut ids, limits).unwrap();
    let reasoning_deltas: Vec<&str> = sse_events
        .iter()
        .filter_map(|e| match e {
            AdapterEvent::ReasoningRawDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(reasoning_deltas, vec!["step 1", ", step 2"]);
}
