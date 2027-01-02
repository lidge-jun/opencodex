use crate::codecs::common::{
    CodecError, CodecLimits, IdGenerator, SseFrame, check_tool_args_bytes, check_turn_bytes,
    obj_bool, obj_map, obj_non_empty_str, obj_u64, parse_sse_frames, preserve_or_generate_id,
    terminal_event_for_stop_reason,
};
use crate::codecs::gemini::{GeminiMode, usage_from_gemini};
use crate::ir::{AdapterEvent, GoogleToolCallMetadata, ProviderOpaqueToolCallMetadata, Usage};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GeminiDecodeOptions {
    pub mode: GeminiMode,
    pub include_thought_summaries: bool,
    pub limits: CodecLimits,
}

#[derive(Default)]
struct GeminiDecodeState {
    pending_usage: Option<Usage>,
    last_finish_reason: Option<String>,
    saw_terminal_signal: bool,
    tool_calls_started: usize,
    saw_visible_output: bool,
    pending_thought_sig: Option<String>,
}

fn prompt_blocked_event(mode: GeminiMode, raw_reason: &str, usage: Option<Usage>) -> AdapterEvent {
    let valid_enum = !raw_reason.is_empty()
        && raw_reason.len() <= 40
        && raw_reason
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b == b'_');
    let reason = if valid_enum { raw_reason } else { "OTHER" };
    AdapterEvent::Error {
        message: format!("{} blocked the prompt ({reason})", mode.label()),
        usage,
        status: Some(400),
        error_type: Some("invalid_request_error".to_owned()),
        code: Some("invalid_prompt".to_owned()),
        api_key_recovery: false,
        retryable: Some(false),
        retry_after_seconds: None,
        replay_safe_before_output: None,
    }
}

fn gemini_shape_error(reason: &str, usage: Option<Usage>) -> AdapterEvent {
    AdapterEvent::Error {
        message: format!("upstream google response contained invalid shape ({reason})"),
        usage,
        status: Some(502),
        error_type: Some("upstream_error".to_owned()),
        code: None,
        api_key_recovery: false,
        retryable: None,
        retry_after_seconds: None,
        replay_safe_before_output: None,
    }
}

