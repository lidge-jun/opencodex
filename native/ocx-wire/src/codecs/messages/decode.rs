use crate::codecs::common::{
    CodecError, CodecLimits, IdGenerator, SseFrame, check_tool_args_bytes, check_turn_bytes,
    json_obj, obj_arr, obj_map, obj_non_empty_str, obj_str, obj_u64, parse_sse_frames,
    preserve_or_generate_id, terminal_event_for_stop_reason, validate_streamed_tool_arguments,
};
use crate::ir::{AdapterEvent, AnthropicServerBlocks, Opaque, UrlCitation, Usage, WebSearchStatus};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Default, Clone)]
struct PendingAnthropicUsage {
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_creation: Option<u64>,
    cache_creation_1h: Option<u64>,
}

impl PendingAnthropicUsage {
    fn merge(&mut self, raw: Option<&JsonObject>) {
        let Some(u) = raw else {
            return;
        };
        if let Some(v) = obj_u64(u, "input_tokens") {
            self.input = Some(v);
        }
        if let Some(v) = obj_u64(u, "output_tokens") {
            self.output = Some(v);
        }
        if let Some(v) = obj_u64(u, "cache_read_input_tokens") {
            self.cache_read = Some(v);
        }
        if let Some(v) = obj_u64(u, "cache_creation_input_tokens") {
            self.cache_creation = Some(v);
        }
        if let Some(cc) = obj_map(u, "cache_creation")
            && let Some(v) = obj_u64(cc, "ephemeral_1h_input_tokens")
        {
            self.cache_creation_1h = Some(v);
        }
    }

    fn into_usage(self) -> Option<Usage> {
        if self.input.is_none()
            && self.output.is_none()
            && self.cache_read.is_none()
            && self.cache_creation.is_none()
        {
            return None;
        }
        let base_in = self.input.unwrap_or(0);
        let cache_read = self.cache_read.unwrap_or(0);
        let cache_creation = self.cache_creation.unwrap_or(0);
        let inclusive_in = base_in
            .saturating_add(cache_read)
            .saturating_add(cache_creation);
        let out = self.output.unwrap_or(0);
        Some(Usage {
            input_tokens: inclusive_in,
            output_tokens: out,
            total_tokens: Some(inclusive_in.saturating_add(out)),
            cached_input_tokens: self.cache_read,
            cache_read_input_tokens: self.cache_read,
            cache_creation_input_tokens: self.cache_creation,
            cache_creation_1h_input_tokens: self.cache_creation_1h,
            upstream_reported: true,
            ..Usage::default()
        })
    }
}

pub fn usage_from_anthropic(raw: Option<&JsonObject>) -> Option<Usage> {
    let mut pending = PendingAnthropicUsage::default();
    pending.merge(raw);
    pending.into_usage()
}

pub fn anthropic_usage_json(usage: Option<&Usage>, web_search_requests: u64) -> JsonValue {
    let Some(u) = usage else {
        return JsonValue::Object(json_obj([
            ("input_tokens", JsonValue::from(0u64)),
            ("output_tokens", JsonValue::from(0u64)),
            ("cache_read_input_tokens", JsonValue::from(0u64)),
            ("cache_creation_input_tokens", JsonValue::from(0u64)),
        ]));
    };
    let cached = u
        .cache_read_input_tokens
        .or(u.cached_input_tokens)
        .unwrap_or(0);
    let cache_write = u.cache_creation_input_tokens.unwrap_or(0);
    let exclusive_input = u
        .input_tokens
        .saturating_sub(cached)
        .saturating_sub(cache_write);
    let mut out = json_obj([
        ("input_tokens", JsonValue::from(exclusive_input)),
        ("output_tokens", JsonValue::from(u.output_tokens)),
        ("cache_read_input_tokens", JsonValue::from(cached)),
        ("cache_creation_input_tokens", JsonValue::from(cache_write)),
    ]);
    if let Some(raw_1h) = u.cache_creation_1h_input_tokens {
        let h1 = raw_1h.min(cache_write);
        out.set(
            "cache_creation",
            JsonValue::Object(json_obj([
                (
                    "ephemeral_5m_input_tokens",
                    JsonValue::from(cache_write.saturating_sub(h1)),
                ),
                ("ephemeral_1h_input_tokens", JsonValue::from(h1)),
            ])),
        );
    }
    if web_search_requests > 0 {
        out.set(
            "server_tool_use",
            JsonValue::Object(json_obj([(
                "web_search_requests",
                JsonValue::from(web_search_requests),
            )])),
        );
    }
    JsonValue::Object(out)
}

