use std::collections::BTreeSet;

use crate::codecs::common::{
    CodecError, CodecLimits, SseFrame, canonical_incomplete_reason, check_tool_args_bytes,
    check_turn_bytes, obj_arr, obj_bool, obj_map, obj_non_empty_str, obj_str, obj_u64,
    parse_sse_frames, validate_streamed_tool_arguments,
};
use crate::ir::{AdapterEvent, Usage};
use crate::json_doc::{JsonDoc, JsonObject};

pub fn parse_responses_usage(raw: Option<&JsonObject>) -> Option<Usage> {
    let u = raw?;
    let input = obj_u64(u, "input_tokens").unwrap_or(0);
    let output = obj_u64(u, "output_tokens").unwrap_or(0);
    let total = obj_u64(u, "total_tokens");
    let in_details = obj_map(u, "input_tokens_details");
    let cached = in_details.and_then(|d| obj_u64(d, "cached_tokens"));
    let cache_write = in_details.and_then(|d| obj_u64(d, "cache_write_tokens"));
    let cache_write_1h = in_details.and_then(|d| obj_u64(d, "cache_write_1h_tokens"));
    let reasoning =
        obj_map(u, "output_tokens_details").and_then(|d| obj_u64(d, "reasoning_tokens"));
    Some(Usage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: total,
        cached_input_tokens: cached,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: cache_write,
        cache_creation_1h_input_tokens: cache_write_1h,
        reasoning_output_tokens: reasoning,
        upstream_reported: true,
        ..Usage::default()
    })
}

struct ResponsesSseState {
    limits: CodecLimits,
    events: Vec<AdapterEvent>,
    active_call_id: Option<String>,
    active_call_args: String,
    completed_call_ids: BTreeSet<String>,
    saw_incomplete_tool_call: bool,
    saw_terminal: bool,
}

impl ResponsesSseState {
    fn new(limits: CodecLimits) -> Self {
        Self {
            limits,
            events: Vec::new(),
            active_call_id: None,
            active_call_args: String::new(),
            completed_call_ids: BTreeSet::new(),
            saw_incomplete_tool_call: false,
            saw_terminal: false,
        }
    }

    fn close_active_call_incomplete(&mut self) -> bool {
        if self.active_call_id.take().is_some() {
            self.active_call_args.clear();
            self.saw_incomplete_tool_call = true;
            self.events
                .push(AdapterEvent::ToolCallEnd { incomplete: true });
            return true;
        }
        false
    }

    fn handle_event(&mut self, kind: &str, obj: &JsonObject) -> Result<bool, CodecError> {
        match kind {
            "response.output_text.delta" => {
                if let Some(delta) = obj_non_empty_str(obj, "delta") {
                    self.events.push(AdapterEvent::TextDelta {
                        text: delta.to_owned(),
                        phase: None,
                        anthropic_thinking_signature: None,
                    });
                }
            }
            "response.reasoning_summary_text.delta" => {
                if let Some(delta) = obj_non_empty_str(obj, "delta") {
                    self.events.push(AdapterEvent::ThinkingDelta {
                        thinking: delta.to_owned(),
                    });
                }
            }
            "response.reasoning_text.delta" => {
                if let Some(delta) = obj_non_empty_str(obj, "delta") {
                    self.events.push(AdapterEvent::ReasoningRawDelta {
                        text: delta.to_owned(),
                    });
                }
            }
            "response.output_item.added" => self.handle_output_item_added(obj),
            "response.function_call_arguments.delta" => self.handle_call_args_delta(obj)?,
            "response.function_call_arguments.done" => self.handle_call_args_done(obj)?,
            "response.output_item.done" => self.handle_output_item_done(obj)?,
            "response.completed" => return self.handle_completed(obj),
            "response.incomplete" => return Ok(self.handle_incomplete(obj)),
            "response.cancelled" => return Ok(self.handle_cancelled(obj)),
            "response.failed" | "error" => return Ok(self.handle_failed(obj)),
            _ => {}
        }
        Ok(false)
    }

    fn handle_output_item_added(&mut self, obj: &JsonObject) {
        let Some(item) = obj_map(obj, "item") else {
            return;
        };
        if obj_str(item, "type") != Some("function_call") {
            return;
        }
        self.close_active_call_incomplete();
        let id = obj_str(item, "call_id").unwrap_or("").to_owned();
        let name = obj_str(item, "name").unwrap_or("").to_owned();
        self.active_call_id = Some(id.clone());
        self.active_call_args.clear();
        self.events.push(AdapterEvent::ToolCallStart {
            id,
            name,
            provider_metadata: None,
        });
    }

