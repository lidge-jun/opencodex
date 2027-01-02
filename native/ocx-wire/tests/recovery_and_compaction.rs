use ocx_wire::{
    AdapterEvent, COMPACT_PROMPT, COMPACT_V1_RETAINED_CHAR_BUDGET, COMPACTION_IMAGE_NOTE,
    CompactionLoopCheck, CompactionLoopGuard, CompactionOverflowShrinkDecision,
    CompactionRecoveryDecision, CompactionRecoveryEvidence, CompactionRequestKind,
    CompactionResponseStatus, CompactionSummaryPolicy, CompactionV2Output, ContentPart,
    ENCRYPTED_FUNCTION_OUTPUT_REJECTION, JsonDoc, JsonValue, Message, MessageContent, MessagePhase,
    OPAQUE_COMPACTION_NOTE, OutboundOpaqueFacts, RAPID_COMPACTION_WINDOW_MS, RecoveryClass,
    RecoveryClassificationInput, SUMMARY_PREFIX, SequentialIdGenerator, build_compact_v1_output,
    build_compaction_v2_item, classify_recovery, compaction_item_to_text,
    decide_compaction_overflow_shrink, decide_compaction_recovery, decode_compaction_summary,
    decode_retained_compaction, encode_compaction_summary, encode_retained_compaction,
    expand_retained_compaction_input, find_invalid_retained_compaction_envelope,
    frame_compaction_history, guard_compaction_summary_events,
    is_anthropic_thinking_signature_binding_rejection, is_definite_context_overflow,
    is_future_retained_compaction, is_self_identified_opaque_blob_rejection,
    is_throughput_limit_text, omit_earlier_compaction_images, outbound_opaque_facts,
    parse_compact_request, should_attempt_opaque_blob_recovery, strip_encrypted_parts_for_recovery,
    strip_single_trailing_relay_tag, validate_compaction_v2_output,
};

fn doc(raw: &str) -> JsonDoc {
    JsonDoc::parse_str(raw).expect("valid test json")
}

