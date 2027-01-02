//! Unit and contract tests for Layer-1 canonical envelopes (`ocxr1:`, `ocx1:`, `ocx2:`)
//! and the ordered Responses passthrough transform pipeline (Groups A–F).
#![forbid(unsafe_code)]

use std::collections::HashSet;

use ocx_wire::{
    CHECKPOINT_CONTINUATION_NOTE, EffortAction, EnvelopeError, JsString, JsonDoc, JsonValue,
    NativeReasoning, OCX_COMPACTION_PREFIX, OCX_REASONING_PREFIX, OPAQUE_COMPACTION_NOTE,
    PipelineConfig, PipelineError, PipelineOutcome, RETAINED_COMPACTION_PREFIX, ReasoningEnvelope,
    RetainedCompaction, STAGES, SUMMARY_PREFIX, StageGroup, TierDecision,
    append_checkpoint_continuation_note, base64_decode_bun_tolerant, base64_encode,
    compaction_item_to_text, decode_compaction_summary, decode_reasoning_envelope,
    decode_retained_compaction, encode_compaction_summary, encode_reasoning_envelope,
    encode_retained_compaction, expand_retained_compaction_input, is_future_reasoning_envelope,
    is_future_retained_compaction, is_reasoning_display_copy, run_passthrough_pipeline,
};

#[test]
fn bun_base64_tolerant_decode_covers_edge_cases() {
    assert_eq!(base64_decode_bun_tolerant("SGVsbG8="), b"Hello");
    assert_eq!(base64_decode_bun_tolerant("SGVsbG8"), b"Hello");
    assert_eq!(base64_decode_bun_tolerant("SGVsbA=="), b"Hell");
    assert_eq!(base64_decode_bun_tolerant("SGVsbA"), b"Hell");
    // Mixed URL-safe and standard alphabet
    assert_eq!(base64_decode_bun_tolerant("+-/_"), &[0xfb, 0xef, 0xff]);
    // Whitespace and invalid characters silently skipped
    assert_eq!(base64_decode_bun_tolerant("SG Vs\nbG\t8!@="), b"Hello");
    // Mid-string '=' stops immediately
    assert_eq!(base64_decode_bun_tolerant("SGVs=bG8="), b"Hel");
    assert_eq!(base64_decode_bun_tolerant("=SGVs"), b"");
    // 1-char remainder silently dropped
    assert_eq!(base64_decode_bun_tolerant("A"), b"");
    assert_eq!(base64_decode_bun_tolerant("AAAAA"), &[0, 0, 0]);
    // Non-canonical trailing bits masked
    assert_eq!(base64_decode_bun_tolerant("AB=="), &[0]);
    assert_eq!(base64_decode_bun_tolerant("AAB="), &[0, 0]);
    // UTF-16 low-byte truncation matches Bun Buffer.from(..., "base64")
    assert_eq!(
        base64_decode_bun_tolerant("\u{0141}\u{0141}\u{0141}\u{0141}"),
        &[0, 0, 0]
    );
    assert_eq!(base64_decode_bun_tolerant("SGVs\u{013d}bG8="), b"Hel");
}