    fn handle_call_args_delta(&mut self, obj: &JsonObject) -> Result<(), CodecError> {
        let Some(call_id) = self.active_call_id.as_deref() else {
            return Ok(());
        };
        let Some(delta) = obj_str(obj, "delta") else {
            return Ok(());
        };
        check_tool_args_bytes(
            call_id,
            self.active_call_args.len() + delta.len(),
            self.limits,
        )?;
        self.active_call_args.push_str(delta);
        self.events.push(AdapterEvent::ToolCallDelta {
            arguments: delta.to_owned(),
        });
        Ok(())
    }

    fn handle_call_args_done(&mut self, obj: &JsonObject) -> Result<(), CodecError> {
        let Some(call_id) = self.active_call_id.take() else {
            return Ok(());
        };
        if let Some(args) = obj_str(obj, "arguments") {
            validate_streamed_tool_arguments(&call_id, args, self.limits)?;
            if self.active_call_args.is_empty() && !args.is_empty() {
                self.events.push(AdapterEvent::ToolCallDelta {
                    arguments: args.to_owned(),
                });
            }
        } else {
            validate_streamed_tool_arguments(&call_id, &self.active_call_args, self.limits)?;
        }
        self.active_call_args.clear();
        self.completed_call_ids.insert(call_id);
        self.events
            .push(AdapterEvent::ToolCallEnd { incomplete: false });
        Ok(())
    }

    fn handle_output_item_done(&mut self, obj: &JsonObject) -> Result<(), CodecError> {
        let Some(item) = obj_map(obj, "item") else {
            return Ok(());
        };
        if obj_str(item, "type") != Some("function_call") {
            return Ok(());
        }
        let incomplete = obj_str(item, "status") == Some("incomplete");
        if let Some(call_id) = self.active_call_id.take() {
            if incomplete {
                self.saw_incomplete_tool_call = true;
            } else if let Some(args) = obj_str(item, "arguments") {
                validate_streamed_tool_arguments(&call_id, args, self.limits)?;
                if self.active_call_args.is_empty() && !args.is_empty() {
                    self.events.push(AdapterEvent::ToolCallDelta {
                        arguments: args.to_owned(),
                    });
                }
            } else {
                validate_streamed_tool_arguments(&call_id, &self.active_call_args, self.limits)?;
            }
            self.active_call_args.clear();
            self.completed_call_ids.insert(call_id);
            self.events.push(AdapterEvent::ToolCallEnd { incomplete });
            return Ok(());
        }
        let call_id = obj_str(item, "call_id").unwrap_or("").to_owned();
        let args = obj_str(item, "arguments").unwrap_or("{}");
        if incomplete {
            check_tool_args_bytes(&call_id, args.len(), self.limits)?;
            self.saw_incomplete_tool_call = true;
            return Ok(());
        }
        validate_streamed_tool_arguments(&call_id, args, self.limits)?;
        if !call_id.is_empty() && !self.completed_call_ids.insert(call_id.clone()) {
            return Ok(());
        }
        let name = obj_str(item, "name").unwrap_or("").to_owned();
        self.events.push(AdapterEvent::ToolCallStart {
            id: call_id,
            name,
            provider_metadata: None,
        });
        self.events.push(AdapterEvent::ToolCallDelta {
            arguments: args.to_owned(),
        });
        self.events
            .push(AdapterEvent::ToolCallEnd { incomplete: false });
        Ok(())
    }

    fn handle_completed(&mut self, obj: &JsonObject) -> Result<bool, CodecError> {
        let forced_incomplete = self.close_active_call_incomplete();
        let resp = obj_map(obj, "response");
        if let Some(output) = resp.and_then(|r| obj_arr(r, "output")) {
            for raw in output {
                if let Some(item) = raw.as_object()
                    && obj_str(item, "type") == Some("function_call")
                    && let Some(args) = obj_str(item, "arguments")
                {
                    let call_id = obj_str(item, "call_id").unwrap_or("");
                    check_tool_args_bytes(call_id, args.len(), self.limits)?;
                }
            }
        }
        let usage = parse_responses_usage(resp.and_then(|r| obj_map(r, "usage")));
        if forced_incomplete || self.saw_incomplete_tool_call {
            self.events.push(responses_error_event(
                "upstream responses stream completed with an incomplete tool call",
                usage,
                Some("incomplete_tool_call"),
            ));
        } else {
            self.events.push(AdapterEvent::Done {
                usage,
                compaction_encrypted_content: None,
                stop_reason: None,
                end_turn: resp.and_then(|r| obj_bool(r, "end_turn")),
                provider_state: None,
            });
        }
        self.saw_terminal = true;
        Ok(true)
    }

