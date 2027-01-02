use std::collections::BTreeMap;

use crate::codecs::common::{
    CodecError, CodecLimits, IdGenerator, SseFrame, StopReasonClass, check_tool_args_bytes,
    check_turn_bytes, classify_stop_reason, json_obj, obj_arr, obj_map, obj_non_empty_str, obj_str,
    obj_u64, parse_sse_frames, preserve_or_generate_id, terminal_event_for_stop_reason,
    validate_streamed_tool_arguments,
};
use crate::ir::{AdapterEvent, GoogleToolCallMetadata, ProviderOpaqueToolCallMetadata, Usage};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

const MAX_REASONING_DETAIL_KEY_BYTES: usize = 1024;
const MAX_REASONING_DETAIL_SEGMENTS: usize = 1024;

pub fn usage_from_chat(raw: Option<&JsonObject>) -> Option<Usage> {
    let u = raw?;
    let prompt = obj_u64(u, "prompt_tokens").or_else(|| obj_u64(u, "input_tokens"))?;
    let completion = obj_u64(u, "completion_tokens")
        .or_else(|| obj_u64(u, "output_tokens"))
        .unwrap_or(0);
    let cached = obj_map(u, "prompt_tokens_details")
        .and_then(|d| obj_u64(d, "cached_tokens"))
        .or_else(|| obj_map(u, "input_tokens_details").and_then(|d| obj_u64(d, "cached_tokens")));
    let reasoning = obj_map(u, "completion_tokens_details")
        .and_then(|d| obj_u64(d, "reasoning_tokens"))
        .or_else(|| {
            obj_map(u, "output_tokens_details").and_then(|d| obj_u64(d, "reasoning_tokens"))
        });
    Some(Usage {
        input_tokens: prompt,
        output_tokens: completion,
        total_tokens: Some(prompt.saturating_add(completion)),
        cached_input_tokens: cached,
        reasoning_output_tokens: reasoning,
        upstream_reported: true,
        ..Usage::default()
    })
}

pub fn chat_usage_json(usage: &Usage) -> JsonValue {
    let prompt = usage.input_tokens;
    let completion = usage.output_tokens;
    let cached = usage
        .cached_input_tokens
        .or(usage.cache_read_input_tokens)
        .unwrap_or(0);
    let reasoning = usage.reasoning_output_tokens.unwrap_or(0);
    JsonValue::Object(json_obj([
        ("prompt_tokens", JsonValue::from(prompt)),
        ("completion_tokens", JsonValue::from(completion)),
        (
            "total_tokens",
            JsonValue::from(prompt.saturating_add(completion)),
        ),
        (
            "prompt_tokens_details",
            JsonValue::Object(json_obj([("cached_tokens", JsonValue::from(cached))])),
        ),
        (
            "completion_tokens_details",
            JsonValue::Object(json_obj([("reasoning_tokens", JsonValue::from(reasoning))])),
        ),
    ]))
}

#[derive(Debug, Default)]
struct PendingChatToolCall {
    id: Option<String>,
    name: String,
    arguments: String,
    thought_signature: Option<String>,
}

#[derive(Default)]
struct ReasoningDetailSnapshots {
    snapshots: BTreeMap<String, String>,
    retained_bytes: usize,
}

impl ReasoningDetailSnapshots {
    fn ingest(
        &mut self,
        key: String,
        text: &str,
        limits: CodecLimits,
    ) -> Result<Option<String>, CodecError> {
        if !self.snapshots.contains_key(&key) {
            if key.len() > MAX_REASONING_DETAIL_KEY_BYTES {
                return Err(CodecError::TurnBytesExceeded {
                    actual: key.len(),
                    limit: MAX_REASONING_DETAIL_KEY_BYTES,
                });
            }
            if self.snapshots.len() >= MAX_REASONING_DETAIL_SEGMENTS {
                return Err(CodecError::TurnBytesExceeded {
                    actual: self.snapshots.len() + 1,
                    limit: MAX_REASONING_DETAIL_SEGMENTS,
                });
            }
        }
        let prev = self.snapshots.get(&key).map(String::as_str).unwrap_or("");
        if text == prev {
            return Ok(None);
        }
        let extends_prev = text.starts_with(prev);
        let delta = if extends_prev {
            text[prev.len()..].to_owned()
        } else {
            text.to_owned()
        };
        let next = if extends_prev {
            text.to_owned()
        } else {
            format!("{prev}{text}")
        };
        let prev_bytes = if self.snapshots.contains_key(&key) {
            key.len() + prev.len()
        } else {
            0
        };
        let next_bytes = key.len() + next.len();
        let updated_total = self
            .retained_bytes
            .saturating_sub(prev_bytes)
            .saturating_add(next_bytes);
        if updated_total > limits.max_turn_bytes {
            return Err(CodecError::TurnBytesExceeded {
                actual: updated_total,
                limit: limits.max_turn_bytes,
            });
        }
        self.retained_bytes = updated_total;
        self.snapshots.insert(key, next);
        Ok(Some(delta))
    }
}

