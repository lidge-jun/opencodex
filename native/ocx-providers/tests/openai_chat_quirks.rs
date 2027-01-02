//! P15-30 integration tests: shared OpenAI-Chat quirks over `ocx_wire::JsonDoc`.
//! Every quirk includes BOTH a positive test (applied to matching provider) AND a negative test
//! (0 bytes changed on an unrelated provider).
#![forbid(unsafe_code)]

use std::collections::HashMap;

use ocx_providers::quirks::cache::{
    MISTRAL_DEFAULT_MAX_IMAGES, apply_prompt_cache_key, prepare_chat_images,
    violates_min_image_edge,
};
use ocx_providers::quirks::destination::deepseek::relax_deepseek_artifact_schema;
use ocx_providers::quirks::reasoning::{
    REASONING_EFFORT_OMIT_SENTINEL, apply_chat_reasoning_replay, apply_chat_reasoning_wire_policy,
    apply_reasoning_split, map_reasoning_effort,
};
use ocx_providers::quirks::roles::{
    apply_explicit_chat_developer_role, apply_single_leading_system_messages,
};
use ocx_providers::quirks::sampling::apply_sampling_quirks;
use ocx_providers::quirks::schema::{
    sanitize_chat_tools_in_doc, sanitize_zen_tool_parameters,
    strip_responses_only_encrypted_marker, strip_unicode_property_patterns,
};
use ocx_providers::quirks::schema_moonshot::{
    MoonshotInlineByteBudget, normalize_moonshot_tool_parameters, serialized_json_bytes_up_to,
};
use ocx_providers::quirks::tools::{
    apply_auto_tool_choice_only, apply_model_suffix_strip, apply_parallel_tool_calls,
    apply_structured_output_policy,
};
use ocx_providers::{ModelCapabilities, OrderedMap, ProviderAuthKind, ProviderConfig};
use ocx_wire::JsonDoc;

fn generic_provider() -> ProviderConfig {
    ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://custom.example.test/v1".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    }
}

#[test]
fn developer_role_and_single_system_positive_and_negative() {
    let raw = r#"{"model":"m","messages":[{"role":"developer","content":"d1"},{"role":"user","content":"u1"},{"role":"system","content":"s2"}]}"#;

    // Negative: unrelated provider -> 0 bytes changed
    let unrelated = generic_provider();
    let mut neg_doc = JsonDoc::parse_str(raw).unwrap();
    assert!(!apply_explicit_chat_developer_role(
        &mut neg_doc,
        &unrelated
    ));
    assert!(!apply_single_leading_system_messages(&mut neg_doc, &unrelated).unwrap());
    assert_eq!(neg_doc.to_json_string(), raw);

    // Positive: foldDeveloperRoleToSystem
    let mut fold_p = generic_provider();
    fold_p.fold_developer_role_to_system = Some(true);
    let mut doc = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_explicit_chat_developer_role(&mut doc, &fold_p));
    assert_eq!(
        doc.to_json_string(),
        r#"{"model":"m","messages":[{"role":"system","content":"d1"},{"role":"user","content":"u1"},{"role":"system","content":"s2"}]}"#
    );

    // Positive: singleLeadingSystemMessage
    let mut single_p = generic_provider();
    single_p.single_leading_system_message = Some(true);
    let mut doc2 = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_single_leading_system_messages(&mut doc2, &single_p).unwrap());
    assert_eq!(
        doc2.to_json_string(),
        r#"{"model":"m","messages":[{"role":"system","content":"d1\n\ns2"},{"role":"user","content":"u1"}]}"#
    );

    // Non-text system content errors fail-closed
    let bad =
        r#"{"messages":[{"role":"system","content":[{"type":"image_url","image_url":"x"}]}]}"#;
    let mut bad_doc = JsonDoc::parse_str(bad).unwrap();
    assert!(apply_single_leading_system_messages(&mut bad_doc, &single_p).is_err());
}