#[derive(Default)]
struct MessagesSseDecoder {
    events: Vec<AdapterEvent>,
    pending_usage: PendingAnthropicUsage,
    pending_stop_reason: Option<String>,
    current_block_type: String,
    current_call_id: String,
    current_call_args: String,
    tool_calls_started: usize,
    saw_visible_output: bool,
    server_search: Option<(String, String, String, bool)>,
}

impl MessagesSseDecoder {
    fn ingest_frame(
        &mut self,
        frame: SseFrame,
        ids: &mut dyn IdGenerator,
        limits: CodecLimits,
    ) -> Result<bool, CodecError> {
        match frame {
            SseFrame::Comment(_) => {
                self.events.push(AdapterEvent::Heartbeat {
                    replay_unsafe: false,
                    preflight_ready: false,
                });
                Ok(false)
            }
            SseFrame::Event { event, data } => {
                if event.as_deref() == Some("ping") {
                    self.events.push(AdapterEvent::Heartbeat {
                        replay_unsafe: false,
                        preflight_ready: false,
                    });
                    return Ok(false);
                }
                let payload = data.trim();
                if payload.is_empty() {
                    if event.as_deref() == Some("error") {
                        self.emit_unclosed_call_and_error(
                            "Anthropic error event contained empty payload",
                            Some(502),
                            Some("upstream_error"),
                            None,
                        );
                        return Ok(true);
                    }
                    return Ok(false);
                }
                let doc = match JsonDoc::parse_str(payload) {
                    Ok(doc) => doc,
                    Err(_) => {
                        if event.as_deref() == Some("error") {
                            self.emit_unclosed_call_and_error(
                                "Anthropic error event contained malformed JSON payload",
                                Some(502),
                                Some("upstream_error"),
                                None,
                            );
                            return Ok(true);
                        }
                        return Ok(false);
                    }
                };
                let Some(obj) = doc.root().as_object() else {
                    if event.as_deref() == Some("error") {
                        self.emit_unclosed_call_and_error(
                            "Anthropic error event payload was not a JSON object",
                            Some(502),
                            Some("upstream_error"),
                            None,
                        );
                        return Ok(true);
                    }
                    return Ok(false);
                };
                let kind = event
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .or_else(|| obj_str(obj, "type"))
                    .unwrap_or("");
                self.handle_named_event(kind, obj, ids, limits)
            }
        }
    }

    fn handle_named_event(
        &mut self,
        kind: &str,
        obj: &JsonObject,
        ids: &mut dyn IdGenerator,
        limits: CodecLimits,
    ) -> Result<bool, CodecError> {
        match kind {
            "ping" => {
                self.events.push(AdapterEvent::Heartbeat {
                    replay_unsafe: false,
                    preflight_ready: false,
                });
                Ok(false)
            }
            "message_start" => {
                if let Some(msg) = obj_map(obj, "message") {
                    self.pending_usage.merge(obj_map(msg, "usage"));
                }
                Ok(false)
            }
            "content_block_start" => Ok(self.handle_block_start(obj, ids)),
            "content_block_delta" => {
                self.handle_block_delta(obj, limits)?;
                Ok(false)
            }
            "content_block_stop" => Ok(self.handle_block_stop(limits)),
            "message_delta" => {
                self.pending_usage.merge(obj_map(obj, "usage"));
                if let Some(delta) = obj_map(obj, "delta")
                    && let Some(sr) = obj_non_empty_str(delta, "stop_reason")
                {
                    self.pending_stop_reason = Some(sr.to_owned());
                }
                Ok(false)
            }
            "message_stop" => {
                self.handle_message_stop();
                Ok(true)
            }
            "error" => {
                self.handle_error_obj(obj);
                Ok(true)
            }
            _ => Ok(false),
        }
    }