#[derive(Default)]
struct ChatSseDecoder {
    events: Vec<AdapterEvent>,
    pending_calls: BTreeMap<usize, PendingChatToolCall>,
    reasoning_snapshots: ReasoningDetailSnapshots,
    pending_usage: Option<Usage>,
    last_finish_reason: Option<String>,
    saw_done: bool,
    saw_visible_output: bool,
}

impl ChatSseDecoder {
    fn ingest_frame(&mut self, frame: SseFrame, limits: CodecLimits) -> Result<bool, CodecError> {
        match frame {
            SseFrame::Comment(_) => {
                self.events.push(AdapterEvent::Heartbeat {
                    replay_unsafe: false,
                    preflight_ready: false,
                });
                Ok(false)
            }
            SseFrame::Event { data, .. } => self.ingest_data(data.trim(), limits),
        }
    }

    fn ingest_data(&mut self, payload: &str, limits: CodecLimits) -> Result<bool, CodecError> {
        if payload.is_empty() {
            return Ok(false);
        }
        if payload == "[DONE]" {
            self.saw_done = true;
            return Ok(true);
        }
        let doc = JsonDoc::parse_str(payload)?;
        let Some(chunk) = doc.root().as_object() else {
            return Ok(false);
        };
        if let Some(u) = usage_from_chat(obj_map(chunk, "usage")) {
            self.pending_usage = Some(u);
        }
        if let Some(err) = obj_map(chunk, "error").or_else(|| obj_map(chunk, "last_error")) {
            self.events
                .push(upstream_error_from_obj(err, self.pending_usage.clone()));
            return Ok(true);
        }
        let Some(choices_val) = chunk.get("choices") else {
            return Ok(false);
        };
        let Some(choices) = choices_val.as_array() else {
            self.events.push(chat_error_event(
                "upstream response contained invalid choices",
                self.pending_usage.clone(),
            ));
            return Ok(true);
        };
        if choices.is_empty() {
            return Ok(false);
        }
        let Some(choice) = choices[0].as_object() else {
            self.events.push(chat_error_event(
                "upstream response contained invalid choices",
                self.pending_usage.clone(),
            ));
            return Ok(true);
        };
        if let Some(fr) = obj_non_empty_str(choice, "finish_reason") {
            if fr.eq_ignore_ascii_case("error") {
                self.events.push(chat_error_event(
                    "upstream ended the turn with finish_reason \"error\"",
                    self.pending_usage.clone(),
                ));
                return Ok(true);
            }
            self.last_finish_reason = Some(fr.to_owned());
        }
        if let Some(delta) = obj_map(choice, "delta") {
            return self.ingest_delta(delta, limits);
        }
        Ok(false)
    }