#[test]
fn parallel_tools_auto_choice_suffix_and_structured_output_positive_and_negative() {
    let raw = r#"{"model":"glm-5.2[1m]","tools":[{"type":"function","function":{"name":"f"}}],"tool_choice":"required","response_format":{"type":"json_schema","json_schema":{"name":"x"}}}"#;

    // Negative: unrelated provider -> 0 bytes changed
    let unrelated = generic_provider();
    let mut neg = JsonDoc::parse_str(raw).unwrap();
    assert!(!apply_model_suffix_strip(&mut neg, &unrelated));
    assert!(!apply_parallel_tool_calls(&mut neg, &unrelated, None));
    assert!(!apply_auto_tool_choice_only(
        &mut neg,
        &unrelated,
        "glm-5.2[1m]"
    ));
    assert!(!apply_structured_output_policy(
        &mut neg,
        &unrelated,
        "glm-5.2[1m]"
    ));
    assert_eq!(neg.to_json_string(), raw);

    // Positive: apply all four
    let mut p = generic_provider();
    p.model_suffix_bracket_strip = Some(true);
    p.parallel_tool_calls = Some(true);
    p.auto_tool_choice_only_models = Some(vec!["glm-5.2".to_owned()]);
    p.no_json_schema_models = Some(vec!["glm-5.2".to_owned()]);
    let mut pos = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_model_suffix_strip(&mut pos, &p));
    assert!(apply_parallel_tool_calls(&mut pos, &p, Some(true)));
    assert!(apply_auto_tool_choice_only(&mut pos, &p, "glm-5.2"));
    assert!(apply_structured_output_policy(&mut pos, &p, "glm-5.2"));
    assert_eq!(pos.get("model").and_then(|v| v.as_str()), Some("glm-5.2"));
    assert_eq!(
        pos.get("parallel_tool_calls").and_then(|v| v.as_bool()),
        Some(true)
    );
    assert_eq!(
        pos.get("tool_choice").and_then(|v| v.as_str()),
        Some("auto")
    );
    assert_eq!(
        pos.get_path(&["response_format", "type"])
            .and_then(|v| v.as_str()),
        Some("json_object")
    );

    // Positive: NVIDIA NIM pins parallel_tool_calls=false when parallelToolCalls=false
    let nim = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://integrate.api.nvidia.com/v1".to_owned(),
        parallel_tool_calls: Some(false),
        ..Default::default()
    };
    let mut nim_doc = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_parallel_tool_calls(&mut nim_doc, &nim, Some(true)));
    assert_eq!(
        nim_doc.get("parallel_tool_calls").and_then(|v| v.as_bool()),
        Some(false)
    );
}

#[test]
fn sampling_quirks_positive_and_negative() {
    let raw = r#"{"model":"gpt-5","reasoning_effort":"high","temperature":0.7,"top_p":0.9,"stop":["END"],"presence_penalty":0.5,"frequency_penalty":0.5}"#;

    // Negative: unrelated provider -> 0 bytes changed
    let unrelated = generic_provider();
    let mut neg = JsonDoc::parse_str(raw).unwrap();
    assert!(!apply_sampling_quirks(&mut neg, &unrelated, "gpt-5"));
    assert_eq!(neg.to_json_string(), raw);

    // Positive: OpenAI reasoning model strips temperature & top_p
    let openai = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.openai.com/v1".to_owned(),
        ..Default::default()
    };
    let mut pos = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_sampling_quirks(&mut pos, &openai, "gpt-5"));
    assert!(pos.get("temperature").is_none());
    assert!(pos.get("top_p").is_none());
    assert!(pos.get("stop").is_some());

    // Negative: gpt-5-chat is NOT a reasoning model -> 0 bytes changed
    let mut chat_variant = JsonDoc::parse_str(raw).unwrap();
    assert!(!apply_sampling_quirks(
        &mut chat_variant,
        &openai,
        "gpt-5-chat"
    ));
    assert_eq!(chat_variant.to_json_string(), raw);

    // Positive: provider noStopModels & noPenaltyModels
    let mut gated = generic_provider();
    gated.no_stop_models = Some(vec!["grok-4.7".to_owned()]);
    gated.no_penalty_models = Some(vec!["grok-4.7".to_owned()]);
    let mut gdoc = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_sampling_quirks(&mut gdoc, &gated, "grok-4.7"));
    assert!(gdoc.get("stop").is_none());
    assert!(gdoc.get("presence_penalty").is_none());
    assert!(gdoc.get("frequency_penalty").is_none());
    assert!(gdoc.get("temperature").is_some());
}