    fn handle_block_start(&mut self, obj: &JsonObject, ids: &mut dyn IdGenerator) -> bool {
        let Some(block) = obj_map(obj, "content_block") else {
            return false;
        };
        self.events.push(AdapterEvent::Heartbeat {
            replay_unsafe: true,
            preflight_ready: false,
        });
        self.current_block_type = obj_str(block, "type").unwrap_or("").to_owned();
        match self.current_block_type.as_str() {
            "thinking" => {
                let initial = obj_str(block, "thinking").unwrap_or("");
                self.events.push(AdapterEvent::ThinkingDelta {
                    thinking: initial.to_owned(),
                });
            }
            "redacted_thinking" => {
                if let Some(red) = obj_str(block, "data") {
                    self.events.push(AdapterEvent::RedactedThinking {
                        data: Opaque::redacted(red),
                    });
                }
            }
            "tool_use" => {
                let Some(name) = obj_non_empty_str(block, "name")
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                else {
                    self.events.push(anthropic_shape_error(
                        "anthropic tool_use block missing function name",
                        self.pending_usage.clone().into_usage(),
                    ));
                    return true;
                };
                self.current_call_id =
                    preserve_or_generate_id(obj_non_empty_str(block, "id"), "toolu_", ids);
                self.current_call_args.clear();
                self.tool_calls_started += 1;
                self.saw_visible_output = true;
                self.events.push(AdapterEvent::ToolCallStart {
                    id: self.current_call_id.clone(),
                    name: name.to_owned(),
                    provider_metadata: None,
                });
            }
            "server_tool_use" => {
                if let Some(id) = obj_non_empty_str(block, "id")
                    && let Some(name) = obj_non_empty_str(block, "name")
                    && matches!(name, "web_search" | "web_fetch" | "advisor")
                {
                    self.server_search =
                        Some((id.to_owned(), name.to_owned(), String::new(), true));
                }
            }
            "web_search_tool_result" | "web_fetch_tool_result" => {
                emit_server_tool_result(
                    block,
                    &self.current_block_type,
                    &mut self.server_search,
                    &mut self.events,
                );
            }
            _ => {}
        }
        false
    }

