//! Differential parity driver for envelopes (`ocxr1:`, `ocx1:`, `ocx2:`) and Responses passthrough stages.
#![forbid(unsafe_code)]

use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use ocx_wire::{
    EffortAction, JsString, JsonDoc, JsonObject, JsonValue, NativeReasoning, PipelineConfig,
    PipelineOutcome, ReasoningEnvelope, ReasoningWireFormat, TierDecision,
    base64_decode_bun_tolerant_js, compaction_item_to_text, decode_compaction_summary,
    decode_reasoning_envelope, decode_retained_compaction, encode_compaction_summary,
    encode_reasoning_envelope, encode_retained_compaction_js, expand_retained_compaction_input,
    is_future_reasoning_envelope, is_future_retained_compaction, run_passthrough_pipeline,
};

fn main() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            return ExitCode::FAILURE;
        };
        if line.is_empty() {
            continue;
        }
        let response = handle_command(&line);
        if writeln!(out, "{response}").is_err() {
            return ExitCode::FAILURE;
        }
    }
    if out.flush().is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0F) as usize] as char);
    }
    out
}

fn parse_js_string_arg(raw: &str) -> Result<JsString, String> {
    let doc = JsonDoc::parse_str(raw).map_err(|e| e.to_string())?;
    doc.root()
        .as_js_str()
        .cloned()
        .ok_or_else(|| "expected JSON string".to_owned())
}