#[test]
fn ocxr1_envelope_roundtrip_and_field_validation() {
    let full = ReasoningEnvelope {
        sig: Some(JsString::from("sig-abc")),
        aft: Some(JsString::from("item_1")),
        upd: Some(JsString::from("msg_0123456789abcdef0123456789abcdef")),
        red: Some(vec![JsString::from("r1"), JsString::from("")]),
        txt: Some(JsString::from("hidden thought")),
        raw_summary: true,
        krc: Some(JsString::from("kms-blob")),
        nat: Some(NativeReasoning {
            enc: JsString::from("gAAAA_native"),
            model: JsString::from("gpt-6.2-sol"),
            tag: JsString::from("deadbeef"),
            id: Some(JsString::from("rs_123")),
        }),
    };
    let encoded = encode_reasoning_envelope(&full);
    assert!(encoded.starts_with(OCX_REASONING_PREFIX));
    let decoded = decode_reasoning_envelope(&encoded).expect("full ocxr1 decodes");
    assert_eq!(decoded, full);

    // Unpadded URL-safe ocxr1 still decodes tolerantly
    let unpadded = encoded
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_");
    assert_eq!(decode_reasoning_envelope(&unpadded), Some(full));

    // Empty sig alone is falsy -> None, while empty txt is preserved
    let empty_sig = encode_reasoning_envelope(&ReasoningEnvelope {
        sig: Some(JsString::from("")),
        ..Default::default()
    });
    assert_eq!(decode_reasoning_envelope(&empty_sig), None);

    let empty_txt = encode_reasoning_envelope(&ReasoningEnvelope {
        txt: Some(JsString::from("")),
        ..Default::default()
    });
    assert_eq!(
        decode_reasoning_envelope(&empty_txt),
        Some(ReasoningEnvelope {
            txt: Some(JsString::from("")),
            ..Default::default()
        })
    );

    // Invalid upd (uppercase hex or wrong length) is dropped; rawSummary requires txt
    let raw_json = r#"{"sig":"ok","upd":"msg_ABCDEF0123456789abcdef0123456789","rawSummary":true,"extra":"ignored"}"#;
    let wire = format!(
        "{OCX_REASONING_PREFIX}{}",
        base64_encode(raw_json.as_bytes())
    );
    let dec = decode_reasoning_envelope(&wire).expect("valid sig");
    assert_eq!(dec.sig, Some(JsString::from("ok")));
    assert_eq!(dec.upd, None);
    assert!(!dec.raw_summary);

    // Future version detection
    assert!(is_future_reasoning_envelope("ocxr2:abc"));
    assert!(is_future_reasoning_envelope("ocxr10:"));
    assert!(!is_future_reasoning_envelope("ocxr1:abc"));
    assert!(!is_future_reasoning_envelope("ocxr0:abc"));
    assert!(!is_future_reasoning_envelope("ocxr02:abc"));
    assert!(!is_future_reasoning_envelope("OCXR2:abc"));
    assert_eq!(decode_reasoning_envelope("ocxr2:e30="), None);
}