#[test]
fn opaque_blob_recovery_openai_azure_litellm_relay_and_negatives() {
    let outbound_reasoning = outbound_opaque_facts(&doc(
        r#"{"input":[{"type":"reasoning","encrypted_content":"enc_abc"}]}"#,
    ));
    assert!(outbound_reasoning.carries_opaque_blob);
    assert!(!outbound_reasoning.carries_encrypted_function_output);

    let outbound_fn = outbound_opaque_facts(&doc(
        r#"{"input":[{"type":"function_call_output","call_id":"c1","output":[{"type":"encrypted_content","encrypted_content":"enc_fn"}]}]}"#,
    ));
    assert!(outbound_fn.carries_opaque_blob);
    assert!(outbound_fn.carries_encrypted_function_output);

    // Azure/OpenAI standard invalid_encrypted_content
    let azure_err = r#"{"error":{"type":"invalid_request_error","code":"invalid_encrypted_content","message":"The encrypted content gAAA could not be verified."}}"#;
    assert!(should_attempt_opaque_blob_recovery(
        400,
        "azure-openai",
        outbound_reasoning,
        azure_err,
        false
    ));
    assert!(!should_attempt_opaque_blob_recovery(
        400,
        "openai-chat",
        outbound_reasoning,
        azure_err,
        false
    ));
    assert!(!should_attempt_opaque_blob_recovery(
        500,
        "azure",
        outbound_reasoning,
        azure_err,
        false
    ));

    // Code-less verification with valid single relay tag vs rejected multi-tag / non-ASCII
    let relay_ok = r#"{"error":{"type":"invalid_request_error","code":null,"message":"The encrypted content gAAA could not be verified. Reason: Encrypted content could not be decrypted or parsed. [hub-]"}}"#;
    assert!(is_self_identified_opaque_blob_rejection(relay_ok));
    assert_eq!(strip_single_trailing_relay_tag("abc [hub-]"), "abc");
    assert_eq!(strip_single_trailing_relay_tag("abc [a] [b]"), "abc [a]");
    let multi_tag = r#"{"error":{"type":"invalid_request_error","code":null,"message":"The encrypted content gAAA could not be verified. Reason: Encrypted content could not be decrypted or parsed. [a] [b]"}}"#;
    assert!(!is_self_identified_opaque_blob_rejection(multi_tag));
    let non_ascii_tag = "{\"error\":{\"type\":\"invalid_request_error\",\"code\":null,\"message\":\"The encrypted content gAAA could not be verified. Reason: Encrypted content could not be decrypted or parsed. [\u{00e9}]\"}}";
    assert!(!is_self_identified_opaque_blob_rejection(non_ascii_tag));

    // Caller mismatch requires subject
    let caller_ok = r#"{"error":{"type":"invalid_request_error","message":"The reasoning encrypted_content was not issued to this caller."}}"#;
    assert!(is_self_identified_opaque_blob_rejection(caller_ok));
    let caller_no_subj = r#"{"error":{"type":"invalid_request_error","message":"The credential was not issued to this caller."}}"#;
    assert!(!is_self_identified_opaque_blob_rejection(caller_no_subj));

    // LiteLLM wrapped ciphertext admitted ONLY for inner invalid_encrypted_content; short-circuits wording
    let litellm_ok = r#"{"error":{"message":"litellm.BadRequestError: OpenAIException - {\"error\":{\"type\":\"invalid_request_error\",\"code\":\"invalid_encrypted_content\",\"message\":\"bad {brace}\"}} trailing"}}"#;
    assert!(is_self_identified_opaque_blob_rejection(litellm_ok));
    let litellm_caller_mismatch = r#"{"error":{"message":"litellm.BadRequestError: OpenAIException - {\"error\":{\"type\":\"invalid_request_error\",\"message\":\"reasoning was not issued to this caller\"}}"}}"#;
    assert!(!is_self_identified_opaque_blob_rejection(
        litellm_caller_mismatch
    ));

    // ChatGPT 502 encrypted function output requires carries_encrypted_function_output
    let fn_502 = format!(r#"{{"detail":"{ENCRYPTED_FUNCTION_OUTPUT_REJECTION}"}}"#);
    assert!(!should_attempt_opaque_blob_recovery(
        502,
        "openai-responses",
        outbound_reasoning,
        &fn_502,
        false
    ));
    assert!(should_attempt_opaque_blob_recovery(
        502,
        "openai-responses",
        outbound_fn,
        &fn_502,
        false
    ));

    // xAI flat decrypt rejection
    let xai = r#"{"code":"invalid-argument","error":"Could not decrypt the provided encrypted_content blob"}"#;
    assert!(is_self_identified_opaque_blob_rejection(xai));

    // Strip encrypted parts in function_call_output and agent_message
    let stripped = strip_encrypted_parts_for_recovery(&doc(
        r#"{"input":[{"type":"agent_message","content":[{"type":"encrypted_content","encrypted_content":"secret"}]}]}"#,
    ));
    assert!(
        stripped
            .to_json_string()
            .contains("[encrypted content omitted]")
    );
}

#[test]
fn recovery_classifier_enforces_thinking_overflow_at_most_once_and_zero_post_output() {
    let thinking_msg = r#"{"type":"error","error":{"type":"invalid_request_error","message":"Invalid `signature` in `thinking` block: The block is bound to a different conversation"}}"#;
    assert!(is_anthropic_thinking_signature_binding_rejection(
        thinking_msg
    ));
    assert!(!is_anthropic_thinking_signature_binding_rejection(
        "Invalid signature in thinking block: The block is bound to a different conversation"
    ));

    let base = RecoveryClassificationInput {
        status: 400,
        adapter_name: "anthropic",
        error_body: thinking_msg,
        error_code: None,
        outbound_facts: OutboundOpaqueFacts::default(),
        carries_thinking_replay: true,
        strip_reasoning_encrypted_content: false,
        already_attempted: false,
        output_emitted: false,
        non_replayable: false,
        explicit_veto: false,
    };
    assert_eq!(
        classify_recovery(&base),
        Some(RecoveryClass::AnthropicThinkingSignature)
    );

    // At-most-once & zero recovery after first output emitted
    let mut attempted = base.clone();
    attempted.already_attempted = true;
    assert_eq!(classify_recovery(&attempted), None);

    let mut post_output = base.clone();
    post_output.output_emitted = true;
    assert_eq!(classify_recovery(&post_output), None);

    // Unrelated 400 invalid request -> None
    let unrelated = RecoveryClassificationInput {
        status: 400,
        adapter_name: "openai-responses",
        error_body: r#"{"error":{"type":"invalid_request_error","code":"unknown_parameter","message":"Unknown parameter: foo"}}"#,
        error_code: Some("unknown_parameter"),
        outbound_facts: OutboundOpaqueFacts {
            carries_encrypted_function_output: false,
            carries_opaque_blob: true,
        },
        carries_thinking_replay: false,
        strip_reasoning_encrypted_content: false,
        already_attempted: false,
        output_emitted: false,
        non_replayable: false,
        explicit_veto: false,
    };
    assert_eq!(classify_recovery(&unrelated), None);

    // Context overflow vs negation / throughput / capacity framing / 429
    assert!(is_definite_context_overflow(
        400,
        r#"{"error":{"message":"Your input exceeds the context window of this model."}}"#
    ));
    assert!(!is_definite_context_overflow(
        400,
        "The prompt does not exceed the context window."
    ));
    assert!(is_definite_context_overflow(
        400,
        "Could not respond, maximum context length exceeded."
    ));
    assert!(!is_definite_context_overflow(
        400,
        "The input does not approach, let alone exceed the context window."
    ));
    assert!(!is_definite_context_overflow(
        400,
        "Server busy: the context window is full, retry later."
    ));
    assert!(!is_definite_context_overflow(
        503,
        "The model's context window is full."
    ));
    assert!(!is_definite_context_overflow(
        429,
        "maximum context length exceeded"
    ));
    assert!(is_throughput_limit_text("Too many tokens per minute"));

    let tpm = RecoveryClassificationInput {
        status: 400,
        adapter_name: "openai-responses",
        error_body: r#"{"error":{"message":"Too many tokens per minute"}}"#,
        error_code: None,
        outbound_facts: OutboundOpaqueFacts::default(),
        carries_thinking_replay: false,
        strip_reasoning_encrypted_content: false,
        already_attempted: false,
        output_emitted: false,
        non_replayable: false,
        explicit_veto: false,
    };
    assert_eq!(classify_recovery(&tpm), None);
}

#[test]
fn compaction_v2_envelopes_single_item_invariant_v1_budget_and_protection() {
    // ocx1 round-trip + opaque note
    let enc1 = encode_compaction_summary("summary text");
    assert_eq!(
        decode_compaction_summary(&enc1).as_deref(),
        Some("summary text")
    );
    assert_eq!(
        compaction_item_to_text(Some("opaque_native_blob")),
        OPAQUE_COMPACTION_NOTE
    );

    // ocx2 round-trip, future version opaque, malformed fails closed
    let enc2 = encode_retained_compaction("kept summary", &["prior reasoning".to_owned()]);
    let dec2 = decode_retained_compaction(&enc2).unwrap();
    assert_eq!(dec2.version, 2);
    assert_eq!(dec2.summary, "kept summary");
    assert_eq!(dec2.reasoning, vec!["prior reasoning"]);

    // Future ocx2 (version 3) stays opaque, does not error
    let future_enc = "ocx2:eyJ2ZXJzaW9uIjozLCJzdW1tYXJ5IjoiZnV0dXJlIn0=";
    assert!(is_future_retained_compaction(future_enc));
    let future_input = doc(&format!(
        r#"[{{"type":"compaction","encrypted_content":"{future_enc}"}}]"#
    ));
    assert!(
        find_invalid_retained_compaction_envelope(future_input.root().as_array().unwrap()).is_ok()
    );

    let bad_ocx2 = doc(r#"[{"type":"compaction","encrypted_content":"ocx2:not-valid-base64!!!"}]"#);
    assert!(
        find_invalid_retained_compaction_envelope(bad_ocx2.root().as_array().unwrap()).is_err()
    );

    // Expand ocx2 into ocx1 + user reasoning messages
    let exp_in = doc(&format!(
        r#"[{{"type":"compaction","encrypted_content":"{enc2}"}}]"#
    ));
    let expanded = expand_retained_compaction_input(exp_in.root().as_array().unwrap()).unwrap();
    assert_eq!(expanded.len(), 2);
    assert_eq!(
        expanded[0]
            .as_object()
            .and_then(|o| o.get("encrypted_content")?.as_str()),
        Some(encode_compaction_summary("kept summary").as_str())
    );

    // Exactly 1 compaction item invariant (0 and 2 both fail)
    let mut ids = SequentialIdGenerator::new();
    let item1 = build_compaction_v2_item(&enc1, &mut ids);
    let ok_v2 = doc(&format!(
        r#"{{"status":"completed","output":[{}]}}"#,
        JsonValue::Object(item1.clone()).to_json_string()
    ));
    assert!(matches!(
        validate_compaction_v2_output(&ok_v2).unwrap(),
        CompactionV2Output::RoutedSummary { .. }
    ));

    let zero_v2 = doc(r#"{"status":"completed","output":[]}"#);
    assert!(validate_compaction_v2_output(&zero_v2).is_err());
    let two_v2 = doc(&format!(
        r#"{{"status":"completed","output":[{0},{0}]}}"#,
        JsonValue::Object(item1).to_json_string()
    ));
    assert!(validate_compaction_v2_output(&two_v2).is_err());

    // Parse compact request detects compaction_trigger and rejects malformed ocx2
    let req = doc(r#"{"model":"gpt-5","input":[{"type":"compaction_trigger"}]}"#);
    let parsed = parse_compact_request(&req).unwrap();
    assert!(parsed.has_compaction_trigger);

    // v1 output respects 80,000 UTF-16 budget and never splits a surrogate pair
    let emoji = "😀"; // 2 UTF-16 code units, 4 UTF-8 bytes
    let big_msg = emoji.repeat(COMPACT_V1_RETAINED_CHAR_BUDGET / 2 + 5);
    let v1_out = build_compact_v1_output(&[big_msg], "final sum");
    assert_eq!(v1_out.len(), 2);
    let retained_text = v1_out[0]
        .as_object()
        .and_then(|o| {
            o.get("content")?.as_array()?[0]
                .as_object()?
                .get("text")?
                .as_str()
        })
        .unwrap();
    assert!(retained_text.starts_with('😀'));
    assert!(
        v1_out[1]
            .as_object()
            .and_then(|o| o.get("content")?.as_array()?[0]
                .as_object()?
                .get("text")?
                .as_str())
            .unwrap()
            .starts_with(SUMMARY_PREFIX)
    );

    // Framing skips local compaction checkpoint and frames ordinary history
    let local_cp = doc(&format!(
        r#"{{"input":[{{"role":"user","content":"task"}},{{"role":"user","content":{}}}]}}"#,
        JsonValue::from(COMPACT_PROMPT).to_json_string()
    ));
    assert_eq!(frame_compaction_history(&local_cp), local_cp);

    // Summary guard rejects tool call on TextOnly policy
    let guarded = guard_compaction_summary_events(
        &[
            AdapterEvent::ToolCallStart {
                id: "c1".to_owned(),
                name: "sh".to_owned(),
                provider_metadata: None,
            },
            AdapterEvent::Done {
                usage: None,
                compaction_encrypted_content: None,
                stop_reason: Some("end_turn".to_owned()),
                end_turn: None,
                provider_state: None,
            },
        ],
        CompactionSummaryPolicy::TextOnly,
    );
    assert!(matches!(
        guarded.last(),
        Some(AdapterEvent::Error {
            code: Some(c),
            ..
        }) if c == "compaction_invalid_summary"
    ));

    // Omit earlier compaction images before final_answer
    let msgs = vec![
        Message::User {
            content: MessageContent::Parts(vec![ContentPart::Image {
                image_url: "data:image/png;base64,abc".to_owned(),
                detail: None,
            }]),
            timestamp: 1,
        },
        Message::Assistant {
            content: vec![ocx_wire::AssistantPart::Text {
                text: "done".to_owned(),
            }],
            phase: Some(MessagePhase::FinalAnswer),
            model: None,
            timestamp: 2,
            kiro_redacted_reasoning: None,
        },
    ];
    let omitted = omit_earlier_compaction_images(&msgs);
    match &omitted[0] {
        Message::User {
            content: MessageContent::Parts(parts),
            ..
        } => assert_eq!(
            parts[0],
            ContentPart::Text {
                text: COMPACTION_IMAGE_NOTE.to_owned()
            }
        ),
        _ => panic!("expected replaced image note"),
    }

    // Compaction loop guard blocks on limit and resets after window
    let mut guard = CompactionLoopGuard::new();
    for step in 0..2 {
        let d = guard.check(CompactionLoopCheck {
            lane: "lane1",
            task: "task1",
            turn: None,
            compact: true,
            manual: false,
            limit: 2,
            now_ms: 1_000 + step * 1_000,
        });
        assert!(!d.blocked);
    }
    let blocked = guard.check(CompactionLoopCheck {
        lane: "lane1",
        task: "task1",
        turn: None,
        compact: true,
        manual: false,
        limit: 2,
        now_ms: 5_000,
    });
    assert!(blocked.blocked);
    let after_window = guard.check(CompactionLoopCheck {
        lane: "lane1",
        task: "task1",
        turn: None,
        compact: true,
        manual: false,
        limit: 2,
        now_ms: 5_000 + RAPID_COMPACTION_WINDOW_MS + 1,
    });
    assert!(!after_window.blocked);

    // Compaction recovery policy & overflow shrink
    let cfg = doc(r#"{"enabled":true,"model":"fallback/model"}"#);
    let ev = CompactionRecoveryEvidence {
        request_kind: CompactionRequestKind::CompactionV2,
        recovery_attempts: 0,
        cancelled: false,
        non_replayable: false,
        partial_output: false,
        tool_effects: false,
        remaining_sends: 2,
        original_model: "orig/model".to_owned(),
        fallback_model: "fallback/model".to_owned(),
        provider: "openai".to_owned(),
        http_status: Some(400),
        response_status: CompactionResponseStatus::Failed,
        error_code: Some("context_length_exceeded".to_owned()),
        error_type: None,
        authentication_denied: false,
        policy_denied: false,
        budget_denied: false,
        refusal: false,
        upstream_failure: true,
    };
    assert_eq!(
        decide_compaction_recovery(cfg.root().as_object(), &ev),
        CompactionRecoveryDecision::Recover {
            model: "fallback/model".to_owned(),
            reason: "context-overflow"
        }
    );
    assert_eq!(
        decide_compaction_overflow_shrink(true, &ev),
        CompactionOverflowShrinkDecision::Shrink {
            reason: "context-overflow"
        }
    );
}

#[test]
fn cgate_r1_regressions_for_recovery_and_compaction() {
    // P1 #7: fold_asides must not stop at non-word-boundary hit ("ever" inside "however")
    assert!(!is_definite_context_overflow(
        400,
        "The prompt does not however, ever, exceed the context window."
    ));
    // P1 #8: capacity framing recognizes "queuing"
    assert!(!is_definite_context_overflow(
        400,
        "The context window is full while queuing requests."
    ));
    // P2 #4: unclosed param quote still treated as parameter validation
    assert!(!is_definite_context_overflow(
        400,
        "bad 'param': 'input maximum context length exceeded"
    ));
    // P2 #3: 413 and context_length_exceeded code classify as ContextOverflow unconditionally
    let code_413 = RecoveryClassificationInput {
        status: 413,
        adapter_name: "openai-responses",
        error_body: "request too large per minute",
        error_code: None,
        outbound_facts: OutboundOpaqueFacts::default(),
        carries_thinking_replay: false,
        strip_reasoning_encrypted_content: false,
        already_attempted: false,
        output_emitted: false,
        non_replayable: false,
        explicit_veto: false,
    };
    assert_eq!(
        classify_recovery(&code_413),
        Some(RecoveryClass::ContextOverflow)
    );

    // P1 #9: guard_compaction_summary_events preserves Done on malformed_function_call (truncated)
    let guarded = guard_compaction_summary_events(
        &[
            AdapterEvent::TextDelta {
                text: "partial".to_owned(),
                phase: None,
                anthropic_thinking_signature: None,
            },
            AdapterEvent::Done {
                usage: None,
                compaction_encrypted_content: None,
                stop_reason: Some("malformed_function_call".to_owned()),
                end_turn: None,
                provider_state: None,
            },
        ],
        CompactionSummaryPolicy::TextOnly,
    );
    assert!(matches!(guarded.last(), Some(AdapterEvent::Done { .. })));

    // P1 #10: frame_compaction_history frames external task function_call_output + appends note
    let task_doc = doc(&format!(
        r#"{{"input":[{{"type":"function_call_output","id":"fco_1","name":"task","namespace":"ns","output":"Build X"}},{{"role":"user","content":"{SUMMARY_PREFIX}\n\nDone"}}]}}"#
    ));
    let framed = frame_compaction_history(&task_doc);
    let framed_str = framed.to_json_string();
    assert!(framed_str.contains(ocx_wire::HISTORICAL_REQUEST_START));
    assert!(framed_str.contains(ocx_wire::CHECKPOINT_CONTINUATION_NOTE));

    // P2 #5: validate_compaction_v2_output treats future ocx2 (version > 2) as NativeOpaque
    let future_v2 = doc(
        r#"{"status":"completed","output":[{"type":"compaction","encrypted_content":"ocx2:eyJ2ZXJzaW9uIjozLCJzdW1tYXJ5IjoiZnV0dXJlIn0="}]}"#,
    );
    assert!(matches!(
        validate_compaction_v2_output(&future_v2).unwrap(),
        CompactionV2Output::NativeOpaque { .. }
    ));

    // P2 #7: build_routed_compaction_v2_request rejects non-array input
    assert!(
        ocx_wire::build_routed_compaction_v2_request(&doc(r#"{"model":"m","input":"bad"}"#), false)
            .is_err()
    );

    // P2 #6: affine CompactionAcceptToken is consumed by value
    let mut guard = CompactionLoopGuard::new();
    let dec = guard.check(CompactionLoopCheck {
        lane: "l1",
        task: "t1",
        turn: None,
        compact: false,
        manual: false,
        limit: 2,
        now_ms: 1_000,
    });
    assert!(guard.record_accepted(dec.accept_token.expect("token")));
}
