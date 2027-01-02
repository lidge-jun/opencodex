use ocx_wire::{
    ChatProjectionOptions, CodecLimits, GeminiClientStreamState, InteractionMeta,
    InteractionsStreamState, JsonDoc, JsonValue, MAX_GEMINI_SCHEMA_DEPTH, MAX_OLLAMA_TOOL_CALLS,
    OllamaKind, OllamaStreamState, SequentialIdGenerator, UsageWireKind, chain_interaction_input,
    chat_completion_answer, chat_to_gemini_response, consume_gemini_chat_chunk,
    consume_interactions_chat_chunk, consume_ollama_chat_chunk, encode_interactions_sse_events,
    exclusive_input_tokens, gemini_stream_terminal, gemini_to_chat, gemini_to_responses,
    inclusive_input_tokens, interaction_resource, interactions_stream_answer,
    interactions_stream_failure, interactions_stream_terminal, interactions_to_chat,
    interactions_to_responses, normalize_anthropic_usage, normalize_gemini_schema,
    normalize_responses_usage, normalize_usage, ollama_buffered_response, ollama_stream_terminal,
    ollama_to_chat, ollama_to_responses, parse_usage_u64, responses_usage_json,
};

fn doc(raw: &str) -> JsonDoc {
    JsonDoc::parse_str(raw).expect("valid test json")
}

// 1x1 valid PNG base64 (canonical padding)
const TINY_PNG_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

#[test]
fn ollama_strict_keys_images_tools_and_streaming_parity() {
    // Reject unknown field
    let bad = doc(r#"{"model":"llama3","prompt":"hi","keep_alive":"5m"}"#);
    let err = ollama_to_chat(OllamaKind::Generate, &bad).unwrap_err();
    assert_eq!(err.code(), Some("invalid_ollama_request"));

    // Valid generate with PNG image + options + format:json
    let gen_req = doc(&format!(
        r#"{{"model":"llama3","system":"Be brief","prompt":"Describe","images":["{TINY_PNG_B64}"],"options":{{"temperature":0.2,"num_predict":64,"stop":["END"]}},"format":"json"}}"#
    ));
    let chat = ollama_to_chat(OllamaKind::Generate, &gen_req).unwrap();
    let root = chat.root().as_object().unwrap();
    assert_eq!(root.get("stream").and_then(JsonValue::as_bool), Some(true));
    assert_eq!(
        root.get("max_tokens").and_then(JsonValue::as_f64),
        Some(64.0)
    );
    assert_eq!(
        root.get("response_format")
            .and_then(JsonValue::as_object)
            .and_then(|o| o.get("type")?.as_str()),
        Some("json_object")
    );

    // Reject non-zero trailing base64 bits and non-image bytes
    let bad_b64 = doc(r#"{"model":"llama3","prompt":"x","images":["AQ=="]}"#);
    assert!(ollama_to_chat(OllamaKind::Generate, &bad_b64).is_err());
    let non_img = doc(r#"{"model":"llama3","prompt":"x","images":["SGVsbG8="]}"#);
    assert!(ollama_to_chat(OllamaKind::Generate, &non_img).is_err());

    // Ambiguous tool_name matching vs explicit tool_call_id
    let ambig = doc(r#"{"model":"llama3","messages":[
            {"role":"assistant","content":"","tool_calls":[
                {"function":{"name":"lookup","arguments":{"q":"a"}}},
                {"function":{"name":"lookup","arguments":{"q":"b"}}}
            ]},
            {"role":"tool","tool_name":"lookup","content":"res"}
        ]}"#);
    assert!(
        ollama_to_chat(OllamaKind::Chat, &ambig)
            .unwrap_err()
            .to_string()
            .contains("Ambiguous tool result")
    );

    // Cumulative 1024 cap enforced
    let mut calls = Vec::new();
    for i in 0..=MAX_OLLAMA_TOOL_CALLS {
        calls.push(format!(
            r#"{{"id":"c_{i}","function":{{"name":"f","arguments":{{}}}}}}"#
        ));
    }
    let too_many = doc(&format!(
        r#"{{"model":"llama3","messages":[{{"role":"assistant","content":"","tool_calls":[{}]}}]}}"#,
        calls.join(",")
    ));
    assert!(ollama_to_chat(OllamaKind::Chat, &too_many).is_err());

    // Responses projection convenience
    let ok_chat =
        doc(r#"{"model":"llama3","stream":false,"messages":[{"role":"user","content":"hello"}]}"#);
    let mut ids = SequentialIdGenerator::new();
    let proj = ollama_to_responses(
        OllamaKind::Chat,
        &ok_chat,
        &mut ids,
        ChatProjectionOptions::default(),
    )
    .unwrap();
    assert_eq!(
        proj.doc
            .root()
            .as_object()
            .and_then(|o| o.get("model")?.as_str()),
        Some("llama3")
    );

    // Buffered response rejects content_filter finish_reason
    let filtered = doc(
        r#"{"choices":[{"finish_reason":"content_filter","message":{"role":"assistant","content":"no"}}]}"#,
    );
    let err_out = ollama_buffered_response(
        OllamaKind::Chat,
        "llama3",
        &filtered,
        "2027-01-01T00:00:00Z",
    );
    assert_eq!(
        err_out
            .root()
            .as_object()
            .and_then(|o| o.get("error")?.as_str()),
        Some("Chat completion did not finish successfully")
    );

    // Stream tool call emission + terminal
    let mut st = OllamaStreamState::new(OllamaKind::Chat, "llama3", "2027-01-01T00:00:00Z");
    let c1 = doc(
        r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"ping","arguments":"{\"x\":1}"}}]},"finish_reason":null}]}"#,
    );
    assert!(consume_ollama_chat_chunk(&mut st, &c1).unwrap().is_empty());
    let c2 = doc(
        r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}"#,
    );
    let recs = consume_ollama_chat_chunk(&mut st, &c2).unwrap();
    assert_eq!(recs.len(), 1);
    let term = ollama_stream_terminal(&st);
    let t_obj = term.root().as_object().unwrap();
    assert_eq!(t_obj.get("done").and_then(JsonValue::as_bool), Some(true));
    assert_eq!(
        t_obj.get("done_reason").and_then(JsonValue::as_str),
        Some("tool_calls")
    );
    assert_eq!(
        t_obj.get("prompt_eval_count").and_then(JsonValue::as_f64),
        Some(10.0)
    );
}