fn ingest_gemini_root(
    root: &JsonObject,
    ids: &mut dyn IdGenerator,
    opts: &GeminiDecodeOptions,
    state: &mut GeminiDecodeState,
    events: &mut Vec<AdapterEvent>,
) -> Result<bool, CodecError> {
    if let Some(u) = usage_from_gemini(obj_map(root, "usageMetadata")) {
        state.pending_usage = Some(u);
        state.saw_terminal_signal = true;
    }

    let raw_candidates = root.get("candidates");
    let candidates_absent_or_empty = match raw_candidates {
        None | Some(JsonValue::Null) => true,
        Some(JsonValue::Array(arr)) => arr.is_empty(),
        _ => false,
    };
    if candidates_absent_or_empty
        && let Some(fb) = obj_map(root, "promptFeedback")
        && let Some(block_reason) = obj_non_empty_str(fb, "blockReason")
    {
        events.push(prompt_blocked_event(
            opts.mode,
            block_reason,
            state.pending_usage.clone(),
        ));
        return Ok(true);
    }

    let Some(raw_candidates) = raw_candidates else {
        return Ok(false);
    };
    if raw_candidates.is_null() {
        return Ok(false);
    }
    let Some(candidates) = raw_candidates.as_array() else {
        events.push(gemini_shape_error(
            "candidates_not_array",
            state.pending_usage.clone(),
        ));
        return Ok(true);
    };
    if candidates.is_empty() {
        return Ok(false);
    }
    let Some(candidate) = candidates[0].as_object() else {
        events.push(gemini_shape_error(
            "candidate_not_object",
            state.pending_usage.clone(),
        ));
        return Ok(true);
    };

    if let Some(fr) = obj_non_empty_str(candidate, "finishReason") {
        state.last_finish_reason = Some(fr.to_owned());
        state.saw_terminal_signal = true;
    }

    let Some(content_val) = candidate.get("content") else {
        return Ok(false);
    };
    if content_val.is_null() {
        return Ok(false);
    }
    let Some(content) = content_val.as_object() else {
        events.push(gemini_shape_error(
            "content_not_object",
            state.pending_usage.clone(),
        ));
        return Ok(true);
    };
    let Some(parts_val) = content.get("parts") else {
        return Ok(false);
    };
    if parts_val.is_null() {
        return Ok(false);
    }
    let Some(parts) = parts_val.as_array() else {
        events.push(gemini_shape_error(
            "parts_not_array",
            state.pending_usage.clone(),
        ));
        return Ok(true);
    };

    for raw_part in parts {
        let Some(part) = raw_part.as_object() else {
            events.push(gemini_shape_error(
                "part_not_object",
                state.pending_usage.clone(),
            ));
            return Ok(true);
        };
        let is_thought = obj_bool(part, "thought") == Some(true);
        let sig = obj_non_empty_str(part, "thoughtSignature")
            .or_else(|| obj_non_empty_str(part, "thought_signature"));
        if is_thought && let Some(s) = sig {
            state.pending_thought_sig = Some(s.to_owned());
        }
        if let Some(text) = obj_non_empty_str(part, "text") {
            if is_thought {
                if opts.include_thought_summaries {
                    events.push(AdapterEvent::ThinkingDelta {
                        thinking: text.to_owned(),
                    });
                }
            } else {
                state.saw_visible_output = true;
                events.push(AdapterEvent::TextDelta {
                    text: text.to_owned(),
                    phase: None,
                    anthropic_thinking_signature: None,
                });
            }
        }
        if let Some(fc_val) = part.get("functionCall")
            && !fc_val.is_null()
        {
            let Some(fc) = fc_val.as_object() else {
                events.push(gemini_shape_error(
                    "function_call_not_object",
                    state.pending_usage.clone(),
                ));
                return Ok(true);
            };
            let Some(name) = obj_non_empty_str(fc, "name") else {
                events.push(gemini_shape_error(
                    "function_call_missing_name",
                    state.pending_usage.clone(),
                ));
                return Ok(true);
            };
            let call_id = preserve_or_generate_id(obj_non_empty_str(fc, "id"), "call_", ids);
            let args_str = fc
                .get("args")
                .map(JsonValue::to_json_string)
                .unwrap_or_else(|| "{}".to_owned());
            check_tool_args_bytes(&call_id, args_str.len(), opts.limits)?;
            let effective_sig = sig
                .map(str::to_owned)
                .or_else(|| state.pending_thought_sig.clone());
            let provider_metadata = effective_sig.map(|s| ProviderOpaqueToolCallMetadata {
                google: Some(GoogleToolCallMetadata {
                    thought_signature: Some(s),
                }),
            });
            state.tool_calls_started += 1;
            state.saw_visible_output = true;
            events.push(AdapterEvent::ToolCallStart {
                id: call_id,
                name: name.to_owned(),
                provider_metadata,
            });
            events.push(AdapterEvent::ToolCallDelta {
                arguments: args_str,
            });
            events.push(AdapterEvent::ToolCallEnd { incomplete: false });
        }
    }

    Ok(false)
}