    fn handle_block_delta(
        &mut self,
        obj: &JsonObject,
        limits: CodecLimits,
    ) -> Result<(), CodecError> {
        let Some(delta) = obj_map(obj, "delta") else {
            return Ok(());
        };
        match obj_str(delta, "type") {
            Some("text_delta") => {
                if let Some(text) = obj_str(delta, "text") {
                    if !text.is_empty() {
                        self.saw_visible_output = true;
                    }
                    self.events.push(AdapterEvent::TextDelta {
                        text: text.to_owned(),
                        phase: None,
                        anthropic_thinking_signature: None,
                    });
                }
            }
            Some("thinking_delta") => {
                if let Some(thinking) = obj_str(delta, "thinking") {
                    self.events.push(AdapterEvent::ThinkingDelta {
                        thinking: thinking.to_owned(),
                    });
                }
            }
            Some("reasoning_delta") => {
                if let Some(reasoning) = obj_str(delta, "reasoning") {
                    self.events.push(AdapterEvent::ThinkingDelta {
                        thinking: reasoning.to_owned(),
                    });
                }
            }
            Some("signature_delta")
                if matches!(self.current_block_type.as_str(), "thinking" | "reasoning") =>
            {
                if let Some(sig) = obj_str(delta, "signature") {
                    self.events.push(AdapterEvent::ThinkingSignature {
                        signature: Opaque::text(sig),
                        after_output: false,
                    });
                }
            }
            Some("input_json_delta") => {
                if let Some(partial) = obj_str(delta, "partial_json") {
                    if self.current_block_type == "tool_use" {
                        check_tool_args_bytes(
                            &self.current_call_id,
                            self.current_call_args.len().saturating_add(partial.len()),
                            limits,
                        )?;
                        self.current_call_args.push_str(partial);
                        self.events.push(AdapterEvent::ToolCallDelta {
                            arguments: partial.to_owned(),
                        });
                    } else if let Some((_, _, ref mut sjson, streaming)) = self.server_search
                        && streaming
                        && sjson.len() < 4096
                    {
                        let rem = 4096 - sjson.len();
                        let take = partial
                            .char_indices()
                            .take_while(|(i, c)| i + c.len_utf8() <= rem)
                            .last()
                            .map(|(i, c)| i + c.len_utf8())
                            .unwrap_or(0);
                        sjson.push_str(&partial[..take]);
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn handle_block_stop(&mut self, limits: CodecLimits) -> bool {
        if let Some((_, _, _, ref mut streaming)) = self.server_search {
            *streaming = false;
        }
        if self.current_block_type == "tool_use" {
            if let Err(err) = validate_streamed_tool_arguments(
                &self.current_call_id,
                &self.current_call_args,
                limits,
            ) {
                self.current_call_id.clear();
                self.current_call_args.clear();
                self.current_block_type.clear();
                self.events
                    .push(AdapterEvent::ToolCallEnd { incomplete: true });
                self.events.push(AdapterEvent::Error {
                    message: err.to_string(),
                    usage: self.pending_usage.clone().into_usage(),
                    status: Some(502),
                    error_type: Some("upstream_error".to_owned()),
                    code: err.code().map(str::to_owned),
                    api_key_recovery: false,
                    retryable: None,
                    retry_after_seconds: None,
                    replay_safe_before_output: None,
                });
                return true;
            }
            self.events
                .push(AdapterEvent::ToolCallEnd { incomplete: false });
            self.current_call_id.clear();
            self.current_call_args.clear();
        }
        self.current_block_type.clear();
        false
    }

    fn handle_message_stop(&mut self) {
        if !self.current_call_id.is_empty() {
            self.emit_unclosed_call_and_error(
                "Anthropic stream ended with an unclosed tool_use block",
                Some(502),
                Some("upstream_error"),
                Some("incomplete_tool_call"),
            );
            return;
        }
        let usage = self.pending_usage.clone().into_usage();
        let stop = self
            .pending_stop_reason
            .as_deref()
            .unwrap_or(if self.tool_calls_started > 0 {
                "tool_use"
            } else {
                "end_turn"
            });
        self.events.push(terminal_event_for_stop_reason(
            stop,
            usage,
            self.tool_calls_started,
            self.saw_visible_output,
            "Anthropic Messages",
        ));
    }

    fn handle_error_obj(&mut self, obj: &JsonObject) {
        let err = obj_map(obj, "error").or_else(|| obj_map(obj, "last_error"));
        let msg = err
            .and_then(|e| obj_non_empty_str(e, "message"))
            .unwrap_or("Anthropic error");
        let status = err
            .and_then(|e| obj_u64(e, "status"))
            .and_then(|s| u16::try_from(s).ok());
        let error_type = err.and_then(|e| obj_non_empty_str(e, "type"));
        let code = err.and_then(|e| obj_non_empty_str(e, "code"));
        self.emit_unclosed_call_and_error(msg, status, error_type, code);
    }

    fn emit_unclosed_call_and_error(
        &mut self,
        message: &str,
        status: Option<u16>,
        error_type: Option<&str>,
        code: Option<&str>,
    ) {
        if !self.current_call_id.is_empty() {
            self.current_call_id.clear();
            self.current_call_args.clear();
            self.events
                .push(AdapterEvent::ToolCallEnd { incomplete: true });
        }
        self.events.push(AdapterEvent::Error {
            message: message.to_owned(),
            usage: self.pending_usage.clone().into_usage(),
            status,
            error_type: error_type.map(str::to_owned),
            code: code.map(str::to_owned),
            api_key_recovery: false,
            retryable: None,
            retry_after_seconds: None,
            replay_safe_before_output: None,
        });
    }

    fn finalize_eof(mut self) -> Vec<AdapterEvent> {
        if !self.current_call_id.is_empty() {
            self.emit_unclosed_call_and_error(
                "upstream stream ended with an unclosed tool_use block — possible truncation",
                Some(502),
                Some("upstream_error"),
                Some("incomplete_tool_call"),
            );
            return self.events;
        }
        let usage = self.pending_usage.into_usage();
        if let Some(stop) = self.pending_stop_reason {
            self.events.push(terminal_event_for_stop_reason(
                &stop,
                usage,
                self.tool_calls_started,
                self.saw_visible_output,
                "Anthropic Messages",
            ));
        } else {
            self.events.push(AdapterEvent::Error {
                message: "upstream stream ended before message_stop — possible truncation"
                    .to_owned(),
                usage,
                status: Some(502),
                error_type: Some("upstream_error".to_owned()),
                code: Some("missing_terminal_event".to_owned()),
                api_key_recovery: false,
                retryable: None,
                retry_after_seconds: None,
                replay_safe_before_output: None,
            });
        }
        self.events
    }
}

pub fn decode_messages_sse(
    raw: &str,
    ids: &mut dyn IdGenerator,
    limits: CodecLimits,
) -> Result<Vec<AdapterEvent>, CodecError> {
    let frames = parse_sse_frames(raw, limits)?;
    let mut decoder = MessagesSseDecoder::default();
    for frame in frames {
        if decoder.ingest_frame(frame, ids, limits)? {
            return Ok(decoder.events);
        }
    }
    Ok(decoder.finalize_eof())
}

fn emit_server_tool_result(
    block: &JsonObject,
    block_type: &str,
    server_search: &mut Option<(String, String, String, bool)>,
    events: &mut Vec<AdapterEvent>,
) {
    let Some(id) = obj_non_empty_str(block, "tool_use_id") else {
        return;
    };
    let Some((sid, sname, sjson, _)) = server_search.take() else {
        return;
    };
    if sid != id {
        return;
    }
    let input_obj = JsonDoc::parse_str(&sjson)
        .ok()
        .and_then(|d| d.root().as_object().cloned())
        .unwrap_or_default();
    let queries = obj_non_empty_str(&input_obj, "query")
        .map(|q| vec![q.to_owned()])
        .unwrap_or_default();
    let is_fetch = block_type == "web_fetch_tool_result";
    let hits = obj_arr(block, "content");
    let completed = if is_fetch {
        obj_map(block, "content").and_then(|c| obj_str(c, "type")) == Some("web_fetch_result")
    } else {
        hits.is_some()
    };
    let sources = hits
        .map(|arr| {
            arr.iter()
                .filter_map(JsonValue::as_object)
                .filter_map(|h| {
                    let url = obj_non_empty_str(h, "url")?;
                    Some(UrlCitation {
                        url: url.to_owned(),
                        title: obj_str(h, "title").map(str::to_owned),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    events.push(AdapterEvent::WebSearchCallBegin {
        id: id.to_owned(),
        item_id: None,
    });
    events.push(AdapterEvent::WebSearchCallEnd {
        id: id.to_owned(),
        item_id: None,
        queries,
        status: Some(if completed {
            WebSearchStatus::Completed
        } else {
            WebSearchStatus::Failed
        }),
        sources,
        anthropic: Some(AnthropicServerBlocks {
            use_block: json_obj([
                ("type", JsonValue::from("server_tool_use")),
                ("id", JsonValue::from(id)),
                ("name", JsonValue::from(sname)),
                ("input", JsonValue::Object(input_obj)),
            ]),
            result_block: block.clone(),
        }),
    });
}

pub fn decode_messages_json(
    doc: &JsonDoc,
    ids: &mut dyn IdGenerator,
    limits: CodecLimits,
) -> Result<Vec<AdapterEvent>, CodecError> {
    check_turn_bytes(doc, limits)?;
    let root = doc.root().as_object().ok_or_else(|| {
        CodecError::invalid_stream_shape("anthropic response was not a JSON object")
    })?;
    let usage = usage_from_anthropic(obj_map(root, "usage"));

    if obj_str(root, "type") == Some("error")
        || root.get("error").is_some_and(|v| !v.is_null())
        || root.get("last_error").is_some_and(|v| !v.is_null())
    {
        let err = obj_map(root, "error").or_else(|| obj_map(root, "last_error"));
        return Ok(vec![AdapterEvent::Error {
            message: err
                .and_then(|e| obj_non_empty_str(e, "message"))
                .unwrap_or("Anthropic error")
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
            retryable: None,
            retry_after_seconds: None,
            replay_safe_before_output: None,
        }]);
    }

    let Some(content) = root.get("content").and_then(JsonValue::as_array) else {
        return Ok(vec![anthropic_shape_error(
            "anthropic response missing content array",
            usage,
        )]);
    };

    let mut events = Vec::new();
    let mut saw_visible_output = false;
    let mut tool_calls_started = 0usize;

    for raw in content {
        let Some(block) = raw.as_object() else {
            return Ok(vec![anthropic_shape_error(
                "anthropic response content block was not an object",
                usage,
            )]);
        };
        match obj_str(block, "type") {
            Some("text") => {
                if let Some(text) = obj_non_empty_str(block, "text") {
                    saw_visible_output = true;
                    events.push(AdapterEvent::TextDelta {
                        text: text.to_owned(),
                        phase: None,
                        anthropic_thinking_signature: None,
                    });
                }
            }
            Some("thinking") => {
                if let Some(thinking) = obj_str(block, "thinking") {
                    events.push(AdapterEvent::ThinkingDelta {
                        thinking: thinking.to_owned(),
                    });
                    if let Some(sig) = obj_non_empty_str(block, "signature") {
                        events.push(AdapterEvent::ThinkingSignature {
                            signature: Opaque::text(sig),
                            after_output: false,
                        });
                    }
                }
            }
            Some("reasoning") => {
                if let Some(reasoning) = obj_str(block, "reasoning") {
                    events.push(AdapterEvent::ThinkingDelta {
                        thinking: reasoning.to_owned(),
                    });
                }
            }
            Some("redacted_thinking") => {
                if let Some(red) = obj_str(block, "data") {
                    events.push(AdapterEvent::RedactedThinking {
                        data: Opaque::redacted(red),
                    });
                }
            }
            Some("tool_use") => {
                let Some(name) = obj_non_empty_str(block, "name")
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                else {
                    return Ok(vec![anthropic_shape_error(
                        "anthropic tool_use block missing function name",
                        usage,
                    )]);
                };
                let id = preserve_or_generate_id(obj_non_empty_str(block, "id"), "toolu_", ids);
                let args = block
                    .get("input")
                    .map(JsonValue::to_json_string)
                    .unwrap_or_else(|| "{}".to_owned());
                check_tool_args_bytes(&id, args.len(), limits)?;
                tool_calls_started += 1;
                saw_visible_output = true;
                events.push(AdapterEvent::ToolCallStart {
                    id,
                    name: name.to_owned(),
                    provider_metadata: None,
                });
                events.push(AdapterEvent::ToolCallDelta { arguments: args });
                events.push(AdapterEvent::ToolCallEnd { incomplete: false });
            }
            _ => {}
        }
    }

    let stop = obj_non_empty_str(root, "stop_reason").unwrap_or(if tool_calls_started > 0 {
        "tool_use"
    } else {
        "end_turn"
    });
    events.push(terminal_event_for_stop_reason(
        stop,
        usage,
        tool_calls_started,
        saw_visible_output,
        "Anthropic Messages",
    ));
    Ok(events)
}

fn anthropic_shape_error(message: &str, usage: Option<Usage>) -> AdapterEvent {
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
