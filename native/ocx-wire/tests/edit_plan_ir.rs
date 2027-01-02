#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use ocx_wire::{
    AdapterEvent, AssistantPart, AuthMode, ContentPart, Context, DestinationFacts, EditError,
    EditKind, EditOutcome, EditPlan, ForcedToolChoicePolicy, JsString, JsonDoc, JsonObject,
    JsonValue, Message, MessageContent, MessagePhase, MessagesRouteInput, MessagesSelectorInput,
    NativePassthroughMode, Opaque, ParsedRequest, Pointer, PointerSegment, ProtocolFeature,
    ProtocolPolicyInput, ProtocolReasonCode, RequestOptions, RouteClassifyInput, RoutePlan,
    StageId, ToolCall, UnrepresentablePolicy, UpstreamWire, Usage, Wire, classify_route_plan,
    messages_caller_passthrough_possible, native_chat_decline_reason,
    native_messages_decline_reason, resolve_protocol_settings,
};

#[test]
fn edit_plan_executes_stages_deterministically_and_preserves_unknown_fields() {
    let raw = r#"{"unknown":"${KEEP_ME}","z":1,"b":2,"2":20,"0":10,"nested":{"old_k":"v","keep":true,"drop":1},"arr":["first","second","third"]}"#;
    let doc = JsonDoc::parse_str(raw).unwrap();

    let mut plan = EditPlan::new();
    // Push stages out of order to prove deterministic StageId sorting + stable seq ordering.
    plan.move_to_end(StageId::Finalize, Pointer::from_keys(&["z"]))
        .rename_keeping_place(
            StageId::Route,
            Pointer::from_keys(&["nested"]),
            "old_k",
            "new_k",
        )
        .insert_object_key_at(
            StageId::Policy,
            Pointer::root(),
            1,
            "inserted",
            JsonValue::from("${NEW_ENV}"),
        )
        .remove(StageId::Normalize, Pointer::from_keys(&["nested", "drop"]))
        .remove(
            StageId::Normalize,
            Pointer::from_keys(&["nested", "absent"]),
        )
        .set(
            StageId::Ingress,
            Pointer::from_keys(&["b"]),
            JsonValue::Number(22.0),
        )
        .insert_array_item_at(
            StageId::Policy,
            Pointer::from_keys(&["arr"]),
            1,
            JsonValue::from("middle"),
        )
        .move_to_end(
            StageId::Finalize,
            Pointer::from_keys(&["arr"]).push_index(0),
        );

    let (updated, trace) = plan.apply(&doc).unwrap();
    assert_eq!(
        updated.to_json_string(),
        r#"{"0":10,"2":20,"unknown":"${KEEP_ME}","inserted":"${NEW_ENV}","b":22,"nested":{"new_k":"v","keep":true},"arr":["middle","second","third","first"],"z":1}"#
    );
    assert_eq!(
        trace.stages_executed,
        vec![
            StageId::Ingress,
            StageId::Normalize,
            StageId::Route,
            StageId::Policy,
            StageId::Finalize,
        ]
    );
    assert_eq!(trace.entries.len(), 8);
    assert_eq!(trace.entries[0].kind, EditKind::Set);
    assert_eq!(trace.entries[0].outcome, EditOutcome::Applied);
    assert_eq!(trace.entries[1].kind, EditKind::Remove);
    assert_eq!(trace.entries[1].outcome, EditOutcome::Applied);
    assert_eq!(trace.entries[2].kind, EditKind::Remove);
    assert_eq!(trace.entries[2].outcome, EditOutcome::NoOp);
    assert_eq!(trace.entries[3].kind, EditKind::RenameKeepingPlace);
    assert_eq!(trace.entries[3].outcome, EditOutcome::Applied);
    assert_eq!(trace.entries[4].kind, EditKind::InsertAt);
    assert_eq!(trace.entries[5].kind, EditKind::InsertAt);
    assert_eq!(trace.entries[6].kind, EditKind::MoveToEnd);
    assert_eq!(trace.entries[7].kind, EditKind::MoveToEnd);
    // Original document stays untouched.
    assert_eq!(
        doc.to_json_string(),
        r#"{"0":10,"2":20,"unknown":"${KEEP_ME}","z":1,"b":2,"nested":{"old_k":"v","keep":true,"drop":1},"arr":["first","second","third"]}"#
    );
}