fn handle_command(line: &str) -> String {
    let mut parts = line.split('\t');
    let Some(cmd) = parts.next() else {
        return "ERR\tempty command".to_owned();
    };
    match cmd {
        "B64_DEC" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match parse_js_string_arg(arg) {
                Ok(s) => format!("OK\t{}", hex_encode(&base64_decode_bun_tolerant_js(&s))),
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCXR1_ENC" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match parse_reasoning_envelope_input(arg) {
                Ok(env) => format!(
                    "OK\t{}",
                    JsonValue::from(encode_reasoning_envelope(&env)).to_json_string()
                ),
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCXR1_DEC" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match parse_js_string_arg(arg) {
                Ok(s) => match decode_reasoning_envelope(&s.to_string_lossy()) {
                    Some(env) => format!(
                        "OK\t{}",
                        JsonValue::Object(env.to_json_object()).to_json_string()
                    ),
                    None => "OK\tnull".to_owned(),
                },
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCXR1_FUTURE" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match parse_js_string_arg(arg) {
                Ok(s) => format!("OK\t{}", is_future_reasoning_envelope(&s.to_string_lossy())),
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCX1_ENC" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match parse_js_string_arg(arg) {
                Ok(s) => format!(
                    "OK\t{}",
                    JsonValue::from(encode_compaction_summary(&s.to_string_lossy()))
                        .to_json_string()
                ),
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCX1_DEC" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match parse_js_string_arg(arg) {
                Ok(s) => match decode_compaction_summary(&s.to_string_lossy()) {
                    Some(text) => format!("OK\t{}", JsonValue::from(text).to_json_string()),
                    None => "OK\tnull".to_owned(),
                },
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCX1_TEXT" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match JsonDoc::parse_str(arg) {
                Ok(doc) => {
                    let s = doc.root().as_str();
                    format!(
                        "OK\t{}",
                        JsonValue::from(compaction_item_to_text(s)).to_json_string()
                    )
                }
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCX2_ENC" => {
            let (Some(sum_arg), Some(reas_arg)) = (parts.next(), parts.next()) else {
                return "ERR\tmissing args".to_owned();
            };
            let Ok(summary) = parse_js_string_arg(sum_arg) else {
                return "ERR\tinvalid summary".to_owned();
            };
            let Ok(r_doc) = JsonDoc::parse_str(reas_arg) else {
                return "ERR\tinvalid reasoning".to_owned();
            };
            let Some(arr) = r_doc.root().as_array() else {
                return "ERR\treasoning not array".to_owned();
            };
            let reasoning: Vec<JsString> =
                arr.iter().filter_map(|v| v.as_js_str().cloned()).collect();
            format!(
                "OK\t{}",
                JsonValue::from(encode_retained_compaction_js(&summary, &reasoning))
                    .to_json_string()
            )
        }
        "OCX2_DEC" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match parse_js_string_arg(arg) {
                Ok(s) => match decode_retained_compaction(&s.to_string_lossy()) {
                    Some(rc) => {
                        let mut obj = JsonObject::new();
                        obj.set("version", JsonValue::Number(rc.version as f64));
                        obj.set("summary", JsonValue::String(rc.summary));
                        obj.set(
                            "reasoning",
                            JsonValue::Array(
                                rc.reasoning.into_iter().map(JsonValue::String).collect(),
                            ),
                        );
                        format!("OK\t{}", JsonValue::Object(obj).to_json_string())
                    }
                    None => "OK\tnull".to_owned(),
                },
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCX2_FUTURE" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            match parse_js_string_arg(arg) {
                Ok(s) => format!(
                    "OK\t{}",
                    is_future_retained_compaction(&s.to_string_lossy())
                ),
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "OCX2_EXPAND" => {
            let Some(arg) = parts.next() else {
                return "ERR\tmissing arg".to_owned();
            };
            let Ok(doc) = JsonDoc::parse_str(arg) else {
                return "ERR\tinvalid json".to_owned();
            };
            let Some(arr) = doc.root().as_array() else {
                return "ERR\texpected array".to_owned();
            };
            match expand_retained_compaction_input(arr) {
                Ok(Some(expanded)) => {
                    format!("OK\t{}", JsonValue::Array(expanded).to_json_string())
                }
                Ok(None) => format!("OK\t{}", doc.to_json_string()),
                Err(e) => format!("ERR\t{e}"),
            }
        }
        "PIPELINE" => {
            let (Some(cfg_raw), Some(body_raw)) = (parts.next(), parts.next()) else {
                return "ERR\tmissing pipeline args".to_owned();
            };
            let cfg_doc = match JsonDoc::parse_str(cfg_raw) {
                Ok(d) => d,
                Err(e) => return format!("ERR\tcfg parse: {e}"),
            };
            let Some(cfg_obj) = cfg_doc.root().as_object() else {
                return "ERR\tcfg must be object".to_owned();
            };
            let cfg = parse_pipeline_config(cfg_obj);
            let mut body_doc = match JsonDoc::parse_str(body_raw) {
                Ok(d) => d,
                Err(e) => return format!("ERR\tbody parse: {e}"),
            };
            match run_passthrough_pipeline(&mut body_doc, &cfg) {
                PipelineOutcome::Applied(_) => format!("APPLIED\t{}", body_doc.to_json_string()),
                PipelineOutcome::Blocked(b) => format!("BLOCKED\t{}\t{}", b.stage, b.reason),
                PipelineOutcome::Error(e) => format!("ERR\t{e}"),
            }
        }
        other => format!("ERR\tunknown command: {other}"),
    }
}

fn parse_reasoning_envelope_input(raw: &str) -> Result<ReasoningEnvelope, String> {
    let doc = JsonDoc::parse_str(raw).map_err(|e| e.to_string())?;
    let obj = doc
        .root()
        .as_object()
        .ok_or_else(|| "expected object".to_owned())?;
    let mut env = ReasoningEnvelope::default();
    if let Some(s) = obj.get("sig").and_then(JsonValue::as_js_str) {
        env.sig = Some(s.clone());
    }
    if let Some(s) = obj.get("aft").and_then(JsonValue::as_js_str) {
        env.aft = Some(s.clone());
    }
    if let Some(s) = obj.get("upd").and_then(JsonValue::as_js_str) {
        env.upd = Some(s.clone());
    }
    if let Some(arr) = obj.get("red").and_then(JsonValue::as_array) {
        env.red = Some(arr.iter().filter_map(|v| v.as_js_str().cloned()).collect());
    }
    if let Some(s) = obj.get("txt").and_then(JsonValue::as_js_str) {
        env.txt = Some(s.clone());
    }
    if obj.get("rawSummary") == Some(&JsonValue::Bool(true)) {
        env.raw_summary = true;
    }
    if let Some(s) = obj.get("krc").and_then(JsonValue::as_js_str) {
        env.krc = Some(s.clone());
    }
    if let Some(nat) = obj.get("nat").and_then(JsonValue::as_object)
        && let (Some(enc), Some(model), Some(tag)) = (
            nat.get("enc").and_then(JsonValue::as_js_str),
            nat.get("model").and_then(JsonValue::as_js_str),
            nat.get("tag").and_then(JsonValue::as_js_str),
        )
    {
        env.nat = Some(NativeReasoning {
            enc: enc.clone(),
            model: model.clone(),
            tag: tag.clone(),
            id: nat.get("id").and_then(JsonValue::as_js_str).cloned(),
        });
    }
    Ok(env)
}

fn parse_pipeline_config(o: &JsonObject) -> PipelineConfig {
    let b = |k: &str| o.get(k).and_then(JsonValue::as_bool).unwrap_or(false);
    let ob = |k: &str| o.get(k).and_then(JsonValue::as_bool);
    let s = |k: &str| {
        o.get(k)
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_owned()
    };
    let os = |k: &str| o.get(k).and_then(JsonValue::as_str).map(str::to_owned);
    let slist = |k: &str| {
        o.get(k)
            .and_then(JsonValue::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(JsonValue::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    let tier_decision = o
        .get("tier_decision")
        .and_then(JsonValue::as_object)
        .and_then(|td| match td.get("kind").and_then(JsonValue::as_str) {
            Some("set") => Some(TierDecision::Set(
                td.get("value")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
            )),
            Some("strip") => Some(TierDecision::Strip),
            Some("forward-caller") => Some(TierDecision::ForwardCaller),
            _ => None,
        });
    let reasoning_effort_action = o
        .get("reasoning_effort_action")
        .and_then(JsonValue::as_object)
        .and_then(|ea| match ea.get("kind").and_then(JsonValue::as_str) {
            Some("keep") => Some(EffortAction::Keep),
            Some("omit") => Some(EffortAction::OmitEffort),
            Some("set") => Some(EffortAction::Set(
                ea.get("value")
                    .and_then(JsonValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
            )),
            _ => None,
        });
    PipelineConfig {
        url: s("url"),
        base_url: s("base_url"),
        model_id: s("model_id"),
        forward: b("forward"),
        is_canonical_forward: b("is_canonical_forward"),
        is_openai_operated: b("is_openai_operated"),
        is_official_openai_responses: b("is_official_openai_responses"),
        is_xai_destination: b("is_xai_destination"),
        is_xai_schema_target: b("is_xai_schema_target"),
        is_meta_ai_destination: b("is_meta_ai_destination"),
        is_azure_responses: b("is_azure_responses"),
        is_opencode_go_responses: b("is_opencode_go_responses"),
        is_github_copilot: b("is_github_copilot"),
        stateless: b("stateless"),
        previous_response_id_present: b("previous_response_id_present"),
        previous_response_input_expanded: b("previous_response_input_expanded"),
        replay_prefix_len: o
            .get("replay_prefix_len")
            .and_then(JsonValue::as_f64)
            .map(|n| n as usize),
        anthropic_inbound: b("anthropic_inbound"),
        chat_inbound: b("chat_inbound"),
        chat_completions_input: b("chat_completions_input"),
        compaction_request: b("compaction_request"),
        portable_compaction: b("portable_compaction"),
        supports_native_compaction_trigger: b("supports_native_compaction_trigger"),
        routed_compaction_prompt: os("routed_compaction_prompt"),
        responses_lite: ob("responses_lite"),
        project_responses_lite_hosted_search_history: b(
            "project_responses_lite_hosted_search_history",
        ),
        compaction_history_max_tokens: o
            .get("compaction_history_max_tokens")
            .and_then(JsonValue::as_f64)
            .map(|n| n as usize),
        tier_decision,
        reasoning_effort_action,
        persistent_mode_texts: o
            .get("persistent_mode_texts")
            .and_then(JsonValue::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(JsonValue::as_str)
                    .map(str::to_owned)
                    .collect()
            }),
        persistent_history_clamp: os("persistent_history_clamp"),
        annotate_empty_tool_outputs: b("annotate_empty_tool_outputs"),
        requires_paired_tool_results: b("requires_paired_tool_results"),
        requires_adjacent_tool_results: b("requires_adjacent_tool_results"),
        drop_responses_reasoning_items: b("drop_responses_reasoning_items"),
        preserve_responses_reasoning_content: b("preserve_responses_reasoning_content"),
        preserve_responses_message_metadata: b("preserve_responses_message_metadata"),
        preserve_responses_input_item_ids: b("preserve_responses_input_item_ids"),
        no_stop_model: b("no_stop_model"),
        no_penalty_model: b("no_penalty_model"),
        has_configured_hosted_tools: b("has_configured_hosted_tools"),
        catalog_supports_reasoning_summaries: ob("catalog_supports_reasoning_summaries"),
        model_supports_reasoning_summaries: ob("model_supports_reasoning_summaries"),
        model_supports_verbosity: ob("model_supports_verbosity"),
        model_reasoning_summary_delivery: os("model_reasoning_summary_delivery"),
        web_search_bridge_enabled: b("web_search_bridge_enabled"),
        supports_responses_custom_tools: ob("supports_responses_custom_tools"),
        plaintext_v2_agent_messages: b("plaintext_v2_agent_messages"),
        supports_plaintext_v2_agent_messages: b("supports_plaintext_v2_agent_messages"),
        ark_kimi_model: b("ark_kimi_model"),
        supports_openai_web_search_tool_fields: ob("supports_openai_web_search_tool_fields"),
        promote_additional_tools: b("promote_additional_tools"),
        destination_decodes_native_compaction_blob: b("destination_decodes_native_compaction_blob"),
        strip_reasoning_encrypted_content: b("strip_reasoning_encrypted_content"),
        strip_native_compaction_encrypted_content: b("strip_native_compaction_encrypted_content"),
        drop_foreign_reasoning_item_ids: b("drop_foreign_reasoning_item_ids"),
        unsupported_hosted_tools: slist("unsupported_hosted_tools"),
        unsupported_hosted_tools_with_client_tools: slist(
            "unsupported_hosted_tools_with_client_tools",
        ),
        model_suffix_bracket_strip: b("model_suffix_bracket_strip"),
        codex_account_override_non_main_pool: b("codex_account_override_non_main_pool"),
        reasoning_wire_format: match o.get("reasoning_wire_format").and_then(JsonValue::as_str) {
            Some("gateway-object") => ReasoningWireFormat::GatewayObject,
            _ => ReasoningWireFormat::Standard,
        },
        model_cap_responses_output_encrypted_content: ob(
            "model_cap_responses_output_encrypted_content",
        ),
        model_cap_responses_web_search_content_types: ob(
            "model_cap_responses_web_search_content_types",
        ),
        original_tool_choice: o.get("original_tool_choice").cloned(),
    }
}
