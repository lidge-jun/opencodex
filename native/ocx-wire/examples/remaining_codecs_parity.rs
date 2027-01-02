use std::io::{self, BufRead, Write};

use ocx_wire::{
    CodecLimits, CompactionLoopCheck, CompactionLoopGuard, CompactionOverflowShrinkDecision,
    CompactionRecoveryDecision, CompactionRecoveryEvidence, CompactionRequestKind,
    CompactionResponseStatus, GeminiClientStreamState, InteractionMeta, InteractionsStreamState,
    JsonDoc, JsonObject, JsonValue, OllamaKind, OllamaStreamState, OutboundOpaqueFacts,
    RecoveryClass, RecoveryClassificationInput, Usage, UsageWireKind, build_compact_v1_output,
    chain_interaction_input, chat_completion_answer, chat_to_gemini_response, classify_recovery,
    compaction_item_to_text, consume_gemini_chat_chunk, consume_interactions_chat_chunk,
    consume_ollama_chat_chunk, decide_compaction_overflow_shrink, decide_compaction_recovery,
    decode_compaction_summary, decode_retained_compaction, encode_compaction_summary,
    encode_interactions_sse_events, encode_retained_compaction, expand_retained_compaction_input,
    extract_compact_user_messages, frame_compaction_history, gemini_stream_terminal,
    gemini_to_chat, interaction_resource, interactions_stream_answer, interactions_stream_failure,
    interactions_stream_terminal, interactions_to_chat,
    is_anthropic_thinking_signature_binding_rejection, is_definite_context_overflow,
    is_self_identified_opaque_blob_rejection, is_throughput_limit_text, normalize_usage,
    ollama_buffered_response, ollama_stream_terminal, ollama_to_chat,
    outbound_opaque_facts_from_str, responses_usage_json, should_attempt_opaque_blob_recovery,
    strip_encrypted_parts_for_recovery, validate_compaction_v2_output,
};