#[test]
fn gemini_client_projection_schema_signatures_and_stream_parity() {
    // Schema normalization keeps literal keys and rejects >64 depth
    let schema =
        doc(r#"{"type":"OBJECT","properties":{"kind":{"type":"STRING","enum":["A","B"]}}}"#);
    let norm = normalize_gemini_schema(schema.root(), 0).unwrap();
    assert_eq!(
        norm.as_object().and_then(|o| o.get("type")?.as_str()),
        Some("object")
    );
    let mut deep = JsonValue::from("STRING");
    for _ in 0..=MAX_GEMINI_SCHEMA_DEPTH + 1 {
        let mut obj = ocx_wire::JsonObject::new();
        obj.set("items", deep);
        deep = JsonValue::Object(obj);
    }
    assert!(normalize_gemini_schema(&deep, 0).is_err());

    // candidateCount != 1 rejected
    let bad_cand = doc(
        r#"{"contents":[{"role":"user","parts":[{"text":"hi"}]}],"generationConfig":{"candidateCount":2}}"#,
    );
    assert!(gemini_to_chat("gemini-2.5-pro", &bad_cand, false).is_err());

    // snake_case + thoughtSignature propagation + VALIDATED tool_choice + functionResponse image
    let req = doc(&format!(
        r#"{{
            "system_instruction":"Lead",
            "contents":[
                {{"role":"user","parts":[{{"text":"Run tool"}}]}},
                {{"role":"model","parts":[
                    {{"text":"thinking","thought":true,"thought_signature":"sig_abc"}},
                    {{"function_call":{{"id":"fc_1","name":"snap","args":{{"k":1}}}}}}
                ]}},
                {{"role":"user","parts":[
                    {{"function_response":{{"id":"fc_1","name":"snap","response":{{"ok":true}},"parts":[{{"inline_data":{{"mime_type":"image/png","data":"{TINY_PNG_B64}"}}}}]}}}}
                ]}}
            ],
            "tools":[{{"function_declarations":[{{"name":"snap","parameters":{{"type":"OBJECT","properties":{{}}}}}}]}}],
            "tool_config":{{"function_calling_config":{{"mode":"VALIDATED","allowed_function_names":["snap"]}}}},
            "generation_config":{{"thinking_config":{{"thinking_budget":1024,"include_thoughts":false}}}}
        }}"#
    ));
    let chat = gemini_to_chat("gemini-2.5-pro", &req, false).unwrap();
    let root = chat.root().as_object().unwrap();
    assert_eq!(
        root.get("reasoning_effort").and_then(JsonValue::as_str),
        Some("low")
    );
    assert_eq!(
        root.get("include_reasoning").and_then(JsonValue::as_bool),
        Some(false)
    );
    assert_eq!(
        root.get("tool_choice")
            .and_then(JsonValue::as_object)
            .and_then(|o| o.get("allowed_tools")?.as_object()?.get("mode")?.as_str()),
        Some("auto")
    );

    let mut ids = SequentialIdGenerator::new();
    let proj = gemini_to_responses(
        "gemini-2.5-pro",
        &req,
        false,
        &mut ids,
        ChatProjectionOptions::default(),
    )
    .unwrap();
    assert_eq!(
        proj.doc
            .root()
            .as_object()
            .and_then(|o| o.get("instructions")?.as_str()),
        Some("Lead")
    );

    // Buffered response: candidatesTokenCount = completion - thoughts
    let chat_resp = doc(
        r#"{"choices":[{"finish_reason":"stop","message":{"role":"assistant","reasoning_content":"ponder","content":"done"}}],"usage":{"prompt_tokens":100,"completion_tokens":40,"completion_tokens_details":{"reasoning_tokens":12},"prompt_tokens_details":{"cached_tokens":20}}}"#,
    );
    let gem = chat_to_gemini_response("gemini-2.5-pro", &chat_resp).unwrap();
    let u = gem
        .root()
        .as_object()
        .and_then(|o| o.get("usageMetadata")?.as_object())
        .unwrap();
    assert_eq!(
        u.get("candidatesTokenCount").and_then(JsonValue::as_f64),
        Some(28.0)
    );
    assert_eq!(
        u.get("thoughtsTokenCount").and_then(JsonValue::as_f64),
        Some(12.0)
    );
    assert_eq!(
        u.get("cachedContentTokenCount").and_then(JsonValue::as_f64),
        Some(20.0)
    );

    // Stream tool call + terminal
    let mut gst = GeminiClientStreamState::new("gemini-2.5-pro", CodecLimits::default());
    let gc1 = doc(
        r#"{"choices":[{"delta":{"content":"Hi ","tool_calls":[{"index":0,"id":"c1","extra_content":{"google":{"thought_signature":"sig_1"}},"function":{"name":"go","arguments":"{\"a\":1}"}}]},"finish_reason":null}]}"#,
    );
    let out1 = consume_gemini_chat_chunk(&mut gst, &gc1).unwrap();
    assert_eq!(out1.len(), 1);
    let gc2 = doc(r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#);
    let out2 = consume_gemini_chat_chunk(&mut gst, &gc2).unwrap();
    assert_eq!(out2.len(), 1);
    let gterm = gemini_stream_terminal(&gst).unwrap();
    assert_eq!(
        gterm
            .root()
            .as_object()
            .and_then(|o| o.get("candidates")?.as_array()?[0]
                .as_object()?
                .get("finishReason")?
                .as_str()),
        Some("STOP")
    );
}