    fn ingest_delta(
        &mut self,
        delta: &JsonObject,
        limits: CodecLimits,
    ) -> Result<bool, CodecError> {
        if let Some(rc) = obj_non_empty_str(delta, "reasoning_content")
            .or_else(|| obj_non_empty_str(delta, "reasoning"))
        {
            self.events.push(AdapterEvent::ReasoningRawDelta {
                text: rc.to_owned(),
            });
        } else if let Some(details) = obj_arr(delta, "reasoning_details") {
            for (pos, item) in details.iter().enumerate() {
                let Some(o) = item.as_object() else {
                    continue;
                };
                let Some(t) = obj_non_empty_str(o, "text") else {
                    continue;
                };
                let key = reasoning_detail_key(o, pos);
                if let Some(new_text) = self.reasoning_snapshots.ingest(key, t, limits)? {
                    self.events
                        .push(AdapterEvent::ReasoningRawDelta { text: new_text });
                }
            }
        }

        if let Some(text) = obj_non_empty_str(delta, "content") {
            self.saw_visible_output = true;
            self.events.push(AdapterEvent::TextDelta {
                text: text.to_owned(),
                phase: None,
                anthropic_thinking_signature: None,
            });
        }

        if let Some(raw_calls) = delta.get("tool_calls") {
            return self.ingest_tool_calls_delta(raw_calls, limits);
        }
        Ok(false)
    }

    fn ingest_tool_calls_delta(
        &mut self,
        raw_calls: &JsonValue,
        limits: CodecLimits,
    ) -> Result<bool, CodecError> {
        let Some(calls) = raw_calls.as_array() else {
            self.events.push(chat_error_event(
                "upstream response contained invalid tool calls",
                self.pending_usage.clone(),
            ));
            return Ok(true);
        };
        for (pos, raw_tc) in calls.iter().enumerate() {
            let Some(tc) = raw_tc.as_object() else {
                self.events.push(chat_error_event(
                    "upstream response contained invalid tool calls",
                    self.pending_usage.clone(),
                ));
                return Ok(true);
            };
            let idx = obj_u64(tc, "index").map(|n| n as usize).unwrap_or(pos);
            let entry = self.pending_calls.entry(idx).or_default();
            if entry.id.is_none()
                && let Some(id) = obj_non_empty_str(tc, "id")
            {
                entry.id = Some(id.to_owned());
            }
            if let Some(sig) = obj_map(tc, "extra_content")
                .and_then(|e| obj_map(e, "google"))
                .and_then(|g| obj_non_empty_str(g, "thought_signature"))
            {
                entry.thought_signature = Some(sig.to_owned());
            }
            if let Some(f) = obj_map(tc, "function") {
                if let Some(name) = obj_non_empty_str(f, "name") {
                    entry.name.push_str(name);
                }
                if let Some(args) = obj_str(f, "arguments") {
                    let call_label = entry.id.as_deref().unwrap_or("");
                    check_tool_args_bytes(call_label, entry.arguments.len() + args.len(), limits)?;
                    entry.arguments.push_str(args);
                    self.events.push(AdapterEvent::Heartbeat {
                        replay_unsafe: false,
                        preflight_ready: false,
                    });
                }
            }
        }
        Ok(false)
    }