pub fn decode_gemini_sse(
    raw: &str,
    ids: &mut dyn IdGenerator,
    opts: &GeminiDecodeOptions,
) -> Result<Vec<AdapterEvent>, CodecError> {
    let frames = parse_sse_frames(raw, opts.limits)?;
    let mut events = Vec::new();
    let mut state = GeminiDecodeState::default();
    let mut saw_any_frame = false;

    for frame in frames {
        match frame {
            SseFrame::Comment(_) => events.push(AdapterEvent::Heartbeat {
                replay_unsafe: false,
                preflight_ready: false,
            }),
            SseFrame::Event { data, .. } => {
                let payload = data.trim();
                if payload.is_empty() {
                    continue;
                }
                let doc = JsonDoc::parse_str(payload)?;
                let Some(chunk) = doc.root().as_object() else {
                    continue;
                };
                saw_any_frame = true;

                if let Some(err) = obj_map(chunk, "error") {
                    events.push(AdapterEvent::Error {
                        message: obj_non_empty_str(err, "message")
                            .unwrap_or("upstream error")
                            .to_owned(),
                        usage: state.pending_usage,
                        status: obj_u64(err, "code").and_then(|c| u16::try_from(c).ok()),
                        error_type: obj_non_empty_str(err, "status").map(str::to_owned),
                        code: None,
                        api_key_recovery: false,
                        retryable: None,
                        retry_after_seconds: None,
                        replay_safe_before_output: None,
                    });
                    return Ok(events);
                }

                let root = if opts.mode == GeminiMode::CloudCodeAssist {
                    let Some(wrapped) = obj_map(chunk, "response") else {
                        events.push(AdapterEvent::Error {
                            message: "google-antigravity response missing response wrapper"
                                .to_owned(),
                            usage: state.pending_usage,
                            status: Some(502),
                            error_type: Some("upstream_error".to_owned()),
                            code: None,
                            api_key_recovery: false,
                            retryable: None,
                            retry_after_seconds: None,
                            replay_safe_before_output: None,
                        });
                        return Ok(events);
                    };
                    wrapped
                } else {
                    chunk
                };

                if ingest_gemini_root(root, ids, opts, &mut state, &mut events)? {
                    return Ok(events);
                }
            }
        }
    }

    if !saw_any_frame || !state.saw_terminal_signal {
        events.push(AdapterEvent::Error {
            message: "upstream stream ended without a terminal signal — possible truncation"
                .to_owned(),
            usage: state.pending_usage,
            status: Some(502),
            error_type: Some("upstream_error".to_owned()),
            code: Some("missing_terminal_event".to_owned()),
            api_key_recovery: false,
            retryable: None,
            retry_after_seconds: None,
            replay_safe_before_output: None,
        });
        return Ok(events);
    }

    let finish = state.last_finish_reason.as_deref().unwrap_or("STOP");
    events.push(terminal_event_for_stop_reason(
        finish,
        state.pending_usage,
        state.tool_calls_started,
        state.saw_visible_output,
        opts.mode.label(),
    ));
    Ok(events)
}

pub fn decode_gemini_json(
    doc: &JsonDoc,
    ids: &mut dyn IdGenerator,
    opts: &GeminiDecodeOptions,
) -> Result<Vec<AdapterEvent>, CodecError> {
    check_turn_bytes(doc, opts.limits)?;
    let chunk = doc
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_stream_shape("google response was not a JSON object"))?;

    if let Some(err) = obj_map(chunk, "error") {
        return Ok(vec![AdapterEvent::Error {
            message: obj_non_empty_str(err, "message")
                .unwrap_or("upstream error")
                .to_owned(),
            usage: None,
            status: obj_u64(err, "code").and_then(|c| u16::try_from(c).ok()),
            error_type: obj_non_empty_str(err, "status").map(str::to_owned),
            code: None,
            api_key_recovery: false,
            retryable: None,
            retry_after_seconds: None,
            replay_safe_before_output: None,
        }]);
    }

    let root = if opts.mode == GeminiMode::CloudCodeAssist {
        let Some(wrapped) = obj_map(chunk, "response") else {
            return Ok(vec![AdapterEvent::Error {
                message: "google-antigravity response missing response wrapper".to_owned(),
                usage: None,
                status: Some(502),
                error_type: Some("upstream_error".to_owned()),
                code: None,
                api_key_recovery: false,
                retryable: None,
                retry_after_seconds: None,
                replay_safe_before_output: None,
            }]);
        };
        wrapped
    } else {
        chunk
    };

    let mut events = Vec::new();
    let mut state = GeminiDecodeState::default();
    if ingest_gemini_root(root, ids, opts, &mut state, &mut events)? {
        return Ok(events);
    }

    if !state.saw_terminal_signal {
        events.push(AdapterEvent::Error {
            message: "upstream google JSON ended without a terminal signal — empty or incomplete response"
                .to_owned(),
            usage: state.pending_usage,
            status: Some(502),
            error_type: Some("upstream_error".to_owned()),
            code: Some("missing_terminal_event".to_owned()),
            api_key_recovery: false,
            retryable: None,
            retry_after_seconds: None,
            replay_safe_before_output: None,
        });
        return Ok(events);
    }

    let finish = state.last_finish_reason.as_deref().unwrap_or("STOP");
    events.push(terminal_event_for_stop_reason(
        finish,
        state.pending_usage,
        state.tool_calls_started,
        state.saw_visible_output,
        opts.mode.label(),
    ));
    Ok(events)
}