    fn handle_incomplete(&mut self, obj: &JsonObject) -> bool {
        self.close_active_call_incomplete();
        let resp = obj_map(obj, "response");
        let details = resp.and_then(|r| obj_map(r, "incomplete_details"));
        let raw_reason = details
            .and_then(|d| obj_non_empty_str(d, "reason"))
            .unwrap_or("unknown");
        let normalized = canonical_incomplete_reason(raw_reason)
            .map(str::to_owned)
            .unwrap_or_else(|| raw_reason.to_owned());
        let usage = parse_responses_usage(resp.and_then(|r| obj_map(r, "usage")));
        self.events.push(AdapterEvent::Incomplete {
            reason: normalized,
            message: details
                .and_then(|d| obj_non_empty_str(d, "message"))
                .map(str::to_owned),
            usage,
            retryable: resp.and_then(|r| obj_bool(r, "retryable")),
            end_turn: None,
            provider_state: None,
        });
        self.saw_terminal = true;
        true
    }

    fn handle_cancelled(&mut self, obj: &JsonObject) -> bool {
        self.close_active_call_incomplete();
        let resp = obj_map(obj, "response");
        let usage = parse_responses_usage(resp.and_then(|r| obj_map(r, "usage")));
        self.events.push(responses_error_event(
            "upstream responses stream was cancelled",
            usage,
            Some("cancelled"),
        ));
        self.saw_terminal = true;
        true
    }

    fn handle_failed(&mut self, obj: &JsonObject) -> bool {
        self.close_active_call_incomplete();
        let resp = obj_map(obj, "response");
        let err = resp
            .and_then(|r| obj_map(r, "error"))
            .or_else(|| obj_map(obj, "error"));
        self.events.push(AdapterEvent::Error {
            message: err
                .and_then(|e| obj_non_empty_str(e, "message"))
                .unwrap_or("upstream responses stream failed")
                .to_owned(),
            usage: parse_responses_usage(resp.and_then(|r| obj_map(r, "usage"))),
            status: err
                .and_then(|e| obj_u64(e, "status"))
                .and_then(|s| u16::try_from(s).ok()),
            error_type: err
                .and_then(|e| obj_non_empty_str(e, "type"))
                .map(str::to_owned),
            code: err
                .and_then(|e| obj_non_empty_str(e, "code"))
                .map(str::to_owned),
            api_key_recovery: false,
            retryable: resp
                .and_then(|r| obj_bool(r, "retryable"))
                .or_else(|| err.and_then(|e| obj_bool(e, "retryable"))),
            retry_after_seconds: None,
            replay_safe_before_output: None,
        });
        self.saw_terminal = true;
        true
    }
}

fn responses_error_event(message: &str, usage: Option<Usage>, code: Option<&str>) -> AdapterEvent {
    AdapterEvent::Error {
        message: message.to_owned(),
        usage,
        status: Some(502),
        error_type: Some("upstream_error".to_owned()),
        code: code.map(str::to_owned),
        api_key_recovery: false,
        retryable: None,
        retry_after_seconds: None,
        replay_safe_before_output: None,
    }
}

pub fn normalize_responses_sse(
    raw: &str,
    limits: CodecLimits,
) -> Result<Vec<AdapterEvent>, CodecError> {
    let frames = parse_sse_frames(raw, limits)?;
    let mut state = ResponsesSseState::new(limits);

    for frame in frames {
        match frame {
            SseFrame::Comment(_) => state.events.push(AdapterEvent::Heartbeat {
                replay_unsafe: false,
                preflight_ready: false,
            }),
            SseFrame::Event { event, data } => {
                let payload = data.trim();
                if payload.is_empty() || payload == "[DONE]" {
                    continue;
                }
                let doc = JsonDoc::parse_str(payload)?;
                let Some(obj) = doc.root().as_object() else {
                    continue;
                };
                let kind = event
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .or_else(|| obj_str(obj, "type"))
                    .unwrap_or("");
                if state.handle_event(kind, obj)? {
                    break;
                }
            }
        }
    }

    if !state.saw_terminal {
        state.close_active_call_incomplete();
        state.events.push(responses_error_event(
            "upstream responses stream ended without a terminal event — possible truncation",
            None,
            Some("missing_terminal_event"),
        ));
    }

    Ok(state.events)
}

