use crate::codecs::common::{
    CodecError, CodecLimits, StopReasonClass, canonical_incomplete_reason, check_tool_args_bytes,
    classify_stop_reason, format_sse_named_event, json_obj,
};
use crate::codecs::messages::decode::anthropic_usage_json;
use crate::codecs::messages::fold::anthropic_error_payload;
use crate::ir::{AdapterEvent, UrlCitation, Usage, WebSearchStatus};
use crate::json_doc::{JsonObject, JsonValue};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessagesStreamEncodeOptions {
    pub id: String,
    pub model: String,
    pub input_token_floor: Option<u64>,
    pub limits: CodecLimits,
}

impl Default for MessagesStreamEncodeOptions {
    fn default() -> Self {
        Self {
            id: "msg_000000000000000000000000".to_owned(),
            model: "unknown".to_owned(),
            input_token_floor: None,
            limits: CodecLimits::default(),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum OpenMessagesBlock {
    Text {
        index: u64,
    },
    Thinking {
        buf: String,
        sig: Option<String>,
    },
    ToolUse {
        index: u64,
        call_id: String,
        emitted: bool,
        args_bytes: usize,
    },
}

struct MessagesSseEncoder<'a> {
    opts: &'a MessagesStreamEncodeOptions,
    out: String,
    started: bool,
    terminated: bool,
    block_index: u64,
    open: Option<OpenMessagesBlock>,
    saw_tool_use: bool,
    saw_incomplete_tool_call: bool,
    web_search_requests: u64,
}

impl<'a> MessagesSseEncoder<'a> {
    fn new(opts: &'a MessagesStreamEncodeOptions) -> Self {
        Self {
            opts,
            out: String::new(),
            started: false,
            terminated: false,
            block_index: 0,
            open: None,
            saw_tool_use: false,
            saw_incomplete_tool_call: false,
            web_search_requests: 0,
        }
    }

    fn has_broken_tool_call(&self) -> bool {
        self.saw_incomplete_tool_call
            || matches!(self.open, Some(OpenMessagesBlock::ToolUse { .. }))
    }

    fn ensure_started(&mut self) {
        if self.started {
            return;
        }
        self.started = true;
        let initial_in = self.opts.input_token_floor.unwrap_or(0);
        let snapshot = JsonValue::Object(json_obj([
            ("id", JsonValue::from(self.opts.id.as_str())),
            ("type", JsonValue::from("message")),
            ("role", JsonValue::from("assistant")),
            ("content", JsonValue::Array(Vec::new())),
            ("model", JsonValue::from(self.opts.model.as_str())),
            ("stop_reason", JsonValue::Null),
            ("stop_sequence", JsonValue::Null),
            (
                "usage",
                JsonValue::Object(json_obj([
                    ("input_tokens", JsonValue::from(initial_in)),
                    ("output_tokens", JsonValue::from(0u64)),
                ])),
            ),
        ]));
        self.out.push_str(&format_sse_named_event(
            "message_start",
            &JsonValue::Object(json_obj([
                ("type", JsonValue::from("message_start")),
                ("message", snapshot),
            ])),
        ));
        self.out.push_str(&format_sse_named_event(
            "ping",
            &JsonValue::Object(json_obj([("type", JsonValue::from("ping"))])),
        ));
    }

    fn close_open(&mut self) {
        let Some(block) = self.open.take() else {
            return;
        };
        let stop_idx = match block {
            OpenMessagesBlock::Text { index } | OpenMessagesBlock::ToolUse { index, .. } => index,
            OpenMessagesBlock::Thinking { buf, sig } => {
                let idx = self.block_index;
                self.block_index += 1;
                emit_block_start(
                    &mut self.out,
                    idx,
                    json_obj([
                        ("type", JsonValue::from("thinking")),
                        ("thinking", JsonValue::from("")),
                        ("signature", JsonValue::from("")),
                    ]),
                );
                if !buf.is_empty() {
                    emit_block_delta(
                        &mut self.out,
                        idx,
                        json_obj([
                            ("type", JsonValue::from("thinking_delta")),
                            ("thinking", JsonValue::from(buf)),
                        ]),
                    );
                }
                if let Some(s) = sig {
                    emit_block_delta(
                        &mut self.out,
                        idx,
                        json_obj([
                            ("type", JsonValue::from("signature_delta")),
                            ("signature", JsonValue::from(s)),
                        ]),
                    );
                }
                idx
            }
        };
        emit_block_stop(&mut self.out, stop_idx);
    }

    fn emit_finish(&mut self, stop_reason: &str, usage: Option<&Usage>) {
        self.ensure_started();
        self.close_open();
        self.out.push_str(&format_sse_named_event(
            "message_delta",
            &JsonValue::Object(json_obj([
                ("type", JsonValue::from("message_delta")),
                (
                    "delta",
                    JsonValue::Object(json_obj([
                        ("stop_reason", JsonValue::from(stop_reason)),
                        ("stop_sequence", JsonValue::Null),
                    ])),
                ),
                (
                    "usage",
                    anthropic_usage_json(usage, self.web_search_requests),
                ),
            ])),
        ));
        self.out.push_str(&format_sse_named_event(
            "message_stop",
            &JsonValue::Object(json_obj([("type", JsonValue::from("message_stop"))])),
        ));
    }

    fn emit_error(
        &mut self,
        status: u16,
        message: &str,
        error_type: Option<&str>,
        code: Option<&str>,
    ) {
        if self.started {
            if matches!(self.open, Some(OpenMessagesBlock::ToolUse { .. })) {
                self.open = None;
            } else {
                self.close_open();
            }
        }
        self.out.push_str(&format_sse_named_event(
            "error",
            &anthropic_error_payload(status, message, error_type, code),
        ));
    }

    fn handle_event(&mut self, event: &AdapterEvent) -> Result<(), CodecError> {
        match event {
            AdapterEvent::Heartbeat { .. } => {
                self.out.push_str(&format_sse_named_event(
                    "ping",
                    &JsonValue::Object(json_obj([("type", JsonValue::from("ping"))])),
                ));
            }
            AdapterEvent::TextDelta { text, .. } if !text.is_empty() => {
                self.handle_text_delta(text);
            }
            AdapterEvent::ThinkingDelta { thinking } => self.handle_thinking_delta(thinking),
            AdapterEvent::ReasoningRawDelta { text } if !text.is_empty() => {
                self.handle_thinking_delta(text);
            }
            AdapterEvent::ThinkingSignature { signature, .. } => {
                if let Some(sig_str) = signature.as_str() {
                    self.ensure_started();
                    if !matches!(self.open, Some(OpenMessagesBlock::Thinking { .. })) {
                        self.close_open();
                        self.open = Some(OpenMessagesBlock::Thinking {
                            buf: String::new(),
                            sig: Some(sig_str.to_owned()),
                        });
                    } else if let Some(OpenMessagesBlock::Thinking { ref mut sig, .. }) = self.open
                    {
                        *sig = Some(sig_str.to_owned());
                    }
                    self.close_open();
                }
            }
            AdapterEvent::RedactedThinking { data } => {
                if let Some(red) = data.as_str() {
                    self.ensure_started();
                    if !matches!(self.open, Some(OpenMessagesBlock::Thinking { .. })) {
                        self.close_open();
                    }
                    let idx = self.block_index;
                    self.block_index += 1;
                    emit_block_start(
                        &mut self.out,
                        idx,
                        json_obj([
                            ("type", JsonValue::from("redacted_thinking")),
                            ("data", JsonValue::from(red)),
                        ]),
                    );
                    emit_block_stop(&mut self.out, idx);
                }
            }
            AdapterEvent::ToolCallStart { id, name, .. } => self.handle_tool_call_start(id, name),
            AdapterEvent::ToolCallDelta { arguments } => self.handle_tool_call_delta(arguments)?,
            AdapterEvent::ToolCallEnd { incomplete } => self.handle_tool_call_end(*incomplete),
            AdapterEvent::WebSearchCallEnd {
                id,
                queries,
                status,
                sources,
                ..
            } => {
                self.ensure_started();
                self.close_open();
                if emit_web_search_pair(
                    &mut self.out,
                    &mut self.block_index,
                    id,
                    queries,
                    *status,
                    sources,
                ) {
                    self.web_search_requests += 1;
                }
            }
            AdapterEvent::Done {
                usage,
                stop_reason,
                end_turn,
                ..
            } => self.handle_done(stop_reason.as_deref(), *end_turn, usage.as_ref()),
            AdapterEvent::Incomplete {
                reason,
                message,
                usage,
                ..
            } => self.handle_incomplete(reason, message.as_deref(), usage.as_ref()),
            AdapterEvent::Error {
                message,
                status,
                error_type,
                code,
                ..
            } => {
                self.terminated = true;
                self.emit_error(
                    status.unwrap_or(529),
                    message,
                    error_type.as_deref(),
                    code.as_deref(),
                );
            }
            _ => {}
        }
        Ok(())
    }

    fn handle_text_delta(&mut self, text: &str) {
        self.ensure_started();
        if !matches!(self.open, Some(OpenMessagesBlock::Text { .. })) {
            self.close_open();
            let idx = self.block_index;
            self.block_index += 1;
            emit_block_start(
                &mut self.out,
                idx,
                json_obj([
                    ("type", JsonValue::from("text")),
                    ("text", JsonValue::from("")),
                ]),
            );
            self.open = Some(OpenMessagesBlock::Text { index: idx });
        }
        if let Some(OpenMessagesBlock::Text { index }) = self.open {
            emit_block_delta(
                &mut self.out,
                index,
                json_obj([
                    ("type", JsonValue::from("text_delta")),
                    ("text", JsonValue::from(text)),
                ]),
            );
        }
    }

    fn handle_thinking_delta(&mut self, thinking: &str) {
        self.ensure_started();
        if !matches!(self.open, Some(OpenMessagesBlock::Thinking { .. })) {
            self.close_open();
            self.open = Some(OpenMessagesBlock::Thinking {
                buf: String::new(),
                sig: None,
            });
        }
        if let Some(OpenMessagesBlock::Thinking { ref mut buf, .. }) = self.open {
            buf.push_str(thinking);
        }
    }

    fn handle_tool_call_start(&mut self, id: &str, name: &str) {
        self.ensure_started();
        self.close_open();
        let idx = self.block_index;
        self.block_index += 1;
        emit_block_start(
            &mut self.out,
            idx,
            json_obj([
                ("type", JsonValue::from("tool_use")),
                ("id", JsonValue::from(id)),
                ("name", JsonValue::from(name)),
                ("input", JsonValue::Object(JsonObject::new())),
            ]),
        );
        self.open = Some(OpenMessagesBlock::ToolUse {
            index: idx,
            call_id: id.to_owned(),
            emitted: false,
            args_bytes: 0,
        });
    }

    fn handle_tool_call_delta(&mut self, arguments: &str) -> Result<(), CodecError> {
        if let Some(OpenMessagesBlock::ToolUse {
            index,
            ref call_id,
            ref mut emitted,
            ref mut args_bytes,
        }) = self.open
            && !arguments.is_empty()
        {
            let next = args_bytes.saturating_add(arguments.len());
            check_tool_args_bytes(call_id, next, self.opts.limits)?;
            *args_bytes = next;
            emit_block_delta(
                &mut self.out,
                index,
                json_obj([
                    ("type", JsonValue::from("input_json_delta")),
                    ("partial_json", JsonValue::from(arguments)),
                ]),
            );
            *emitted = true;
        }
        Ok(())
    }

    fn handle_tool_call_end(&mut self, incomplete: bool) {
        if incomplete {
            if matches!(self.open, Some(OpenMessagesBlock::ToolUse { .. })) {
                self.open = None;
            }
            self.saw_incomplete_tool_call = true;
            return;
        }
        if let Some(OpenMessagesBlock::ToolUse {
            index,
            emitted: false,
            ..
        }) = self.open
        {
            emit_block_delta(
                &mut self.out,
                index,
                json_obj([
                    ("type", JsonValue::from("input_json_delta")),
                    ("partial_json", JsonValue::from("{}")),
                ]),
            );
        }
        if matches!(self.open, Some(OpenMessagesBlock::ToolUse { .. })) {
            self.saw_tool_use = true;
            self.close_open();
        }
    }

    fn handle_done(
        &mut self,
        stop_reason: Option<&str>,
        end_turn: Option<bool>,
        usage: Option<&Usage>,
    ) {
        self.terminated = true;
        if self.has_broken_tool_call() {
            self.emit_error(
                529,
                "upstream stream ended with an incomplete tool call",
                Some("overloaded_error"),
                Some("incomplete_tool_call"),
            );
            return;
        }
        if end_turn == Some(false) && !self.saw_tool_use {
            self.emit_error(
                529,
                "upstream turn ended without a final answer",
                Some("overloaded_error"),
                None,
            );
            return;
        }
        match stop_reason.map(classify_stop_reason) {
            None | Some(StopReasonClass::Normal) => {
                let sr = if self.saw_tool_use {
                    "tool_use"
                } else {
                    "end_turn"
                };
                self.emit_finish(sr, usage);
            }
            Some(StopReasonClass::MaxTokens) => self.emit_finish("max_tokens", usage),
            Some(StopReasonClass::ContentFilter) => self.emit_finish("refusal", usage),
            Some(
                StopReasonClass::MalformedOutput
                | StopReasonClass::Error
                | StopReasonClass::Unknown,
            ) => {
                let raw = stop_reason.unwrap_or("unknown");
                self.emit_error(
                    529,
                    &format!("upstream response ended with non-success stop reason ({raw})"),
                    Some("overloaded_error"),
                    None,
                );
            }
        }
    }

    fn handle_incomplete(&mut self, reason: &str, message: Option<&str>, usage: Option<&Usage>) {
        self.terminated = true;
        if self.has_broken_tool_call() {
            self.emit_error(
                529,
                message.unwrap_or("upstream stream ended with an incomplete tool call"),
                Some("overloaded_error"),
                Some("incomplete_tool_call"),
            );
            return;
        }
        match canonical_incomplete_reason(reason) {
            Some("max_output_tokens") => self.emit_finish("max_tokens", usage),
            Some("content_filter") => self.emit_finish("refusal", usage),
            _ => {
                let fallback = format!("upstream response was incomplete ({reason})");
                self.emit_error(
                    529,
                    message.unwrap_or(&fallback),
                    Some("overloaded_error"),
                    None,
                );
            }
        }
    }
}

pub fn encode_messages_sse(
    events: &[AdapterEvent],
    opts: &MessagesStreamEncodeOptions,
) -> Result<String, CodecError> {
    let mut enc = MessagesSseEncoder::new(opts);
    for event in events {
        if enc.terminated {
            break;
        }
        enc.handle_event(event)?;
        if enc.out.len() > opts.limits.max_turn_bytes {
            return Err(CodecError::TurnBytesExceeded {
                actual: enc.out.len(),
                limit: opts.limits.max_turn_bytes,
            });
        }
    }
    if !enc.terminated {
        enc.emit_error(
            529,
            "upstream stream ended without a terminal event",
            Some("overloaded_error"),
            None,
        );
    }
    Ok(enc.out)
}

fn emit_block_start(out: &mut String, index: u64, content_block: JsonObject) {
    out.push_str(&format_sse_named_event(
        "content_block_start",
        &JsonValue::Object(json_obj([
            ("type", JsonValue::from("content_block_start")),
            ("index", JsonValue::from(index)),
            ("content_block", JsonValue::Object(content_block)),
        ])),
    ));
}

fn emit_block_delta(out: &mut String, index: u64, delta: JsonObject) {
    out.push_str(&format_sse_named_event(
        "content_block_delta",
        &JsonValue::Object(json_obj([
            ("type", JsonValue::from("content_block_delta")),
            ("index", JsonValue::from(index)),
            ("delta", JsonValue::Object(delta)),
        ])),
    ));
}

fn emit_block_stop(out: &mut String, index: u64) {
    out.push_str(&format_sse_named_event(
        "content_block_stop",
        &JsonValue::Object(json_obj([
            ("type", JsonValue::from("content_block_stop")),
            ("index", JsonValue::from(index)),
        ])),
    ));
}

fn emit_web_search_pair(
    out: &mut String,
    block_index: &mut u64,
    id: &str,
    queries: &[String],
    status: Option<WebSearchStatus>,
    sources: &[UrlCitation],
) -> bool {
    let tool_idx = *block_index;
    *block_index += 1;
    emit_block_start(
        out,
        tool_idx,
        json_obj([
            ("type", JsonValue::from("server_tool_use")),
            ("id", JsonValue::from(id)),
            ("name", JsonValue::from("web_search")),
        ]),
    );
    let input_payload = if queries.len() > 1 {
        json_obj([(
            "queries",
            JsonValue::Array(
                queries
                    .iter()
                    .map(|q| JsonValue::from(q.as_str()))
                    .collect(),
            ),
        )])
    } else {
        json_obj([(
            "query",
            JsonValue::from(queries.first().map(String::as_str).unwrap_or("")),
        )])
    };
    emit_block_delta(
        out,
        tool_idx,
        json_obj([
            ("type", JsonValue::from("input_json_delta")),
            (
                "partial_json",
                JsonValue::from(JsonValue::Object(input_payload).to_json_string()),
            ),
        ]),
    );
    emit_block_stop(out, tool_idx);

    let result_idx = *block_index;
    *block_index += 1;
    let completed = status != Some(WebSearchStatus::Failed);
    let result_content = if completed {
        JsonValue::Array(
            sources
                .iter()
                .map(|s| {
                    JsonValue::Object(json_obj([
                        ("type", JsonValue::from("web_search_result")),
                        ("title", JsonValue::from(s.title.as_deref().unwrap_or(""))),
                        ("url", JsonValue::from(s.url.as_str())),
                    ]))
                })
                .collect(),
        )
    } else {
        JsonValue::Object(json_obj([
            ("type", JsonValue::from("web_search_tool_result_error")),
            ("error_code", JsonValue::from("unavailable")),
        ]))
    };
    emit_block_start(
        out,
        result_idx,
        json_obj([
            ("type", JsonValue::from("web_search_tool_result")),
            ("tool_use_id", JsonValue::from(id)),
            ("content", result_content),
        ]),
    );
    emit_block_stop(out, result_idx);
    completed
}