#[test]
fn interactions_projection_chaining_and_sse_lifecycle() {
    // Reject agent / background / safety_settings / mixed input
    assert!(interactions_to_chat(&doc(r#"{"agent":"a","input":"hi"}"#)).is_err());
    assert!(interactions_to_chat(&doc(r#"{"model":"m","background":true,"input":"hi"}"#)).is_err());
    assert!(
        interactions_to_chat(&doc(r#"{"model":"m","safety_settings":[],"input":"hi"}"#)).is_err()
    );
    assert!(
        interactions_to_chat(&doc(
            r#"{"model":"m","input":[{"type":"text","text":"hi"},{"type":"user_input","content":"x"}]}"#
        ))
        .is_err()
    );

    // Strip models/ prefix, keep developer turn in sequence, track unmatched function_result
    let req = doc(r#"{
            "model":"models/gemini-2.5-pro",
            "system_instruction":"Top sys",
            "previous_interaction_id":"ocx-int-1",
            "input":[
                {"type":"function_result","call_id":"call_prev","result":{"ok":true},"is_error":true},
                {"role":"developer","content":"Stay concise"},
                {"role":"user","content":"Next"}
            ],
            "generation_config":{"thinking_level":"high","thinking_summaries":"none"}
        }"#);
    let plan = interactions_to_chat(&req).unwrap();
    assert_eq!(plan.model, "gemini-2.5-pro");
    assert_eq!(plan.unmatched_result_ids, vec!["call_prev"]);
    assert_eq!(plan.system_messages.len(), 1);
    assert_eq!(plan.input_messages.len(), 3);
    assert_eq!(
        plan.chat
            .get("include_reasoning")
            .and_then(JsonValue::as_bool),
        Some(false)
    );

    let history = doc(
        r#"[{"role":"assistant","content":null,"tool_calls":[{"id":"call_prev","type":"function","function":{"name":"f","arguments":"{}"}}]}]"#,
    );
    let history_slice = history.root().as_array().unwrap();
    let chained = chain_interaction_input(history_slice, &plan).unwrap();
    assert_eq!(chained.len(), 3);

    let mut ids = SequentialIdGenerator::new();
    let resp_proj = interactions_to_responses(
        &req,
        history_slice,
        &mut ids,
        ChatProjectionOptions::default(),
    )
    .unwrap();
    assert_eq!(
        resp_proj
            .doc
            .root()
            .as_object()
            .and_then(|o| o.get("instructions")?.as_str()),
        Some("Top sys")
    );

    // Buffered resource + streaming SSE
    let meta = InteractionMeta {
        id: "ocx-int-0123".to_owned(),
        model: "gemini-2.5-pro".to_owned(),
        created: "2027-01-01T00:00:00Z".to_owned(),
        previous_interaction_id: Some("ocx-int-0".to_owned()),
    };
    let chat_done = doc(
        r#"{"choices":[{"finish_reason":"stop","message":{"role":"assistant","reasoning_content":"r","content":"ok"}}],"usage":{"prompt_tokens":10,"completion_tokens":8,"completion_tokens_details":{"reasoning_tokens":3}}}"#,
    );
    let ans = chat_completion_answer(&chat_done).unwrap();
    let res = interaction_resource(&meta, &ans, None);
    assert_eq!(
        res.root()
            .as_object()
            .and_then(|o| o.get("status")?.as_str()),
        Some("completed")
    );

    let mut ist = InteractionsStreamState::new(meta, CodecLimits::default(), true);
    let ev1 = consume_interactions_chat_chunk(
        &mut ist,
        &doc(r#"{"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}"#),
    )
    .unwrap();
    assert_eq!(ev1[0].event, "interaction.created");
    let _ = consume_interactions_chat_chunk(
        &mut ist,
        &doc(r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#),
    )
    .unwrap();
    let final_ans = interactions_stream_answer(&ist).unwrap();
    assert_eq!(final_ans.content, "hello");
    let term_ev =
        interactions_stream_terminal(&mut ist, &final_ans.status, final_ans.usage.as_ref(), None);
    let wire = encode_interactions_sse_events(&term_ev);
    assert!(wire.contains("event: interaction.completed\n"));

    let fail_ev = interactions_stream_failure(&mut ist, 429, "slow down");
    assert_eq!(
        fail_ev[0]
            .data
            .get("error")
            .and_then(JsonValue::as_object)
            .and_then(|o| o.get("code")?.as_str()),
        Some("resource_exhausted")
    );
}

#[test]
fn unified_usage_normalization_u64_stringified_cache_and_raw_roundtrip() {
    // Stringified and >2^32 u64 parsing
    assert_eq!(
        parse_usage_u64(&JsonValue::from("5000000000")),
        Some(5_000_000_000)
    );
    assert_eq!(
        parse_usage_u64(&JsonValue::from("18446744073709551615")),
        Some(u64::MAX)
    );
    assert_eq!(
        parse_usage_u64(&JsonValue::from(5_000_000_000u64)),
        Some(5_000_000_000)
    );
    assert_eq!(parse_usage_u64(&JsonValue::from("-1")), None);
    assert_eq!(parse_usage_u64(&JsonValue::from("12.5")), None);

    // Anthropic: fresh_input + cache_read + cache_write = total_input
    let anth = doc(
        r#"{"input_tokens":"5000000000","cache_read_input_tokens":"2000000000","cache_creation_input_tokens":1000000000,"output_tokens":"3000000000","cache_creation":{"ephemeral_1h_input_tokens":400000000},"vendor_meta":{"tier":"pro"}}"#,
    );
    let u_anth = normalize_anthropic_usage(anth.root().as_object()).unwrap();
    assert_eq!(
        u_anth.input_tokens,
        inclusive_input_tokens(5_000_000_000, 2_000_000_000, 1_000_000_000)
    );
    assert_eq!(u_anth.input_tokens, 8_000_000_000);
    assert_eq!(exclusive_input_tokens(&u_anth), 5_000_000_000);
    assert_eq!(u_anth.output_tokens, 3_000_000_000);
    assert_eq!(u_anth.cache_creation_1h_input_tokens, Some(400_000_000));
    assert!(u_anth.raw_usage.is_some());

    // Responses: preserve unknown fields verbatim and strip invalid known-shaped keys on rebuild
    let resp_raw = doc(
        r#"{"input_tokens":"5000000000","output_tokens":20,"total_tokens":"5000000020","subscription":{"used_percent":12},"input_tokens_details":{"cached_tokens":100,"cache_write_tokens":"bad","audio_tokens":7},"output_tokens_details":{"reasoning_tokens":5,"audio_tokens":9}}"#,
    );
    let u_resp = normalize_responses_usage(resp_raw.root().as_object()).unwrap();
    assert_eq!(u_resp.input_tokens, 5_000_000_000);
    assert!(u_resp.raw_usage.is_some());
    let rebuilt = responses_usage_json(Some(&u_resp));
    let robj = rebuilt.as_object().unwrap();
    assert_eq!(
        robj.get("input_tokens").and_then(JsonValue::as_f64),
        Some(5_000_000_000.0)
    );
    assert!(robj.get("subscription").is_some());
    let in_det = robj
        .get("input_tokens_details")
        .and_then(JsonValue::as_object)
        .unwrap();
    assert_eq!(
        in_det.get("audio_tokens").and_then(JsonValue::as_f64),
        Some(7.0)
    );
    assert_eq!(
        in_det.get("cached_tokens").and_then(JsonValue::as_f64),
        Some(100.0)
    );
    assert!(in_det.get("cache_write_tokens").is_none());

    // Metadata-only zero-count preserved; canonical-only zero-count suppressed
    let meta_only = doc(r#"{"subscription":{"used_percent":4}}"#);
    assert!(normalize_usage(UsageWireKind::Responses, meta_only.root().as_object()).is_some());
    let zero_only = doc(r#"{"input_tokens":0,"output_tokens":0}"#);
    assert!(normalize_usage(UsageWireKind::Responses, zero_only.root().as_object()).is_none());

    // Ollama cached <= input guard
    let oll = doc(r#"{"prompt_eval_count":100,"eval_count":25,"prompt_eval_cached_count":150}"#);
    let u_oll = normalize_usage(UsageWireKind::Ollama, oll.root().as_object()).unwrap();
    assert_eq!(u_oll.cached_input_tokens, None);
}

#[test]
fn cgate_r1_regressions_for_client_codecs_and_usage() {
    // P1 #1: Interactions stream invalid tool call at finish must leave interactions_stream_answer None
    let meta = InteractionMeta {
        id: "ocx-int-bad".to_owned(),
        model: "gemini-2.5-pro".to_owned(),
        created: "2027-01-01T00:00:00Z".to_owned(),
        previous_interaction_id: None,
    };
    let mut ist = InteractionsStreamState::new(meta.clone(), CodecLimits::default(), true);
    consume_interactions_chat_chunk(
        &mut ist,
        &doc(r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":"{bad"}}]},"finish_reason":null}]}"#),
    )
    .unwrap();
    assert!(
        consume_interactions_chat_chunk(
            &mut ist,
            &doc(r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#),
        )
        .is_err()
    );
    assert!(interactions_stream_answer(&ist).is_none());

    // P2 #2: Interactions stream enforces max_turn_bytes on retained buffers
    let tiny_limits = CodecLimits {
        max_turn_bytes: 8,
        ..CodecLimits::default()
    };
    let mut bounded = InteractionsStreamState::new(meta, tiny_limits, true);
    assert!(
        consume_interactions_chat_chunk(
            &mut bounded,
            &doc(r#"{"choices":[{"delta":{"content":"0123456789"},"finish_reason":null}]}"#),
        )
        .is_err()
    );

    // P1 #2: reasoning_content: null falls back to reasoning in Gemini and Interactions
    let null_rc = doc(
        r#"{"choices":[{"finish_reason":"stop","message":{"role":"assistant","reasoning_content":null,"reasoning":"plan","content":"ok"}}]}"#,
    );
    let gem_out = chat_to_gemini_response("gemini-2.5-pro", &null_rc).unwrap();
    assert!(
        gem_out
            .to_json_string()
            .contains(r#""text":"plan","thought":true"#)
    );
    let int_ans = chat_completion_answer(&null_rc).unwrap();
    assert_eq!(int_ans.reasoning, "plan");

    // P1 #3: Interactions turn missing content fails 400; Gemini functionResponse.response: null -> "{}"
    assert!(
        interactions_to_chat(&doc(
            r#"{"model":"gemini-2.5-pro","input":[{"role":"user"}]}"#
        ))
        .is_err()
    );
    let null_fr = doc(
        r#"{"contents":[{"role":"model","parts":[{"functionCall":{"id":"f1","name":"fn","args":{}}}]},{"role":"user","parts":[{"functionResponse":{"id":"f1","name":"fn","response":null}}]}]}"#,
    );
    let gem_chat = gemini_to_chat("gemini-2.5-pro", &null_fr, false).unwrap();
    assert!(gem_chat.to_json_string().contains(r#""content":"{}""#));

    // P2 #1: Padding-only base64 "=" is rejected
    let pad_only = doc(
        r#"{"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/png","data":"="}}]}]}"#,
    );
    assert!(gemini_to_chat("gemini-2.5-pro", &pad_only, false).is_err());

    // P1 #4: Non-Responses raw_usage keeps only unknown keys and never leaks provider keys into Responses JSON
    let anth_extra = doc(
        r#"{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":90,"service_tier":"standard"}"#,
    );
    let u_a = normalize_anthropic_usage(anth_extra.root().as_object()).unwrap();
    assert_eq!(u_a.cache_creation_input_tokens, Some(0)); // P1 #6 sibling cache counter
    let rebuilt_a = responses_usage_json(Some(&u_a));
    let ra_obj = rebuilt_a.as_object().unwrap();
    assert!(ra_obj.get("cache_read_input_tokens").is_none());
    assert_eq!(
        ra_obj.get("service_tier").and_then(JsonValue::as_str),
        Some("standard")
    );

    // P1 #5: responses_usage_json clamps total_tokens >= input + output
    let low_total = ocx_wire::Usage {
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: Some(120),
        ..ocx_wire::Usage::default()
    };
    let clamped = responses_usage_json(Some(&low_total));
    assert_eq!(
        clamped
            .as_object()
            .and_then(|o| o.get("total_tokens")?.as_f64()),
        Some(150.0)
    );

    // P1 #6: Anthropic explicit null counter rejected
    let null_in = doc(r#"{"input_tokens":null,"output_tokens":10}"#);
    assert!(normalize_anthropic_usage(null_in.root().as_object()).is_none());
}