#[test]
fn reasoning_replay_split_and_wire_policy_positive_and_negative() {
    let raw = r#"{"model":"deepseek-v4-flash","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"f","arguments":"{}"}}]}],"tools":[{"type":"function","function":{"name":"f"}}]}"#;

    // Positive: DeepSeek thinking model replays cached reasoning_content
    let ds = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.deepseek.com".to_owned(),
        ..Default::default()
    };
    let mut cache = HashMap::new();
    cache.insert("call_1".to_owned(), "thought trace".to_owned());
    let mut pos = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_chat_reasoning_replay(
        &mut pos,
        &ds,
        "deepseek-v4-flash",
        &cache
    ));
    assert_eq!(
        pos.get("messages").unwrap().as_array().unwrap()[0]
            .as_object()
            .unwrap()
            .get("reasoning_content")
            .and_then(|v| v.as_str()),
        Some("thought trace")
    );

    // Negative: canonical Mistral never replays reasoning_content -> 0 bytes changed
    let mistral = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://api.mistral.ai/v1".to_owned(),
        preserve_reasoning_content_models: Some(vec!["deepseek-v4-flash".to_owned()]),
        ..Default::default()
    };
    let mut neg = JsonDoc::parse_str(raw).unwrap();
    assert!(!apply_chat_reasoning_replay(
        &mut neg,
        &mistral,
        "deepseek-v4-flash",
        &cache
    ));
    assert_eq!(neg.to_json_string(), raw);

    // Positive + negative: reasoning_split
    let mut split_p = generic_provider();
    split_p.reasoning_split_models = Some(vec!["minimax-m2.5".to_owned()]);
    let mut sdoc = JsonDoc::parse_str(r#"{"model":"minimax-m2.5"}"#).unwrap();
    assert!(apply_reasoning_split(&mut sdoc, &split_p, "minimax-m2.5"));
    assert_eq!(
        sdoc.get("reasoning_split").and_then(|v| v.as_bool()),
        Some(true)
    );
    let mut sneg = JsonDoc::parse_str(r#"{"model":"other"}"#).unwrap();
    assert!(!apply_reasoning_split(&mut sneg, &split_p, "other"));
    assert_eq!(sneg.to_json_string(), r#"{"model":"other"}"#);

    // Positive + negative: gateway-object reasoning wire format
    let mut gw = generic_provider();
    gw.reasoning_wire_format = Some("gateway-object".to_owned());
    let mut gw_doc = JsonDoc::parse_str(r#"{"model":"m","reasoning_effort":"high"}"#).unwrap();
    assert!(apply_chat_reasoning_wire_policy(
        &mut gw_doc,
        &gw,
        None,
        "m",
        Some("high"),
        None
    ));
    assert!(gw_doc.get("reasoning_effort").is_none());
    assert_eq!(
        gw_doc
            .get_path(&["reasoning", "effort"])
            .and_then(|v| v.as_str()),
        Some("high")
    );
}

#[test]
fn tool_schema_sanitization_preserves_js_numeric_key_order_and_negative_no_op() {
    // Numeric-looking keys "10", "2", "a" MUST serialize in JS OrdinaryOwnPropertyKeys order: "2", "10", "a"!
    let schema_raw = r#"{"type":"object","encrypted":true,"properties":{"10":{"type":"string","pattern":"\\p{L}+"},"2":{"type":"string","pattern":"a\\0b"},"a":{"type":"string"},"encrypted":{"type":"boolean"}},"default":{"encrypted":true}}"#;
    let doc = JsonDoc::parse_str(schema_raw).unwrap();
    let stripped =
        strip_unicode_property_patterns(&strip_responses_only_encrypted_marker(doc.root()));
    let serialized = stripped.to_json_string();

    // Top-level `encrypted` removed, but `properties.encrypted` and `default.encrypted` preserved!
    assert!(!serialized.starts_with(r#"{"type":"object","encrypted""#));
    assert!(serialized.contains(r#""default":{"encrypted":true}"#));
    assert!(serialized.contains(r#""encrypted":{"type":"boolean"}"#));
    // `\p{L}+` removed, `\0` rewritten to `\x00`
    assert!(!serialized.contains(r"\p{L}"));
    assert!(serialized.contains(r"a\\x00b"));
    // Exact JS key order inside `properties`: "2" before "10" before "a" before "encrypted"
    let pos_2 = serialized.find(r#""2":{"#).unwrap();
    let pos_10 = serialized.find(r#""10":{"#).unwrap();
    let pos_a = serialized.find(r#""a":{"#).unwrap();
    let pos_enc = serialized
        .find(r#""encrypted":{"type":"boolean"}"#)
        .unwrap();
    assert!(
        pos_2 < pos_10 && pos_10 < pos_a && pos_a < pos_enc,
        "{serialized}"
    );

    // Negative: already clean schema on unrelated provider -> 0 bytes changed
    let clean_req = r#"{"model":"gpt-4o","tools":[{"type":"function","function":{"name":"echo","parameters":{"type":"object","properties":{"2":{"type":"string"},"10":{"type":"number"},"a":{"type":"boolean"}}}}}]}"#;
    let unrelated = generic_provider();
    let mut neg = JsonDoc::parse_str(clean_req).unwrap();
    assert!(!sanitize_chat_tools_in_doc(&mut neg, &unrelated, "gpt-4o"));
    assert_eq!(neg.to_json_string(), clean_req);
}

#[test]
fn cache_key_and_image_constraints_positive_and_negative() {
    let raw = r#"{"model":"pixtral","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://a/1.png","detail":"high"}},{"type":"image_url","image_url":{"url":"https://a/2.png","detail":"low"}},{"type":"image_url","image_url":{"url":"https://a/3.png","detail":"auto"}}]}]}"#;

    // Negative: unrelated provider -> 0 bytes changed
    let unrelated = generic_provider();
    let mut neg = JsonDoc::parse_str(raw).unwrap();
    assert!(!apply_prompt_cache_key(
        &mut neg,
        &unrelated,
        Some("ck_123")
    ));
    assert!(!prepare_chat_images(&mut neg, &unrelated, None, "pixtral"));
    assert_eq!(neg.to_json_string(), raw);

    // Positive: promptCacheKey + maxImagesPerRequest=2 + omitImageDetail=true
    let mut caps = OrderedMap::new();
    caps.insert(
        "pixtral",
        ModelCapabilities {
            max_images_per_request: Some(2),
            ..Default::default()
        },
    );
    let mut p = generic_provider();
    p.prompt_cache_key = Some(true);
    p.omit_image_detail = Some(true);
    p.model_capabilities = Some(caps);

    let mut pos = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_prompt_cache_key(&mut pos, &p, Some("ck_123")));
    assert!(prepare_chat_images(&mut pos, &p, None, "pixtral"));
    assert_eq!(
        pos.get("prompt_cache_key").and_then(|v| v.as_str()),
        Some("ck_123")
    );
    let content = pos.get("messages").unwrap().as_array().unwrap()[0]
        .as_object()
        .unwrap()
        .get("content")
        .unwrap()
        .as_array()
        .unwrap();
    // Oldest image (index 0) dropped; newest 2 kept with `detail` omitted
    assert_eq!(
        content[0]
            .as_object()
            .unwrap()
            .get("type")
            .and_then(|v| v.as_str()),
        Some("text")
    );
    assert!(
        content[1]
            .as_object()
            .unwrap()
            .get("image_url")
            .unwrap()
            .as_object()
            .unwrap()
            .get("detail")
            .is_none()
    );
    assert!(
        content[2]
            .as_object()
            .unwrap()
            .get("image_url")
            .unwrap()
            .as_object()
            .unwrap()
            .get("detail")
            .is_none()
    );

    // Mistral default image cap is 8; Venice minImageEdge=64 rejects 32x64
    assert_eq!(MISTRAL_DEFAULT_MAX_IMAGES, 8);
    assert!(violates_min_image_edge(32, 64, Some(64)));
    assert!(!violates_min_image_edge(64, 64, Some(64)));
    assert!(!violates_min_image_edge(16, 16, None));
}

#[test]
fn deep_nested_1024_schema_does_not_overflow_stack_across_all_four_walkers() {
    // Build a 1000-level nested schema (within ocx_wire DEFAULT_MAX_DEPTH = 1024)
    let depth = 500; // 500 pairs of {properties: {x: ...}} = 1000 object nesting levels
    let mut raw = String::with_capacity(depth * 24 + 128);
    for _ in 0..depth {
        raw.push_str(r#"{"type":"object","properties":{"x":"#);
    }
    raw.push_str(r#"{"type":["string","null"],"encrypted":true,"pattern":"\\p{L}+"}"#);
    for _ in 0..depth {
        raw.push_str("}}");
    }
    let doc = JsonDoc::parse_str(&raw).expect("parse 1000-deep schema");
    let root = doc.root();

    let s1 = strip_responses_only_encrypted_marker(root);
    assert!(!s1.to_json_string().contains("encrypted"));

    let s2 = strip_unicode_property_patterns(&s1);
    assert!(!s2.to_json_string().contains(r"\p{L}"));

    let s3 = sanitize_zen_tool_parameters(root);
    assert!(s3.to_json_string().contains(r#""nullable":true"#));

    let s4 = relax_deepseek_artifact_schema(root);
    assert!(!s4.to_json_string().contains("pattern"));
}

#[test]
fn moonshot_inline_byte_budget_stops_early_and_preserves_ref_when_over_budget() {
    let big_leaf = "x".repeat(4096);
    let raw = format!(
        r##"{{"type":"object","$defs":{{"big":{{"type":"string","description":"{big_leaf}"}}}},"properties":{{"a":{{"$ref":"#/$defs/big","minLength":1}},"b":{{"$ref":"#/$defs/big","minLength":2}}}}}}"##
    );
    let doc = JsonDoc::parse_str(&raw).unwrap();
    // Early-exit counter reports > limit without allocating full string
    assert!(serialized_json_bytes_up_to(doc.root(), 128) > 128);

    // Budget allows only one expansion (~4130 bytes), so second ref stays as bare `$ref`
    let mut budget = MoonshotInlineByteBudget { remaining: 5000 };
    let normalized = normalize_moonshot_tool_parameters(doc.root(), &mut budget);
    let out = normalized.to_json_string();
    assert!(out.contains(r#""minLength":1"#));
    assert!(out.contains(r##""b":{"$ref":"#/$defs/big"}"##));
}

#[test]
fn reasoning_wire_policy_parity_omit_disabled_toggle_registry_and_new_levels() {
    // 1. __omit__ strips stale reasoning_effort from doc
    let mut omit_map = OrderedMap::new();
    omit_map.insert("high", REASONING_EFFORT_OMIT_SENTINEL.to_owned());
    let mut p_omit = generic_provider();
    p_omit.reasoning_effort_map = Some(omit_map);
    let mut d_omit = JsonDoc::parse_str(r#"{"model":"m","reasoning_effort":"high"}"#).unwrap();
    assert!(apply_chat_reasoning_wire_policy(
        &mut d_omit,
        &p_omit,
        None,
        "m",
        Some("high"),
        None
    ));
    assert!(d_omit.get("reasoning_effort").is_none());

    // 2. supportsReasoningEffort: false strips reasoning_effort & reasoning without leaking
    let mut caps_no_eff = OrderedMap::new();
    caps_no_eff.insert(
        "m",
        ModelCapabilities {
            supports_reasoning: Some(true),
            supports_reasoning_effort: Some(false),
            ..Default::default()
        },
    );
    let mut p_no_eff = generic_provider();
    p_no_eff.model_capabilities = Some(caps_no_eff);
    let mut d_no_eff = JsonDoc::parse_str(
        r#"{"model":"m","reasoning_effort":"high","reasoning":{"effort":"high"}}"#,
    )
    .unwrap();
    assert!(apply_chat_reasoning_wire_policy(
        &mut d_no_eff,
        &p_no_eff,
        None,
        "m",
        Some("high"),
        None
    ));
    assert!(d_no_eff.get("reasoning_effort").is_none());
    assert!(d_no_eff.get("reasoning").is_none());

    // 3. Non-independent thinkingToggleModels does NOT leak reasoning_effort on strength "high"
    let mut p_toggle = generic_provider();
    p_toggle.thinking_toggle_models = Some(vec!["m".to_owned()]);
    let mut d_toggle = JsonDoc::parse_str(r#"{"model":"m","reasoning_effort":"high"}"#).unwrap();
    assert!(apply_chat_reasoning_wire_policy(
        &mut d_toggle,
        &p_toggle,
        None,
        "m",
        Some("high"),
        None
    ));
    assert!(d_toggle.get("reasoning_effort").is_none());

    // 4. Independent thinking toggle + omitReasoningEffortWithToolsModels keeps thinking.type while dropping reasoning_effort
    let mut caps_indep = OrderedMap::new();
    caps_indep.insert(
        "m",
        ModelCapabilities {
            supports_reasoning: Some(true),
            supports_thinking_toggle: Some(true),
            supports_reasoning_effort: Some(true),
            ..Default::default()
        },
    );
    let mut p_indep = generic_provider();
    p_indep.thinking_toggle_models = Some(vec!["m".to_owned()]);
    p_indep.omit_reasoning_effort_with_tools_models = Some(vec!["m".to_owned()]);
    p_indep.model_capabilities = Some(caps_indep);
    let mut d_indep = JsonDoc::parse_str(
        r#"{"model":"m","reasoning_effort":"high","tools":[{"type":"function","function":{"name":"f"}}]}"#,
    )
    .unwrap();
    assert!(apply_chat_reasoning_wire_policy(
        &mut d_indep,
        &p_indep,
        None,
        "m",
        Some("high"),
        None
    ));
    assert!(d_indep.get("reasoning_effort").is_none());
    assert_eq!(
        d_indep
            .get_path(&["thinking", "type"])
            .and_then(|v| v.as_str()),
        Some("enabled")
    );

    // 5. Provider-defined new reasoning level passes through when listed, drops when unlisted
    let mut p_new = generic_provider();
    p_new.reasoning_efforts = Some(vec!["low".to_owned(), "superdeep".to_owned()]);
    assert_eq!(
        map_reasoning_effort(&p_new, "m", Some("superdeep")).as_deref(),
        Some("superdeep")
    );
    assert_eq!(
        map_reasoning_effort(&p_new, "m", Some("unlisted_level")),
        None
    );
}