#[test]
fn edit_plan_enforces_array_index_order_atomicity_and_large_object_index_sync() {
    let mut base = JsonDoc::empty_object();
    for i in 0..24 {
        base.set(format!("k{i:02}"), JsonValue::Number(i as f64))
            .unwrap();
    }
    base.set("2", JsonValue::Number(2.0)).unwrap();
    base.set("10", JsonValue::Number(10.0)).unwrap();

    // Array-index key cannot be inserted at a string slot, renamed across boundary, or moved to end.
    let mut bad_insert = EditPlan::new();
    bad_insert.insert_object_key_at(StageId::Ingress, Pointer::root(), 0, "5", JsonValue::Null);
    assert!(matches!(
        bad_insert.apply(&base),
        Err(EditError::ArrayIndexOrderFixed { .. })
    ));

    let mut bad_rename = EditPlan::new();
    bad_rename.rename_keeping_place(StageId::Ingress, Pointer::root(), "k00", "7");
    assert!(matches!(
        bad_rename.apply(&base),
        Err(EditError::ArrayIndexOrderFixed { .. })
    ));

    let mut bad_move = EditPlan::new();
    bad_move.move_to_end(StageId::Ingress, Pointer::from_keys(&["2"]));
    assert!(matches!(
        bad_move.apply(&base),
        Err(EditError::ArrayIndexOrderFixed { .. })
    ));

    // Mid-plan failure leaves caller document untouched and returns exact failing stage/step.
    let mut failing = EditPlan::new();
    failing
        .set(
            StageId::Ingress,
            Pointer::from_keys(&["k00"]),
            JsonValue::Number(99.0),
        )
        .rename_keeping_place(StageId::Policy, Pointer::root(), "missing", "x");
    let err = failing.apply(&base).unwrap_err();
    assert!(matches!(
        err,
        EditError::MissingKey {
            stage: StageId::Policy,
            seq: 1,
            ..
        }
    ));
    assert_eq!(base.get("k00"), Some(&JsonValue::Number(0.0)));

    // Large-object (>16 string keys) insert, rename, and move-to-end keep lookup index exact.
    let mut ok = EditPlan::new();
    ok.insert_object_key_at(
        StageId::Ingress,
        Pointer::root(),
        2,
        "mid",
        JsonValue::from("inserted"),
    )
    .rename_keeping_place(StageId::Route, Pointer::root(), "k10", "k10_renamed")
    .move_to_end(StageId::Finalize, Pointer::from_keys(&["k01"]));
    let (updated, _) = ok.apply(&base).unwrap();
    assert_eq!(updated.get("mid"), Some(&JsonValue::from("inserted")));
    assert_eq!(updated.get("k10"), None);
    assert_eq!(updated.get("k10_renamed"), Some(&JsonValue::Number(10.0)));
    assert_eq!(updated.get("k01"), Some(&JsonValue::Number(1.0)));
    let keys = updated.root().as_object().unwrap().keys();
    assert_eq!(keys[0], "2");
    assert_eq!(keys[1], "10");
    assert_eq!(keys[2], "k00");
    assert_eq!(keys[3], "mid");
    assert_eq!(keys.last().map(|k| k == "k01"), Some(true));
}