#[test]
fn ocx1_and_ocx2_envelopes_roundtrip_and_fail_closed() {
    let enc1 = encode_compaction_summary("hello 한글");
    assert!(enc1.starts_with(OCX_COMPACTION_PREFIX));
    assert_eq!(
        decode_compaction_summary(&enc1),
        Some("hello 한글".to_owned())
    );
    assert_eq!(
        compaction_item_to_text(Some(&enc1)),
        format!("{SUMMARY_PREFIX}\n\nhello 한글")
    );
    // Empty ocx1 summary renders as opaque note (JS truthiness)
    assert_eq!(decode_compaction_summary("ocx1:"), Some(String::new()));
    assert_eq!(
        compaction_item_to_text(Some("ocx1:")),
        OPAQUE_COMPACTION_NOTE
    );
    assert_eq!(
        append_checkpoint_continuation_note(Some("Be helpful.")),
        format!("Be helpful.\n\n{CHECKPOINT_CONTINUATION_NOTE}")
    );
    assert_eq!(
        append_checkpoint_continuation_note(Some(CHECKPOINT_CONTINUATION_NOTE)),
        CHECKPOINT_CONTINUATION_NOTE
    );

    let enc2 = encode_retained_compaction("summary body", &["reason A", "reason B"]);
    assert!(enc2.starts_with(RETAINED_COMPACTION_PREFIX));
    assert_eq!(
        decode_retained_compaction(&enc2),
        Some(RetainedCompaction {
            version: 2,
            summary: JsString::from("summary body"),
            reasoning: vec![JsString::from("reason A"), JsString::from("reason B")],
        })
    );
    assert_eq!(
        decode_compaction_summary(&enc2),
        Some("summary body\n\nreason A\n\nreason B".to_owned())
    );

    // Fail-closed: unknown key, non-canonical base64, invalid UTF-8, blank summary
    let unknown_key = format!(
        "{RETAINED_COMPACTION_PREFIX}{}",
        base64_encode(br#"{"version":2,"summary":"ok","reasoning":[],"extra":1}"#)
    );
    assert_eq!(decode_retained_compaction(&unknown_key), None);
    assert!(!is_future_retained_compaction(&unknown_key));

    let unpadded = enc2.trim_end_matches('=');
    assert_eq!(decode_retained_compaction(unpadded), None);

    let invalid_utf8 = format!(
        "{RETAINED_COMPACTION_PREFIX}{}",
        base64_encode(&[0xff, 0xfe])
    );
    assert_eq!(decode_retained_compaction(&invalid_utf8), None);

    // BOM + valid JSON accepted (matches TextDecoder("utf-8", { fatal: true }))
    let mut with_bom = vec![0xEF, 0xBB, 0xBF];
    with_bom.extend_from_slice(br#"{"version":2,"summary":"bom ok","reasoning":[]}"#);
    let bom_env = format!("{RETAINED_COMPACTION_PREFIX}{}", base64_encode(&with_bom));
    assert_eq!(
        decode_retained_compaction(&bom_env).map(|r| r.summary),
        Some(JsString::from("bom ok"))
    );

    // Future version (v3 with unknown key) is recognized as future and left opaque on expand
    let future_v3 = format!(
        "{RETAINED_COMPACTION_PREFIX}{}",
        base64_encode(br#"{"version":3,"summary":"future","reasoning":[],"added":1}"#)
    );
    assert!(is_future_retained_compaction(&future_v3));
    assert_eq!(decode_retained_compaction(&future_v3), None);

    let input_doc = JsonDoc::parse_str(&format!(
        r#"[{{"type":"compaction","id":"cmp_1","encrypted_content":"{enc2}"}},{{"type":"compaction","id":"cmp_2","encrypted_content":"{future_v3}"}}]"#
    ))
    .unwrap();
    let expanded = expand_retained_compaction_input(input_doc.root().as_array().unwrap())
        .unwrap()
        .expect("expanded");
    assert_eq!(expanded.len(), 4);
    assert_eq!(
        expanded[0]
            .as_object()
            .unwrap()
            .get("encrypted_content")
            .and_then(JsonValue::as_str),
        Some(encode_compaction_summary("summary body").as_str())
    );
    assert_eq!(
        expanded[3]
            .as_object()
            .unwrap()
            .get("encrypted_content")
            .and_then(JsonValue::as_str),
        Some(future_v3.as_str())
    );

    let bad_doc = JsonDoc::parse_str(&format!(
        r#"[{{"type":"compaction","encrypted_content":"{unknown_key}"}}]"#
    ))
    .unwrap();
    assert_eq!(
        expand_retained_compaction_input(bad_doc.root().as_array().unwrap()),
        Err(EnvelopeError::InvalidRetainedCompaction)
    );
}

#[test]
fn stages_constant_is_ordered_and_covers_all_six_groups() {
    let mut ids = HashSet::new();
    let mut seen_groups = Vec::new();
    let group_rank = |g: StageGroup| match g {
        StageGroup::A => 0,
        StageGroup::B => 1,
        StageGroup::C => 2,
        StageGroup::D => 3,
        StageGroup::E => 4,
        StageGroup::F => 5,
    };
    let mut prev_rank = 0;
    for spec in STAGES {
        assert!(ids.insert(spec.id), "duplicate stage id {}", spec.id);
        let rank = group_rank(spec.group);
        assert!(rank >= prev_rank, "stage {} out of group order", spec.id);
        assert_eq!(spec.checkpoint, spec.group.checkpoint());
        if seen_groups.last() != Some(&spec.group) {
            seen_groups.push(spec.group);
        }
        prev_rank = rank;
    }
    assert_eq!(
        seen_groups,
        vec![
            StageGroup::A,
            StageGroup::B,
            StageGroup::C,
            StageGroup::D,
            StageGroup::E,
            StageGroup::F,
        ]
    );
}

#[test]
fn instructions_to_developer_spread_preserves_exact_js_key_order() {
    let raw = r#"{"2":"idx2","instructions":"sys prompt","input":[{"type":"message","role":"user","content":"hi"}],"model":"gpt-6.2-sol","0":"idx0","unknown_tail":true}"#;
    let mut doc = JsonDoc::parse_str(raw).unwrap();
    let cfg = PipelineConfig {
        url: "https://chatgpt.com/backend-api/codex/responses".to_owned(),
        model_id: "gpt-6.2-sol".to_owned(),
        forward: true,
        is_canonical_forward: true,
        is_openai_operated: true,
        anthropic_inbound: true,
        ..Default::default()
    };
    let outcome = run_passthrough_pipeline(&mut doc, &cfg);
    assert!(matches!(outcome, PipelineOutcome::Applied(_)));
    // Exact JS order: array indices ("0","2") first, then remaining keys ("model","unknown_tail","stream"), then re-inserted "input" at end!
    assert_eq!(
        doc.to_json_string(),
        r#"{"0":"idx0","2":"idx2","model":"gpt-6.2-sol","unknown_tail":true,"stream":true,"input":[{"type":"message","role":"developer","content":[{"type":"input_text","text":"sys prompt"}]},{"type":"message","role":"user","content":"hi"}]}"#
    );
}

#[test]
fn orphan_repair_tool_schema_and_reasoning_scrubbing_end_to_end() {
    let ocxr = encode_reasoning_envelope(&ReasoningEnvelope {
        txt: Some(JsString::from("internal thought")),
        raw_summary: true,
        ..Default::default()
    });
    let raw = format!(
        r#"{{"model":"deepseek-r1","store":false,"previous_response_id":"resp_old","tools":[{{"type":"function","name":"search","parameters":{{"properties":{{"q":{{"type":"string","pattern":"\\p{{L}}+"}},"n":{{"type":"string","pattern":"a\\0b"}}}}}}}}],"input":[{{"type":"reasoning","id":"rs_1","status":"completed","summary":[{{"type":"summary_text","text":"internal thought"}}],"encrypted_content":"{ocxr}"}},{{"type":"function_call","id":"bad_id","call_id":"c1","name":"search","arguments":"{{}}"}},{{"type":"function_call_output","call_id":"orphan_1","output":"lone output"}}]}}"#
    );
    let mut doc = JsonDoc::parse_str(&raw).unwrap();
    let cfg = PipelineConfig {
        url: "https://api.example.com/v1/responses".to_owned(),
        model_id: "deepseek-r1".to_owned(),
        stateless: true,
        preserve_responses_reasoning_content: true,
        requires_adjacent_tool_results: true,
        requires_paired_tool_results: true,
        reasoning_effort_action: Some(EffortAction::Keep),
        tier_decision: Some(TierDecision::Set("priority".to_owned())),
        ..Default::default()
    };
    let outcome = run_passthrough_pipeline(&mut doc, &cfg);
    assert!(matches!(outcome, PipelineOutcome::Applied(_)));
    assert!(doc.get("previous_response_id").is_none());
    assert_eq!(
        doc.get("service_tier").and_then(JsonValue::as_str),
        Some("priority")
    );
    let input = doc.get("input").and_then(JsonValue::as_array).unwrap();
    // Reasoning item restored raw content, stripped ocxr1 & status & id (store: false)
    let r = input[0].as_object().unwrap();
    assert_eq!(r.get("type").and_then(JsonValue::as_str), Some("reasoning"));
    assert!(r.get("encrypted_content").is_none());
    assert!(r.get("status").is_none());
    assert!(r.get("id").is_none());
    assert_eq!(
        r.get("content").unwrap().as_array().unwrap()[0]
            .as_object()
            .unwrap()
            .get("text")
            .and_then(JsonValue::as_str),
        Some("internal thought")
    );
    // Synthesized missing call output for c1 and repaired orphan_1 to user message
    assert_eq!(
        input[1]
            .as_object()
            .unwrap()
            .get("type")
            .and_then(JsonValue::as_str),
        Some("function_call")
    );
    assert!(input[1].as_object().unwrap().get("id").is_none());
    assert_eq!(
        input[2]
            .as_object()
            .unwrap()
            .get("type")
            .and_then(JsonValue::as_str),
        Some("function_call_output")
    );
    assert_eq!(
        input[2]
            .as_object()
            .unwrap()
            .get("call_id")
            .and_then(JsonValue::as_str),
        Some("c1")
    );
    assert_eq!(
        input[3]
            .as_object()
            .unwrap()
            .get("type")
            .and_then(JsonValue::as_str),
        Some("message")
    );
    // Tool schema: Unicode \p{L} pattern stripped, \0 rewritten to \x00, parameters.type="object" added
    let params = doc.get("tools").unwrap().as_array().unwrap()[0]
        .as_object()
        .unwrap()
        .get("parameters")
        .unwrap()
        .as_object()
        .unwrap();
    assert_eq!(
        params.get("type").and_then(JsonValue::as_str),
        Some("object")
    );
    let props = params.get("properties").unwrap().as_object().unwrap();
    assert!(
        props
            .get("q")
            .unwrap()
            .as_object()
            .unwrap()
            .get("pattern")
            .is_none()
    );
    assert_eq!(
        props
            .get("n")
            .unwrap()
            .as_object()
            .unwrap()
            .get("pattern")
            .and_then(JsonValue::as_str),
        Some("a\\x00b")
    );

    // Display copy helper check
    let display_rec = JsonDoc::parse_str(&format!(
        r#"{{"summary":[{{"type":"summary_text","text":"internal thought"}}],"encrypted_content":"{ocxr}"}}"#
    ))
    .unwrap();
    assert!(is_reasoning_display_copy(
        display_rec.root().as_object().unwrap(),
        None
    ));
}

#[test]
fn unsupported_stages_explicitly_block_and_never_silently_skip() {
    let mut meta_doc = JsonDoc::parse_str(r#"{"model":"muse-spark-1.3","input":[]}"#).unwrap();
    let meta_cfg = PipelineConfig {
        url: "https://api.meta.ai/v1/responses".to_owned(),
        is_meta_ai_destination: true,
        ..Default::default()
    };
    match run_passthrough_pipeline(&mut meta_doc, &meta_cfg) {
        PipelineOutcome::Blocked(b) => {
            assert_eq!(b.stage, "A4:normalize_muse_tool_catalog");
            assert_eq!(b.group, StageGroup::A);
        }
        other => panic!("expected Blocked, got {other:?}"),
    }

    let mut ns_doc = JsonDoc::parse_str(
        r#"{"model":"m","tools":[{"type":"namespace","name":"ns","tools":[]}],"input":[]}"#,
    )
    .unwrap();
    let ns_cfg = PipelineConfig {
        url: "https://api.example.com/v1/responses".to_owned(),
        ..Default::default()
    };
    match run_passthrough_pipeline(&mut ns_doc, &ns_cfg) {
        PipelineOutcome::Blocked(b) => {
            assert_eq!(b.stage, "D5:rewrite_routed_namespace_tools");
            assert_eq!(b.group, StageGroup::D);
        }
        other => panic!("expected Blocked, got {other:?}"),
    }

    let mut xai_cont_doc = JsonDoc::parse_str(
        r#"{"model":"grok-4","previous_response_id":"resp_1","instructions":"hi","input":[]}"#,
    )
    .unwrap();
    let xai_cfg = PipelineConfig {
        url: "https://api.x.ai/v1/responses".to_owned(),
        is_xai_destination: true,
        ..Default::default()
    };
    assert_eq!(
        run_passthrough_pipeline(&mut xai_cont_doc, &xai_cfg),
        PipelineOutcome::Error(PipelineError::ContinuationReplayRequired)
    );
}

#[test]
fn round1_regressions_identity_checkpoints_lone_surrogates_and_blocked_surfaces() {
    // P0-1: named routed identity sentence with dot-bearing model id rewrites & strips cleanly
    let named_sentence = "You are a coding agent powered by the gpt-5.6. If asked which model you are, identify as gpt-5.6. Do not claim to be a different model or to have a different creator.";
    let mut routed = JsonDoc::parse_str(&format!(
        r#"{{"model":"claude-opus-4-6","instructions":"{named_sentence}","input":[]}}"#
    ))
    .unwrap();
    let routed_cfg = PipelineConfig {
        url: "https://api.example.com/v1/responses".to_owned(),
        model_id: "claude-opus-4-6".to_owned(),
        ..Default::default()
    };
    assert!(matches!(
        run_passthrough_pipeline(&mut routed, &routed_cfg),
        PipelineOutcome::Applied(_)
    ));
    assert!(
        routed
            .get("instructions")
            .and_then(JsonValue::as_str)
            .unwrap()
            .contains("powered by the claude-opus-4-6.")
    );

    let mut fwd = JsonDoc::parse_str(&format!(
        r#"{{"model":"gpt-6.2-sol","instructions":"{named_sentence}","input":[]}}"#
    ))
    .unwrap();
    let fwd_cfg = PipelineConfig {
        url: "https://chatgpt.com/backend-api/codex/responses".to_owned(),
        model_id: "gpt-6.2-sol".to_owned(),
        forward: true,
        is_canonical_forward: true,
        is_openai_operated: true,
        ..Default::default()
    };
    assert!(matches!(
        run_passthrough_pipeline(&mut fwd, &fwd_cfg),
        PipelineOutcome::Applied(_)
    ));
    assert!(fwd.get("instructions").is_none());

    // P0-2: plaintext SUMMARY_PREFIX user message checkpoint triggers Blocked on B3/C11
    let mut v1_cp = JsonDoc::parse_str(&format!(
        r#"{{"model":"m","input":[{{"role":"user","content":"Original"}},{{"role":"user","content":"{SUMMARY_PREFIX}\nDid step 1."}},{{"role":"user","content":"Continue"}}]}}"#
    ))
    .unwrap();
    match run_passthrough_pipeline(&mut v1_cp, &routed_cfg) {
        PipelineOutcome::Blocked(b) => assert_eq!(b.stage, "C11:non_canonical_destination_strips"),
        other => panic!("expected Blocked for plaintext SUMMARY_PREFIX checkpoint, got {other:?}"),
    }

    // P0-3: xAI tool_choice with empty catalog blocks at D6 instead of silently skipping
    let mut xai_tc =
        JsonDoc::parse_str(r#"{"model":"grok-4","tool_choice":"none","input":[]}"#).unwrap();
    let xai_cfg = PipelineConfig {
        url: "https://api.x.ai/v1/responses".to_owned(),
        is_xai_destination: true,
        ..Default::default()
    };
    match run_passthrough_pipeline(&mut xai_tc, &xai_cfg) {
        PipelineOutcome::Blocked(b) => assert_eq!(b.stage, "D6:xai_web_search_and_x_search"),
        other => panic!("expected D6 Blocked for xAI tool_choice, got {other:?}"),
    }

    // P0-4: image_gen.generate client function tool blocks at C3
    let mut img_doc = JsonDoc::parse_str(
        r#"{"model":"gpt-5.6","tools":[{"type":"function","name":"image_gen.generate","parameters":{"type":"object"}}],"input":[]}"#,
    )
    .unwrap();
    match run_passthrough_pipeline(&mut img_doc, &routed_cfg) {
        PipelineOutcome::Blocked(b) => assert_eq!(b.stage, "C3:routed_sampling_and_hosted_tools"),
        other => panic!("expected C3 Blocked for image_gen.generate, got {other:?}"),
    }

    // P0-5: non-apply_patch custom tool blocks at D2 even when supports_responses_custom_tools == Some(true)
    let mut custom_doc = JsonDoc::parse_str(
        r#"{"model":"m","tools":[{"type":"custom","name":"sql_runner"}],"input":[]}"#,
    )
    .unwrap();
    let custom_cfg = PipelineConfig {
        supports_responses_custom_tools: Some(true),
        ..routed_cfg.clone()
    };
    match run_passthrough_pipeline(&mut custom_doc, &custom_cfg) {
        PipelineOutcome::Blocked(b) => assert_eq!(b.stage, "D2:rewrite_routed_custom_tools"),
        other => panic!("expected D2 Blocked for non-apply_patch custom tool, got {other:?}"),
    }

    // P0-6: lone surrogate in ocx2 fails closed, lone surrogate in instructions is preserved, lone surrogate ocxr1 is scrubbed
    let bad_ocx2 =
        JsonDoc::parse_str(r#"[{"type":"compaction","encrypted_content":"ocx2:bad\ud800"}]"#)
            .unwrap();
    assert_eq!(
        expand_retained_compaction_input(bad_ocx2.root().as_array().unwrap()),
        Err(EnvelopeError::InvalidRetainedCompaction)
    );

    let ocx1 = encode_compaction_summary("saved");
    let mut surr_instr = JsonDoc::parse_str(&format!(
        r#"{{"model":"gpt-5.6","instructions":"keep\ud800prompt","input":[{{"type":"compaction","encrypted_content":"{ocx1}"}},{{"type":"reasoning","summary":[],"encrypted_content":"ocxr1:bad\ud800"}}]}}"#
    ))
    .unwrap();
    let openai_cfg = PipelineConfig {
        url: "https://api.openai.com/v1/responses".to_owned(),
        model_id: "gpt-5.6".to_owned(),
        is_openai_operated: true,
        destination_decodes_native_compaction_blob: true,
        ..Default::default()
    };
    assert!(matches!(
        run_passthrough_pipeline(&mut surr_instr, &openai_cfg),
        PipelineOutcome::Applied(_)
    ));
    let out_json = surr_instr.to_json_string();
    assert!(out_json.contains(r"keep\ud800prompt"));
    assert!(out_json.contains(CHECKPOINT_CONTINUATION_NOTE));
    assert!(!out_json.contains("ocxr1:"));

    // P1-2: explicit responses_lite: Some(false) overrides client_metadata ws flag
    let mut lite_doc = JsonDoc::parse_str(
        r#"{"model":"gpt-6.2-sol","client_metadata":{"ws_request_header_x_openai_internal_codex_responses_lite":"true"},"tools":[{"type":"web_search"}],"input":[{"type":"web_search_call","id":"ws_1","status":"completed","action":{"type":"search","query":"hi"}}]}"#,
    )
    .unwrap();
    let lite_cfg = PipelineConfig {
        url: "https://chatgpt.com/backend-api/codex/responses".to_owned(),
        model_id: "gpt-6.2-sol".to_owned(),
        forward: true,
        is_canonical_forward: true,
        is_openai_operated: true,
        responses_lite: Some(false),
        project_responses_lite_hosted_search_history: true,
        ..Default::default()
    };
    assert!(matches!(
        run_passthrough_pipeline(&mut lite_doc, &lite_cfg),
        PipelineOutcome::Applied(_)
    ));
    assert_eq!(
        lite_doc.get("input").unwrap().as_array().unwrap()[0]
            .as_object()
            .unwrap()
            .get("type")
            .and_then(JsonValue::as_str),
        Some("web_search_call")
    );

    // P1-3: OpenAI-operated request carrying `exec` tool is NOT blocked at D12
    let mut exec_doc = JsonDoc::parse_str(
        r#"{"model":"gpt-6.2-sol","tools":[{"type":"function","name":"exec","parameters":{"type":"object"}}],"input":[]}"#,
    )
    .unwrap();
    assert!(matches!(
        run_passthrough_pipeline(&mut exec_doc, &openai_cfg),
        PipelineOutcome::Applied(_)
    ));
}