pub fn normalize_responses_json(
    doc: &JsonDoc,
    limits: CodecLimits,
) -> Result<Vec<AdapterEvent>, CodecError> {
    check_turn_bytes(doc, limits)?;
    let root = doc
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_stream_shape("responses JSON must be an object"))?;
    let mut events = Vec::new();
    let usage = parse_responses_usage(obj_map(root, "usage"));
    let mut saw_incomplete_call = false;

    if let Some(output) = obj_arr(root, "output") {
        for raw in output {
            let Some(item) = raw.as_object() else {
                continue;
            };
            extract_responses_output_item(item, limits, &mut events, &mut saw_incomplete_call)?;
        }
    }

    match obj_str(root, "status") {
        Some("completed") => {
            if saw_incomplete_call {
                events.push(responses_error_event(
                    "upstream responses JSON completed with an incomplete tool call",
                    usage,
                    Some("incomplete_tool_call"),
                ));
            } else {
                events.push(AdapterEvent::Done {
                    usage,
                    compaction_encrypted_content: None,
                    stop_reason: None,
                    end_turn: obj_bool(root, "end_turn"),
                    provider_state: None,
                });
            }
        }
        Some("incomplete") => {
            let details = obj_map(root, "incomplete_details");
            let raw_reason = details
                .and_then(|d| obj_non_empty_str(d, "reason"))
                .unwrap_or("unknown");
            let reason = canonical_incomplete_reason(raw_reason)
                .map(str::to_owned)
                .unwrap_or_else(|| raw_reason.to_owned());
            events.push(AdapterEvent::Incomplete {
                reason,
                message: details
                    .and_then(|d| obj_non_empty_str(d, "message"))
                    .map(str::to_owned),
                usage,
                retryable: obj_bool(root, "retryable"),
                end_turn: None,
                provider_state: None,
            });
        }
        Some("failed" | "cancelled") => {
            let err = obj_map(root, "error");
            events.push(AdapterEvent::Error {
                message: err
                    .and_then(|e| obj_non_empty_str(e, "message"))
                    .unwrap_or("upstream responses request failed")
                    .to_owned(),
                usage,
                status: err
                    .and_then(|e| obj_u64(e, "status"))
                    .and_then(|s| u16::try_from(s).ok()),
                error_type: err
                    .and_then(|e| obj_non_empty_str(e, "type"))
                    .map(str::to_owned),
                code: err
                    .and_then(|e| obj_non_empty_str(e, "code"))
                    .map(str::to_owned),
                api_key_recovery: false,
                retryable: obj_bool(root, "retryable"),
                retry_after_seconds: None,
                replay_safe_before_output: None,
            });
        }
        other => events.push(responses_error_event(
            &format!(
                "responses JSON contained unrecognized terminal status: {}",
                other.unwrap_or("<missing>")
            ),
            usage,
            Some("invalid_terminal_status"),
        )),
    }

    Ok(events)
}

fn extract_responses_output_item(
    item: &JsonObject,
    limits: CodecLimits,
    events: &mut Vec<AdapterEvent>,
    saw_incomplete_call: &mut bool,
) -> Result<(), CodecError> {
    match obj_str(item, "type") {
        Some("message") => {
            if let Some(parts) = obj_arr(item, "content") {
                for p in parts {
                    if let Some(po) = p.as_object()
                        && matches!(obj_str(po, "type"), Some("output_text" | "text"))
                        && let Some(text) = obj_non_empty_str(po, "text")
                    {
                        events.push(AdapterEvent::TextDelta {
                            text: text.to_owned(),
                            phase: None,
                            anthropic_thinking_signature: None,
                        });
                    }
                }
            }
        }
        Some("reasoning") => {
            if let Some(summary) = obj_arr(item, "summary") {
                for s in summary {
                    if let Some(so) = s.as_object()
                        && let Some(t) = obj_non_empty_str(so, "text")
                    {
                        events.push(AdapterEvent::ThinkingDelta {
                            thinking: t.to_owned(),
                        });
                    }
                }
            }
        }
        Some("function_call") => {
            let call_id = obj_str(item, "call_id").unwrap_or("").to_owned();
            let name = obj_str(item, "name").unwrap_or("").to_owned();
            let args = obj_str(item, "arguments").unwrap_or("{}");
            check_tool_args_bytes(&call_id, args.len(), limits)?;
            let incomplete = obj_str(item, "status") == Some("incomplete");
            if incomplete {
                *saw_incomplete_call = true;
            }
            events.push(AdapterEvent::ToolCallStart {
                id: call_id,
                name,
                provider_metadata: None,
            });
            events.push(AdapterEvent::ToolCallDelta {
                arguments: args.to_owned(),
            });
            events.push(AdapterEvent::ToolCallEnd { incomplete });
        }
        _ => {}
    }
    Ok(())
}