    fn finalize(
        mut self,
        ids: &mut dyn IdGenerator,
        limits: CodecLimits,
    ) -> Result<Vec<AdapterEvent>, CodecError> {
        if !self.saw_done && self.last_finish_reason.is_none() {
            self.events.push(AdapterEvent::Error {
                message: "upstream chat stream ended without [DONE] or finish_reason — possible truncation".to_owned(),
                usage: self.pending_usage,
                status: Some(502),
                error_type: Some("upstream_error".to_owned()),
                code: Some("missing_terminal_event".to_owned()),
                api_key_recovery: false,
                retryable: None,
                retry_after_seconds: None,
                replay_safe_before_output: None,
            });
            return Ok(self.events);
        }

        let is_max_tokens = self
            .last_finish_reason
            .as_deref()
            .is_some_and(|r| classify_stop_reason(r) == StopReasonClass::MaxTokens);
        let tool_calls_count = self.pending_calls.len();

        for (_, call) in self.pending_calls {
            let name = call.name.trim();
            if name.is_empty() {
                self.events.push(chat_error_event(
                    "upstream streamed a tool call without a function name — cannot dispatch",
                    self.pending_usage,
                ));
                return Ok(self.events);
            }
            let call_id = preserve_or_generate_id(call.id.as_deref(), "call_", ids);
            let provider_metadata =
                call.thought_signature
                    .map(|sig| ProviderOpaqueToolCallMetadata {
                        google: Some(GoogleToolCallMetadata {
                            thought_signature: Some(sig),
                        }),
                    });
            let validation = if call.arguments.is_empty() {
                Ok(())
            } else {
                validate_streamed_tool_arguments(&call_id, &call.arguments, limits)
            };
            if let Err(err) = validation {
                if is_max_tokens && !matches!(err, CodecError::ToolCallArgsBytesExceeded { .. }) {
                    self.saw_visible_output = true;
                    self.events.push(AdapterEvent::ToolCallStart {
                        id: call_id,
                        name: name.to_owned(),
                        provider_metadata,
                    });
                    self.events.push(AdapterEvent::ToolCallDelta {
                        arguments: call.arguments,
                    });
                    self.events
                        .push(AdapterEvent::ToolCallEnd { incomplete: true });
                    self.events.push(AdapterEvent::Error {
                        message: "OpenAI Chat output truncated mid-tool-call (max output tokens)"
                            .to_owned(),
                        usage: self.pending_usage,
                        status: Some(502),
                        error_type: Some("upstream_error".to_owned()),
                        code: Some("incomplete_tool_call".to_owned()),
                        api_key_recovery: false,
                        retryable: None,
                        retry_after_seconds: None,
                        replay_safe_before_output: None,
                    });
                    return Ok(self.events);
                }
                return Err(err);
            }
            let args = if call.arguments.is_empty() {
                "{}".to_owned()
            } else {
                call.arguments
            };
            self.saw_visible_output = true;
            self.events.push(AdapterEvent::ToolCallStart {
                id: call_id,
                name: name.to_owned(),
                provider_metadata,
            });
            self.events
                .push(AdapterEvent::ToolCallDelta { arguments: args });
            self.events
                .push(AdapterEvent::ToolCallEnd { incomplete: false });
        }

        let finish = self
            .last_finish_reason
            .as_deref()
            .unwrap_or(if tool_calls_count > 0 {
                "tool_calls"
            } else {
                "stop"
            });
        self.events.push(terminal_event_for_stop_reason(
            finish,
            self.pending_usage,
            tool_calls_count,
            self.saw_visible_output,
            "OpenAI Chat",
        ));
        Ok(self.events)
    }
}

fn reasoning_detail_key(item: &JsonObject, pos: usize) -> String {
    if let Some(id) = obj_non_empty_str(item, "id") {
        return format!("id:{id}");
    }
    if let Some(idx) = obj_u64(item, "index") {
        return format!("i:{idx}");
    }
    format!("n:{pos}")
}

pub fn decode_chat_sse(
    raw: &str,
    ids: &mut dyn IdGenerator,
    limits: CodecLimits,
) -> Result<Vec<AdapterEvent>, CodecError> {
    let frames = parse_sse_frames(raw, limits)?;
    let mut decoder = ChatSseDecoder::default();
    for frame in frames {
        if decoder.ingest_frame(frame, limits)? {
            if decoder.saw_done {
                break;
            }
            return Ok(decoder.events);
        }
    }
    decoder.finalize(ids, limits)
}