#[test]
fn edit_plan_supports_rfc6901_and_lone_surrogate_keys_and_duplicate_parse_semantics() {
    let parsed_ptr = Pointer::from_rfc6901("/a~1b/c~0d").unwrap();
    assert_eq!(
        parsed_ptr.segments(),
        &[
            PointerSegment::Token(JsString::from("a/b")),
            PointerSegment::Token(JsString::from("c~d")),
        ]
    );
    assert_eq!(parsed_ptr.to_string(), "/a~1b/c~0d");
    assert!(Pointer::from_rfc6901("no_leading_slash").is_err());
    assert!(Pointer::from_rfc6901("/bad~2escape").is_err());

    // RFC 6901 pointers address array elements and round-trip through Display.
    let arr_doc =
        JsonDoc::parse_str(r#"{"messages":[{"content":"old"},{"content":"keep"}]}"#).unwrap();
    let arr_ptr = Pointer::from_rfc6901("/messages/0/content").unwrap();
    let mut arr_plan = EditPlan::new();
    arr_plan
        .set(StageId::Ingress, arr_ptr.clone(), JsonValue::from("new"))
        .move_to_end(
            StageId::Finalize,
            Pointer::from_rfc6901("/messages/0").unwrap(),
        );
    let (arr_updated, _) = arr_plan.apply(&arr_doc).unwrap();
    assert_eq!(
        arr_updated.to_json_string(),
        r#"{"messages":[{"content":"keep"},{"content":"new"}]}"#
    );
    assert_eq!(arr_ptr.to_string(), "/messages/0/content");

    // NaN -> NaN is NoOp under SameValue; +0.0 -> -0.0 updates the bit pattern and is Applied.
    let mut num_obj = JsonObject::new();
    num_obj.set("nan", JsonValue::Number(f64::NAN));
    num_obj.set("zero", JsonValue::Number(0.0));
    let num_doc = JsonDoc::from_value(JsonValue::Object(num_obj));
    let mut num_plan = EditPlan::new();
    num_plan
        .set(
            StageId::Ingress,
            Pointer::from_keys(&["nan"]),
            JsonValue::Number(f64::NAN),
        )
        .set(
            StageId::Ingress,
            Pointer::from_keys(&["zero"]),
            JsonValue::Number(-0.0),
        );
    let (num_updated, num_trace) = num_plan.apply(&num_doc).unwrap();
    assert_eq!(num_trace.entries[0].outcome, EditOutcome::NoOp);
    assert_eq!(num_trace.entries[1].outcome, EditOutcome::Applied);
    assert!(
        num_updated
            .get("zero")
            .and_then(JsonValue::as_f64)
            .unwrap()
            .is_sign_negative()
    );

    let doc = JsonDoc::parse_str(r#"{"a":1,"b":2,"a":3,"\ud800":"lone"}"#).unwrap();
    let lone = JsString::from_utf16(vec![0xD800]);
    let mut plan = EditPlan::new();
    plan.set(
        StageId::Ingress,
        Pointer::root().push_key(lone.clone()),
        JsonValue::from("updated_lone"),
    );
    let (updated, _) = plan.apply(&doc).unwrap();
    assert_eq!(
        updated.to_json_string(),
        r#"{"a":3,"b":2,"\ud800":"updated_lone"}"#
    );
}

#[test]
fn canonical_ir_prevents_forged_turn_facts_and_preserves_all_16_adapter_events() {
    let req = ParsedRequest::from_client(
        "claude-sonnet-5",
        None,
        Context {
            system_prompt: vec!["sys".to_owned()],
            proxy_system_prompt: Vec::new(),
            messages: vec![
                Message::User {
                    content: MessageContent::Parts(vec![ContentPart::Text {
                        text: "hello".to_owned(),
                    }]),
                    timestamp: 1,
                },
                Message::Assistant {
                    content: vec![
                        AssistantPart::Thinking {
                            thinking: "hmm".to_owned(),
                            signature: Some(Opaque::text("sig_opaque")),
                            item_id: Some("rs_1".to_owned()),
                            redacted: vec![Opaque::redacted("red_1")],
                        },
                        AssistantPart::ToolCall(ToolCall {
                            id: "call_1".to_owned(),
                            name: "lookup".to_owned(),
                            arguments: JsonObject::new(),
                            custom_wire_name: None,
                            thought_signature: None,
                            provider_metadata: None,
                            namespace: None,
                        }),
                    ],
                    phase: Some(MessagePhase::Commentary),
                    model: Some("claude-sonnet-5".to_owned()),
                    timestamp: 2,
                    kiro_redacted_reasoning: None,
                },
            ],
            tools: Vec::new(),
        },
        true,
        RequestOptions::default(),
    );

    assert!(!req.facts().ingress.proxy_owned_system_prompt);
    assert!(!req.facts().replay.strip_reasoning_encrypted_content);
    assert!(!req.facts().compaction.compaction_request);
    assert!(!req.facts().sidecar.advisor_guard_armed);

    let events = vec![
        AdapterEvent::Heartbeat {
            replay_unsafe: false,
            preflight_ready: true,
        },
        AdapterEvent::TextDelta {
            text: "hi".to_owned(),
            phase: Some(MessagePhase::FinalAnswer),
            anthropic_thinking_signature: None,
        },
        AdapterEvent::ThinkingDelta {
            thinking: "step".to_owned(),
        },
        AdapterEvent::ThinkingSignature {
            signature: Opaque::text("sig"),
            after_output: false,
        },
        AdapterEvent::RedactedThinking {
            data: Opaque::redacted("blob"),
        },
        AdapterEvent::KiroRedactedReasoning {
            data: Opaque::redacted("kiro"),
        },
        AdapterEvent::ReasoningRawDelta {
            text: "raw".to_owned(),
        },
        AdapterEvent::ToolCallStart {
            id: "c1".to_owned(),
            name: "read".to_owned(),
            provider_metadata: None,
        },
        AdapterEvent::ToolCallDelta {
            arguments: "{}".to_owned(),
        },
        AdapterEvent::ToolCallEnd { incomplete: false },
        AdapterEvent::AssistantBoundary { keep_sources: true },
        AdapterEvent::WebSearchCallBegin {
            id: "ws1".to_owned(),
            item_id: None,
        },
        AdapterEvent::WebSearchCallEnd {
            id: "ws1".to_owned(),
            item_id: None,
            queries: vec!["rust".to_owned()],
            status: None,
            sources: Vec::new(),
            anthropic: None,
        },
        AdapterEvent::Done {
            usage: Some(Usage::default()),
            compaction_encrypted_content: None,
            stop_reason: Some("end_turn".to_owned()),
            end_turn: Some(true),
            provider_state: None,
        },
        AdapterEvent::Incomplete {
            reason: "max_output_tokens".to_owned(),
            message: None,
            usage: None,
            retryable: Some(false),
            end_turn: None,
            provider_state: None,
        },
        AdapterEvent::Error {
            message: "boom".to_owned(),
            usage: None,
            status: Some(502),
            error_type: None,
            code: None,
            api_key_recovery: false,
            retryable: Some(true),
            retry_after_seconds: Some(2),
            replay_safe_before_output: Some(true),
        },
    ];
    assert_eq!(events.len(), AdapterEvent::VARIANT_COUNT);
    let names: BTreeSet<&str> = events.iter().map(AdapterEvent::variant_name).collect();
    assert_eq!(names.len(), 16);
    for expected in AdapterEvent::ALL_VARIANT_NAMES {
        assert!(names.contains(expected), "missing variant {expected}");
    }
}

#[test]
fn route_classifier_enforces_managed_anthropic_defaults_pool_and_caller_passthrough() {
    let empty_body = JsonObject::new();
    let anthropic_dest = DestinationFacts::new(
        "anthropic",
        "claude-sonnet-5",
        "anthropic",
        AuthMode::Key,
        "https://api.anthropic.com",
        false,
        Some(ocx_wire::ir::AnthropicInstance::Primary),
    );

    // Default managed Anthropic key stays non-native (`rollout-disabled`).
    let default_cfg = ProtocolPolicyInput::default();
    assert!(
        !resolve_protocol_settings(&default_cfg, Some("anthropic"))
            .rollout
            .managed_messages_native
    );
    let declined = native_messages_decline_reason(
        &MessagesRouteInput {
            destination: anthropic_dest.clone(),
            is_combo_or_policy: false,
            requires_vision_preprocessing: false,
            policy: default_cfg.clone(),
            selector: MessagesSelectorInput::default(),
        },
        &empty_body,
    );
    assert_eq!(declined, Some(ProtocolReasonCode::RolloutDisabled));

    // Caller-owned passthrough takes Native(CallerOwned) even with default managed rollout off.
    assert!(messages_caller_passthrough_possible(
        true,
        "claude-sonnet-5",
        "claude-sonnet-5",
        false,
        false
    ));
    let passthrough_plan = classify_route_plan(
        &RouteClassifyInput {
            inbound: Wire::Messages,
            surface_enabled: true,
            policy: default_cfg.clone(),
            destination: Some(anthropic_dest.clone()),
            is_combo_or_policy: false,
            direct_ir_eligible: false,
            caller_owned_passthrough: true,
            requires_vision_preprocessing: false,
            chat_effort_row: false,
            chat_advisor_enabled: false,
            chat_advisor_internal: false,
            chat_advisor_model_resolved: false,
            messages_selector: MessagesSelectorInput::default(),
        },
        &empty_body,
    );
    assert!(matches!(
        passthrough_plan,
        RoutePlan::Native {
            inbound: Wire::Messages,
            upstream: UpstreamWire::Messages,
            passthrough: NativePassthroughMode::CallerOwned,
            ..
        }
    ));

    // Enabling anthropicAccountPool unlocks managed native Messages on primary instance.
    let pool_cfg_doc = JsonDoc::parse_str(r#"{"anthropicAccountPool":{"enabled":true}}"#).unwrap();
    let pool_policy =
        ProtocolPolicyInput::from_config_json(pool_cfg_doc.root().as_object().unwrap());
    let pool_plan = classify_route_plan(
        &RouteClassifyInput {
            inbound: Wire::Messages,
            surface_enabled: true,
            policy: pool_policy,
            destination: Some(anthropic_dest.clone()),
            is_combo_or_policy: false,
            direct_ir_eligible: false,
            caller_owned_passthrough: false,
            requires_vision_preprocessing: false,
            chat_effort_row: false,
            chat_advisor_enabled: false,
            chat_advisor_internal: false,
            chat_advisor_model_resolved: false,
            messages_selector: MessagesSelectorInput::default(),
        },
        &empty_body,
    );
    assert!(matches!(
        pool_plan,
        RoutePlan::Native {
            passthrough: NativePassthroughMode::Managed,
            ..
        }
    ));

    // Chat -> Responses takes Project, and unrepresentable `n > 1` under Reject yields Blocked.
    let responses_dest = DestinationFacts::new(
        "openai",
        "gpt-5",
        "openai-responses",
        AuthMode::Key,
        "https://api.openai.com/v1",
        false,
        None,
    );
    let multi_body = JsonDoc::parse_str(r#"{"messages":[{"role":"user","content":"hi"}],"n":2}"#)
        .unwrap()
        .into_value();
    let multi_obj = multi_body.as_object().unwrap();

    let project_plan = classify_route_plan(
        &RouteClassifyInput {
            inbound: Wire::Chat,
            surface_enabled: true,
            policy: default_cfg,
            destination: Some(responses_dest.clone()),
            is_combo_or_policy: false,
            direct_ir_eligible: false,
            caller_owned_passthrough: false,
            requires_vision_preprocessing: false,
            chat_effort_row: false,
            chat_advisor_enabled: false,
            chat_advisor_internal: false,
            chat_advisor_model_resolved: false,
            messages_selector: MessagesSelectorInput::default(),
        },
        multi_obj,
    );
    assert!(matches!(
        project_plan,
        RoutePlan::Project {
            inbound: Wire::Chat,
            upstream: UpstreamWire::Responses,
            ..
        }
    ));

    let reject_policy = ProtocolPolicyInput {
        unrepresentable: UnrepresentablePolicy::Reject,
        forced_tool_choice: ForcedToolChoicePolicy::Default,
        ..ProtocolPolicyInput::default()
    };
    let blocked_plan = classify_route_plan(
        &RouteClassifyInput {
            inbound: Wire::Chat,
            surface_enabled: true,
            policy: reject_policy,
            destination: Some(responses_dest),
            is_combo_or_policy: false,
            direct_ir_eligible: false,
            caller_owned_passthrough: false,
            requires_vision_preprocessing: false,
            chat_effort_row: false,
            chat_advisor_enabled: false,
            chat_advisor_internal: false,
            chat_advisor_model_resolved: false,
            messages_selector: MessagesSelectorInput::default(),
        },
        multi_obj,
    );
    assert!(matches!(
        blocked_plan,
        RoutePlan::Blocked {
            reason: ProtocolReasonCode::FeatureUnrepresentable,
            ref unrepresentable,
        } if unrepresentable == &[ProtocolFeature::RequestMultipleChoices]
    ));

    // Chat Google thought signature allowed only on Google hosts.
    let google_sig_body = JsonDoc::parse_str(
        r#"{"messages":[{"role":"assistant","tool_calls":[{"id":"1","extra_content":{"google":{"thought_signature":"sig"}}}]}]}"#,
    )
    .unwrap();
    let non_google = DestinationFacts::new(
        "groq",
        "llama-3",
        "openai-chat",
        AuthMode::Key,
        "https://api.groq.com/openai/v1",
        false,
        None,
    );
    let google = DestinationFacts::new(
        "google",
        "gemini-2.5-pro",
        "openai-chat",
        AuthMode::Key,
        "https://generativelanguage.googleapis.com/v1beta/openai",
        false,
        None,
    );
    assert_eq!(
        native_chat_decline_reason(
            &ocx_wire::ChatRouteInput {
                destination: non_google,
                is_combo_or_policy: false,
                advisor_enabled: false,
                advisor_internal: false,
                advisor_model_resolved: false,
                requires_vision_preprocessing: false,
            },
            google_sig_body.root().as_object().unwrap()
        ),
        Some(ProtocolReasonCode::OpaqueStateStripped)
    );
    assert_eq!(
        native_chat_decline_reason(
            &ocx_wire::ChatRouteInput {
                destination: google,
                is_combo_or_policy: false,
                advisor_enabled: false,
                advisor_internal: false,
                advisor_model_resolved: false,
                requires_vision_preprocessing: false,
            },
            google_sig_body.root().as_object().unwrap()
        ),
        None
    );

    // URL authority security: backslash confusion and signed ports must fail closed like WHATWG URL.
    assert!(!ocx_wire::ir::is_google_chat_destination(
        "https://evil.com\\@generativelanguage.googleapis.com"
    ));
    assert!(!ocx_wire::ir::is_command_code_host(
        "https://evil.com\\@api.commandcode.ai"
    ));
    let evil_anth = ocx_wire::ir::credential_domain_for(
        "https://evil.com\\@api.anthropic.com",
        AuthMode::OAuth,
    )
    .unwrap();
    assert_eq!(evil_anth.host, "evil.com");
    assert!(!evil_anth.first_party_anthropic);
    assert!(
        ocx_wire::ir::credential_domain_for("https://api.anthropic.com:+443", AuthMode::OAuth)
            .is_none()
    );
    assert!(
        ocx_wire::ir::credential_domain_for("https://api.anthropic.com\\v1", AuthMode::OAuth)
            .is_some_and(|d| d.first_party_anthropic)
    );

    // MessagesSelectorInput::default() enables web_search sidecar (matching TS default).
    assert!(MessagesSelectorInput::default().web_search_sidecar_enabled);
}