fn obj(entries: impl IntoIterator<Item = (&'static str, JsonValue)>) -> JsonObject {
    let mut o = JsonObject::new();
    for (k, v) in entries {
        o.set(k, v);
    }
    o
}

fn usage_to_json(u: &Usage) -> JsonValue {
    let mut o = obj([
        ("inputTokens", JsonValue::from(u.input_tokens)),
        ("outputTokens", JsonValue::from(u.output_tokens)),
    ]);
    if let Some(v) = u.total_tokens {
        o.set("totalTokens", JsonValue::from(v));
    }
    if let Some(v) = u.cached_input_tokens {
        o.set("cachedInputTokens", JsonValue::from(v));
    }
    if let Some(v) = u.cache_read_input_tokens {
        o.set("cacheReadInputTokens", JsonValue::from(v));
    }
    if let Some(v) = u.cache_creation_input_tokens {
        o.set("cacheCreationInputTokens", JsonValue::from(v));
    }
    if let Some(v) = u.cache_creation_1h_input_tokens {
        o.set("cacheCreation1hInputTokens", JsonValue::from(v));
    }
    if let Some(v) = u.reasoning_output_tokens {
        o.set("reasoningOutputTokens", JsonValue::from(v));
    }
    if let Some(raw) = &u.raw_usage {
        o.set("rawUsage", JsonValue::Object(raw.clone()));
    }
    JsonValue::Object(o)
}

fn parse_ollama_kind(s: &str) -> Result<OllamaKind, String> {
    match s {
        "chat" => Ok(OllamaKind::Chat),
        "generate" => Ok(OllamaKind::Generate),
        _ => Err(format!("unknown ollama kind: {s}")),
    }
}

fn parse_usage_kind(s: &str) -> Result<UsageWireKind, String> {
    match s {
        "responses" => Ok(UsageWireKind::Responses),
        "chat" => Ok(UsageWireKind::Chat),
        "anthropic" => Ok(UsageWireKind::Anthropic),
        "gemini" => Ok(UsageWireKind::Gemini),
        "ollama" => Ok(UsageWireKind::Ollama),
        _ => Err(format!("unknown usage kind: {s}")),
    }
}

fn parse_recovery_evidence(raw: &JsonObject) -> CompactionRecoveryEvidence {
    let kind = match raw
        .get("requestKind")
        .and_then(JsonValue::as_str)
        .unwrap_or("")
    {
        "compaction-v1" => CompactionRequestKind::CompactionV1,
        "compaction-v2" => CompactionRequestKind::CompactionV2,
        _ => CompactionRequestKind::Ordinary,
    };
    let status = match raw
        .get("responseStatus")
        .and_then(JsonValue::as_str)
        .unwrap_or("")
    {
        "completed" => CompactionResponseStatus::Completed,
        "failed" => CompactionResponseStatus::Failed,
        "incomplete" => CompactionResponseStatus::Incomplete,
        _ => CompactionResponseStatus::Unknown,
    };
    CompactionRecoveryEvidence {
        request_kind: kind,
        recovery_attempts: raw
            .get("recoveryAttempts")
            .and_then(JsonValue::as_f64)
            .unwrap_or(0.0) as u32,
        cancelled: raw
            .get("cancelled")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        non_replayable: raw
            .get("nonReplayable")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        partial_output: raw
            .get("partialOutput")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        tool_effects: raw
            .get("toolEffects")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        remaining_sends: raw
            .get("remainingSends")
            .and_then(JsonValue::as_f64)
            .unwrap_or(0.0) as u32,
        original_model: raw
            .get("originalModel")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_owned(),
        fallback_model: raw
            .get("fallbackModel")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_owned(),
        provider: raw
            .get("provider")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_owned(),
        http_status: raw
            .get("httpStatus")
            .and_then(JsonValue::as_f64)
            .map(|n| n as u16),
        response_status: status,
        error_code: raw
            .get("errorCode")
            .and_then(JsonValue::as_str)
            .map(str::to_owned),
        error_type: raw
            .get("errorType")
            .and_then(JsonValue::as_str)
            .map(str::to_owned),
        authentication_denied: raw
            .get("authenticationDenied")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        policy_denied: raw
            .get("policyDenied")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        budget_denied: raw
            .get("budgetDenied")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        refusal: raw
            .get("refusal")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        upstream_failure: raw
            .get("upstreamFailure")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
    }
}

fn handle_command(line: &str) -> Result<String, String> {
    let parts: Vec<&str> = line.split('\t').collect();
    let cmd = *parts.first().ok_or("empty command")?;
    match cmd {
        "OLLAMA_TO_CHAT" => {
            let kind = parse_ollama_kind(parts.get(1).copied().unwrap_or(""))?;
            let input = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            match ollama_to_chat(kind, &input) {
                Ok(out) => Ok(out.to_json_string()),
                Err(e) => Ok(JsonValue::Object(obj([
                    ("error", JsonValue::from(e.to_string())),
                    ("code", JsonValue::from(e.code().unwrap_or(""))),
                ]))
                .to_json_string()),
            }
        }
        "OLLAMA_BUFFERED" => {
            let kind = parse_ollama_kind(parts.get(1).copied().unwrap_or(""))?;
            let model = parts.get(2).copied().unwrap_or("");
            let created = parts.get(3).copied().unwrap_or("");
            let chat = JsonDoc::parse_str(parts.get(4).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            Ok(ollama_buffered_response(kind, model, &chat, created).to_json_string())
        }
        "OLLAMA_STREAM" => {
            let kind = parse_ollama_kind(parts.get(1).copied().unwrap_or(""))?;
            let model = parts.get(2).copied().unwrap_or("");
            let created = parts.get(3).copied().unwrap_or("");
            let chunks_doc = JsonDoc::parse_str(parts.get(4).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let mut st = OllamaStreamState::new(kind, model, created);
            let mut out = Vec::new();
            for c in chunks_doc.root().as_array().ok_or("chunks not array")? {
                let d = JsonDoc::from_value(c.clone());
                match consume_ollama_chat_chunk(&mut st, &d) {
                    Ok(recs) => out.extend(recs.into_iter().map(|r| r.root().clone())),
                    Err(e) => {
                        return Ok(JsonValue::Object(obj([(
                            "error",
                            JsonValue::from(e.to_string()),
                        )]))
                        .to_json_string());
                    }
                }
            }
            out.push(ollama_stream_terminal(&st).root().clone());
            Ok(JsonValue::Array(out).to_json_string())
        }
        "GEMINI_TO_CHAT" => {
            let model = parts.get(1).copied().unwrap_or("");
            let stream = parts.get(2).copied().unwrap_or("false") == "true";
            let input = JsonDoc::parse_str(parts.get(3).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            match gemini_to_chat(model, &input, stream) {
                Ok(out) => Ok(out.to_json_string()),
                Err(e) => Ok(JsonValue::Object(obj([
                    ("error", JsonValue::from(e.to_string())),
                    ("code", JsonValue::from(e.code().unwrap_or(""))),
                ]))
                .to_json_string()),
            }
        }
        "GEMINI_BUFFERED" => {
            let model = parts.get(1).copied().unwrap_or("");
            let chat = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            match chat_to_gemini_response(model, &chat) {
                Ok(out) => Ok(out.to_json_string()),
                Err(e) => Ok(
                    JsonValue::Object(obj([("error", JsonValue::from(e.to_string()))]))
                        .to_json_string(),
                ),
            }
        }
        "GEMINI_STREAM" => {
            let model = parts.get(1).copied().unwrap_or("");
            let chunks_doc = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let mut st = GeminiClientStreamState::new(model, CodecLimits::default());
            let mut out = Vec::new();
            for c in chunks_doc.root().as_array().ok_or("chunks not array")? {
                let d = JsonDoc::from_value(c.clone());
                match consume_gemini_chat_chunk(&mut st, &d) {
                    Ok(recs) => out.extend(recs.into_iter().map(|r| r.root().clone())),
                    Err(e) => {
                        return Ok(JsonValue::Object(obj([(
                            "error",
                            JsonValue::from(e.to_string()),
                        )]))
                        .to_json_string());
                    }
                }
            }
            if let Some(term) = gemini_stream_terminal(&st) {
                out.push(term.root().clone());
            }
            Ok(JsonValue::Array(out).to_json_string())
        }
        "INTERACTIONS_TO_CHAT" => {
            let input = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            match interactions_to_chat(&input) {
                Ok(plan) => {
                    let mut out = obj([
                        ("model", JsonValue::from(plan.model)),
                        ("stream", JsonValue::Bool(plan.stream)),
                        ("store", JsonValue::Bool(plan.store)),
                        (
                            "unmatchedResultIds",
                            JsonValue::Array(
                                plan.unmatched_result_ids
                                    .into_iter()
                                    .map(JsonValue::from)
                                    .collect(),
                            ),
                        ),
                        ("systemMessages", JsonValue::Array(plan.system_messages)),
                        ("inputMessages", JsonValue::Array(plan.input_messages)),
                        ("inputSteps", JsonValue::Array(plan.input_steps)),
                        ("chat", JsonValue::Object(plan.chat)),
                    ]);
                    if let Some(prev) = plan.previous_interaction_id {
                        out.set("previousInteractionId", JsonValue::from(prev));
                    }
                    Ok(JsonValue::Object(out).to_json_string())
                }
                Err(e) => Ok(JsonValue::Object(obj([
                    ("error", JsonValue::from(e.to_string())),
                    ("code", JsonValue::from(e.code().unwrap_or(""))),
                ]))
                .to_json_string()),
            }
        }
        "INTERACTIONS_CHAIN" => {
            let hist_doc = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let req_doc = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let plan = interactions_to_chat(&req_doc).map_err(|e| e.to_string())?;
            match chain_interaction_input(hist_doc.root().as_array().ok_or("history")?, &plan) {
                Some(msgs) => Ok(JsonValue::Array(msgs).to_json_string()),
                None => Ok("null".to_owned()),
            }
        }
        "INTERACTIONS_BUFFERED" => {
            let meta_doc = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let m = meta_doc.root().as_object().ok_or("meta")?;
            let meta = InteractionMeta {
                id: m
                    .get("id")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                model: m
                    .get("model")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                created: m
                    .get("created")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                previous_interaction_id: m
                    .get("previousInteractionId")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned),
            };
            let chat = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            match chat_completion_answer(&chat) {
                Ok(ans) => Ok(interaction_resource(&meta, &ans, None).to_json_string()),
                Err(e) => Ok(
                    JsonValue::Object(obj([("error", JsonValue::from(e.to_string()))]))
                        .to_json_string(),
                ),
            }
        }
        "INTERACTIONS_STREAM" => {
            let meta_doc = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let m = meta_doc.root().as_object().ok_or("meta")?;
            let meta = InteractionMeta {
                id: m
                    .get("id")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                model: m
                    .get("model")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                created: m
                    .get("created")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                previous_interaction_id: m
                    .get("previousInteractionId")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned),
            };
            let chunks_doc = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let mut st = InteractionsStreamState::new(meta, CodecLimits::default(), true);
            let mut events = Vec::new();
            for c in chunks_doc.root().as_array().ok_or("chunks")? {
                let d = JsonDoc::from_value(c.clone());
                match consume_interactions_chat_chunk(&mut st, &d) {
                    Ok(ev) => events.extend(ev),
                    Err(e) => {
                        let fail_ev = interactions_stream_failure(&mut st, 502, &e.to_string());
                        events.extend(fail_ev);
                        return Ok(JsonValue::from(encode_interactions_sse_events(&events))
                            .to_json_string());
                    }
                }
            }
            if let Some(ans) = interactions_stream_answer(&st) {
                let term =
                    interactions_stream_terminal(&mut st, &ans.status, ans.usage.as_ref(), None);
                events.extend(term);
            }
            Ok(JsonValue::from(encode_interactions_sse_events(&events)).to_json_string())
        }
        "USAGE_NORMALIZE" => {
            let kind = parse_usage_kind(parts.get(1).copied().unwrap_or(""))?;
            let raw = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            match normalize_usage(kind, raw.root().as_object()) {
                Some(u) => Ok(usage_to_json(&u).to_json_string()),
                None => Ok("null".to_owned()),
            }
        }
        "USAGE_RESPONSES_JSON" => {
            let raw = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let u = normalize_usage(UsageWireKind::Responses, raw.root().as_object());
            Ok(responses_usage_json(u.as_ref()).to_json_string())
        }
        "RECOVERY_OPAQUE" => {
            let body = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let text = body.root().as_str().ok_or("expected string")?;
            Ok(JsonValue::Bool(is_self_identified_opaque_blob_rejection(text)).to_json_string())
        }
        "RECOVERY_SHOULD_OPAQUE" => {
            let cfg = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let o = cfg.root().as_object().ok_or("expected object")?;
            let status = o.get("status").and_then(JsonValue::as_f64).unwrap_or(0.0) as u16;
            let adapter = o
                .get("adapterName")
                .and_then(JsonValue::as_str)
                .unwrap_or("");
            let outbound = o.get("outboundBody").and_then(JsonValue::as_str);
            let error_body = o.get("errorBody").and_then(JsonValue::as_str).unwrap_or("");
            let already = o
                .get("alreadyAttempted")
                .and_then(JsonValue::as_bool)
                .unwrap_or(false);
            let facts = outbound_opaque_facts_from_str(outbound);
            Ok(JsonValue::Bool(should_attempt_opaque_blob_recovery(
                status, adapter, facts, error_body, already,
            ))
            .to_json_string())
        }
        "RECOVERY_THINKING" => {
            let msg = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let text = msg.root().as_str().ok_or("expected string")?;
            Ok(
                JsonValue::Bool(is_anthropic_thinking_signature_binding_rejection(text))
                    .to_json_string(),
            )
        }
        "RECOVERY_OVERFLOW" => {
            let status: u16 = parts
                .get(1)
                .copied()
                .unwrap_or("0")
                .parse()
                .map_err(|_| "bad status")?;
            let msg = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let text = msg.root().as_str().ok_or("expected string")?;
            Ok(JsonValue::Object(obj([
                (
                    "overflow",
                    JsonValue::Bool(is_definite_context_overflow(status, text)),
                ),
                (
                    "throughput",
                    JsonValue::Bool(is_throughput_limit_text(text)),
                ),
            ]))
            .to_json_string())
        }
        "RECOVERY_CLASSIFY" => {
            let cfg = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let o = cfg.root().as_object().ok_or("expected object")?;
            let outbound_facts = match o.get("outboundBody").and_then(JsonValue::as_str) {
                Some(s) => outbound_opaque_facts_from_str(Some(s)),
                None => OutboundOpaqueFacts::default(),
            };
            let input = RecoveryClassificationInput {
                status: o.get("status").and_then(JsonValue::as_f64).unwrap_or(0.0) as u16,
                adapter_name: o
                    .get("adapterName")
                    .and_then(JsonValue::as_str)
                    .unwrap_or(""),
                error_body: o.get("errorBody").and_then(JsonValue::as_str).unwrap_or(""),
                error_code: o.get("errorCode").and_then(JsonValue::as_str),
                outbound_facts,
                carries_thinking_replay: o
                    .get("carriesThinkingReplay")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
                strip_reasoning_encrypted_content: o
                    .get("stripReasoning")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
                already_attempted: o
                    .get("alreadyAttempted")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
                output_emitted: o
                    .get("outputEmitted")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
                non_replayable: o
                    .get("nonReplayable")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
                explicit_veto: o
                    .get("explicitVeto")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false),
            };
            let res = match classify_recovery(&input) {
                None => JsonValue::Null,
                Some(RecoveryClass::OpaqueBlob) => JsonValue::from("opaque_blob"),
                Some(RecoveryClass::AnthropicThinkingSignature) => {
                    JsonValue::from("anthropic_thinking_signature")
                }
                Some(RecoveryClass::ContextOverflow) => JsonValue::from("context_overflow"),
            };
            Ok(res.to_json_string())
        }
        "RECOVERY_STRIP" => {
            let body = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            Ok(strip_encrypted_parts_for_recovery(&body).to_json_string())
        }
        "COMPACT_OCX1" => {
            let s = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let text = s.root().as_str().ok_or("expected string")?;
            let enc = encode_compaction_summary(text);
            let dec = decode_compaction_summary(&enc);
            let rendered = compaction_item_to_text(Some(&enc));
            Ok(JsonValue::Object(obj([
                ("encoded", JsonValue::from(enc)),
                (
                    "decoded",
                    dec.map(JsonValue::from).unwrap_or(JsonValue::Null),
                ),
                ("rendered", JsonValue::from(rendered)),
            ]))
            .to_json_string())
        }
        "COMPACT_OCX2" => {
            let raw = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let o = raw.root().as_object().ok_or("expected object")?;
            let summary = o.get("summary").and_then(JsonValue::as_str).unwrap_or("");
            let reasoning: Vec<String> = o
                .get("reasoning")
                .and_then(JsonValue::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            let enc = encode_retained_compaction(summary, &reasoning);
            let dec = decode_retained_compaction(&enc).ok_or("decode failed")?;
            Ok(JsonValue::Object(obj([
                ("encoded", JsonValue::from(enc)),
                ("version", JsonValue::from(dec.version)),
                ("summary", JsonValue::from(dec.summary)),
                (
                    "reasoning",
                    JsonValue::Array(dec.reasoning.into_iter().map(JsonValue::from).collect()),
                ),
            ]))
            .to_json_string())
        }
        "COMPACT_EXPAND" => {
            let raw = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let arr = raw.root().as_array().ok_or("expected array")?;
            match expand_retained_compaction_input(arr) {
                Ok(out) => Ok(JsonValue::Array(out).to_json_string()),
                Err(e) => Ok(
                    JsonValue::Object(obj([("error", JsonValue::from(e.to_string()))]))
                        .to_json_string(),
                ),
            }
        }
        "COMPACT_V1_OUTPUT" => {
            let raw = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let o = raw.root().as_object().ok_or("expected object")?;
            let input = o
                .get("input")
                .and_then(JsonValue::as_array)
                .ok_or("input")?;
            let summary = o.get("summary").and_then(JsonValue::as_str).unwrap_or("");
            let msgs = extract_compact_user_messages(input);
            Ok(JsonValue::Array(build_compact_v1_output(&msgs, summary)).to_json_string())
        }
        "COMPACT_FRAME" => {
            let raw = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            Ok(frame_compaction_history(&raw).to_json_string())
        }
        "COMPACT_VALIDATE_V2" => {
            let raw = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            match validate_compaction_v2_output(&raw) {
                Ok(ocx_wire::CompactionV2Output::NativeOpaque { encrypted_content }) => {
                    Ok(JsonValue::Object(obj([
                        ("kind", JsonValue::from("native")),
                        ("encrypted_content", JsonValue::from(encrypted_content)),
                    ]))
                    .to_json_string())
                }
                Ok(ocx_wire::CompactionV2Output::RoutedSummary {
                    encrypted_content,
                    decoded_summary,
                }) => Ok(JsonValue::Object(obj([
                    ("kind", JsonValue::from("routed")),
                    ("encrypted_content", JsonValue::from(encrypted_content)),
                    ("decoded_summary", JsonValue::from(decoded_summary)),
                ]))
                .to_json_string()),
                Err(e) => Ok(
                    JsonValue::Object(obj([("error", JsonValue::from(e.to_string()))]))
                        .to_json_string(),
                ),
            }
        }
        "COMPACT_LOOP_GUARD" => {
            let raw = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let mut guard = CompactionLoopGuard::new();
            let mut results = Vec::new();
            for step in raw.root().as_array().ok_or("steps")? {
                let s = step.as_object().ok_or("step")?;
                let d = guard.check(CompactionLoopCheck {
                    lane: s.get("lane").and_then(JsonValue::as_str).unwrap_or(""),
                    task: s.get("task").and_then(JsonValue::as_str).unwrap_or(""),
                    turn: s.get("turn").and_then(JsonValue::as_str),
                    compact: s
                        .get("compact")
                        .and_then(JsonValue::as_bool)
                        .unwrap_or(false),
                    manual: s
                        .get("manual")
                        .and_then(JsonValue::as_bool)
                        .unwrap_or(false),
                    limit: s.get("limit").and_then(JsonValue::as_f64).unwrap_or(3.0) as u32,
                    now_ms: s.get("now").and_then(JsonValue::as_f64).unwrap_or(0.0) as u64,
                });
                if s.get("accept")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false)
                    && let Some(tok) = d.accept_token
                {
                    guard.record_accepted(tok);
                }
                results.push(JsonValue::Bool(d.blocked));
            }
            Ok(JsonValue::Array(results).to_json_string())
        }
        "COMPACT_RECOVERY_POLICY" => {
            let cfg = JsonDoc::parse_str(parts.get(1).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let ev_doc = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let ev = parse_recovery_evidence(ev_doc.root().as_object().ok_or("evidence")?);
            let dec = decide_compaction_recovery(cfg.root().as_object(), &ev);
            let out = match dec {
                CompactionRecoveryDecision::Recover { model, reason } => obj([
                    ("recover", JsonValue::Bool(true)),
                    ("model", JsonValue::from(model)),
                    ("reason", JsonValue::from(reason)),
                ]),
                CompactionRecoveryDecision::Deny { reason } => obj([
                    ("recover", JsonValue::Bool(false)),
                    ("reason", JsonValue::from(reason)),
                ]),
            };
            Ok(JsonValue::Object(out).to_json_string())
        }
        "COMPACT_OVERFLOW_SHRINK" => {
            let enabled = parts.get(1).copied().unwrap_or("false") == "true";
            let ev_doc = JsonDoc::parse_str(parts.get(2).copied().unwrap_or(""))
                .map_err(|e| e.to_string())?;
            let ev = parse_recovery_evidence(ev_doc.root().as_object().ok_or("evidence")?);
            let dec = decide_compaction_overflow_shrink(enabled, &ev);
            let out = match dec {
                CompactionOverflowShrinkDecision::Shrink { reason } => obj([
                    ("shrink", JsonValue::Bool(true)),
                    ("reason", JsonValue::from(reason)),
                ]),
                CompactionOverflowShrinkDecision::Deny { reason } => obj([
                    ("shrink", JsonValue::Bool(false)),
                    ("reason", JsonValue::from(reason)),
                ]),
            };
            Ok(JsonValue::Object(out).to_json_string())
        }
        _ => Err(format!("unknown command: {cmd}")),
    }
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => {
                let _ = writeln!(out, "ERR\t{e}");
                break;
            }
        };
        if line.is_empty() {
            continue;
        }
        match handle_command(&line) {
            Ok(res) => {
                let _ = writeln!(out, "OK\t{res}");
            }
            Err(err) => {
                let _ = writeln!(out, "ERR\t{err}");
            }
        }
    }
}