pub fn decode_chat_json(
    doc: &JsonDoc,
    ids: &mut dyn IdGenerator,
    limits: CodecLimits,
) -> Result<Vec<AdapterEvent>, CodecError> {
    check_turn_bytes(doc, limits)?;
    let root = doc
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_stream_shape("chat response was not a JSON object"))?;
    let body = obj_map(root, "data").unwrap_or(root);
    let usage = usage_from_chat(obj_map(body, "usage"));

    if let Some(err) = obj_map(body, "error").or_else(|| obj_map(body, "last_error")) {
        return Ok(vec![upstream_error_from_obj(err, usage)]);
    }

    let Some(choices) = obj_arr(body, "choices") else {
        return Ok(vec![chat_error_event(
            "upstream response contained invalid choices",
            usage,
        )]);
    };
    let Some(choice) = choices.first().and_then(JsonValue::as_object) else {
        return Ok(vec![chat_error_event(
            "upstream response contained invalid choices",
            usage,
        )]);
    };
    let Some(message) = obj_map(choice, "message") else {
        return Ok(vec![chat_error_event(
            "upstream response contained invalid message",
            usage,
        )]);
    };

    let mut events = Vec::new();
    let mut saw_visible_output = false;
    let mut tool_calls_started = 0usize;

    if let Some(rc) = obj_non_empty_str(message, "reasoning_content")
        .or_else(|| obj_non_empty_str(message, "reasoning"))
    {
        events.push(AdapterEvent::ReasoningRawDelta {
            text: rc.to_owned(),
        });
    } else if let Some(details) = obj_arr(message, "reasoning_details") {
        for item in details {
            if let Some(o) = item.as_object()
                && let Some(t) = obj_non_empty_str(o, "text")
            {
                events.push(AdapterEvent::ReasoningRawDelta { text: t.to_owned() });
            }
        }
    }

    if let Some(content) = obj_non_empty_str(message, "content") {
        saw_visible_output = true;
        events.push(AdapterEvent::TextDelta {
            text: content.to_owned(),
            phase: None,
            anthropic_thinking_signature: None,
        });
    }

    if let Some(raw_calls) = message.get("tool_calls")
        && !raw_calls.is_null()
    {
        let Some(calls) = raw_calls.as_array() else {
            return Ok(vec![chat_error_event(
                "upstream response contained invalid tool calls",
                usage,
            )]);
        };
        for raw_tc in calls {
            if !decode_json_tool_call(raw_tc, ids, limits, &mut events)? {
                return Ok(vec![chat_error_event(
                    "upstream response contained invalid tool calls",
                    usage,
                )]);
            }
            tool_calls_started += 1;
            saw_visible_output = true;
        }
    }

    let finish = obj_non_empty_str(choice, "finish_reason").unwrap_or(if tool_calls_started > 0 {
        "tool_calls"
    } else {
        "stop"
    });
    events.push(terminal_event_for_stop_reason(
        finish,
        usage,
        tool_calls_started,
        saw_visible_output,
        "OpenAI Chat",
    ));
    Ok(events)
}

fn decode_json_tool_call(
    raw_tc: &JsonValue,
    ids: &mut dyn IdGenerator,
    limits: CodecLimits,
    events: &mut Vec<AdapterEvent>,
) -> Result<bool, CodecError> {
    let Some(tc) = raw_tc.as_object() else {
        return Ok(false);
    };
    let Some(fn_obj) = obj_map(tc, "function") else {
        return Ok(false);
    };
    let Some(name) = obj_non_empty_str(fn_obj, "name")
        .map(str::trim)
        .filter(|n| !n.is_empty())
    else {
        return Ok(false);
    };
    let args = match fn_obj.get("arguments") {
        Some(JsonValue::String(s)) => s.as_str().unwrap_or("{}"),
        _ => return Ok(false),
    };
    let call_id = preserve_or_generate_id(obj_non_empty_str(tc, "id"), "call_", ids);
    check_tool_args_bytes(&call_id, args.len(), limits)?;
    let provider_metadata = obj_map(tc, "extra_content")
        .and_then(|e| obj_map(e, "google"))
        .and_then(|g| obj_non_empty_str(g, "thought_signature"))
        .map(|sig| ProviderOpaqueToolCallMetadata {
            google: Some(GoogleToolCallMetadata {
                thought_signature: Some(sig.to_owned()),
            }),
        });
    events.push(AdapterEvent::ToolCallStart {
        id: call_id,
        name: name.to_owned(),
        provider_metadata,
    });
    events.push(AdapterEvent::ToolCallDelta {
        arguments: args.to_owned(),
    });
    events.push(AdapterEvent::ToolCallEnd { incomplete: false });
    Ok(true)
}

fn upstream_error_from_obj(err: &JsonObject, usage: Option<Usage>) -> AdapterEvent {
    AdapterEvent::Error {
        message: obj_non_empty_str(err, "message")
            .unwrap_or("upstream chat error")
            .to_owned(),
        usage,
        status: obj_u64(err, "status").and_then(|s| u16::try_from(s).ok()),
        error_type: obj_non_empty_str(err, "type").map(str::to_owned),
        code: obj_non_empty_str(err, "code").map(str::to_owned),
        api_key_recovery: false,
        retryable: None,
        retry_after_seconds: None,
        replay_safe_before_output: None,
    }
}

fn chat_error_event(message: &str, usage: Option<Usage>) -> AdapterEvent {
    AdapterEvent::Error {
        message: message.to_owned(),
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
