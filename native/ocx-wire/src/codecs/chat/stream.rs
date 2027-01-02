use crate::codecs::chat::decode::chat_usage_json;
use crate::codecs::common::{
    CodecError, CodecLimits, StopReasonClass, canonical_incomplete_reason, check_tool_args_bytes,
    check_turn_bytes, classify_stop_reason, format_sse_data, json_obj,
};
use crate::ir::{AdapterEvent, ProviderOpaqueToolCallMetadata, Usage};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatStreamEncodeOptions {
    pub id: String,
    pub model: String,
    pub created: u64,
    pub include_usage: bool,
    pub limits: CodecLimits,
}

impl Default for ChatStreamEncodeOptions {
    fn default() -> Self {
        Self {
            id: "chatcmpl-000000000000000000000000".to_owned(),
            model: "unknown".to_owned(),
            created: 0,
            include_usage: false,
            limits: CodecLimits::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ChatFoldedOutcome {
    Completion(JsonDoc),
    Error { status: u16, body: JsonDoc },
}

fn chunk_base(opts: &ChatStreamEncodeOptions) -> JsonObject {
    json_obj([
        ("id", JsonValue::from(opts.id.as_str())),
        ("object", JsonValue::from("chat.completion.chunk")),
        ("created", JsonValue::from(opts.created)),
        ("model", JsonValue::from(opts.model.as_str())),
        ("choices", JsonValue::Array(Vec::new())),
    ])
}

fn chat_error_payload(message: &str, error_type: &str, code: Option<&str>) -> JsonValue {
    JsonValue::Object(json_obj([(
        "error",
        JsonValue::Object(json_obj([
            ("message", JsonValue::from(message)),
            ("type", JsonValue::from(error_type)),
            ("param", JsonValue::Null),
            ("code", code.map(JsonValue::from).unwrap_or(JsonValue::Null)),
        ])),
    )]))
}

struct ActiveChatCall {
    index: u64,
    id: String,
    name: String,
    arguments: String,
    provider_metadata: Option<ProviderOpaqueToolCallMetadata>,
}

struct ChatSseEncoder<'a> {
    opts: &'a ChatStreamEncodeOptions,
    out: String,
    started: bool,
    saw_tool_use: bool,
    saw_incomplete_tool_call: bool,
    terminated: bool,
    next_tool_index: u64,
    active_call: Option<ActiveChatCall>,
    pending_thinking: String,
    next_reasoning_idx: u64,
}

impl<'a> ChatSseEncoder<'a> {
    fn new(opts: &'a ChatStreamEncodeOptions) -> Self {
        Self {
            opts,
            out: String::new(),
            started: false,
            saw_tool_use: false,
            saw_incomplete_tool_call: false,
            terminated: false,
            next_tool_index: 0,
            active_call: None,
            pending_thinking: String::new(),
            next_reasoning_idx: 0,
        }
    }

    fn ensure_role(&mut self) {
        if self.started {
            return;
        }
        self.started = true;
        self.emit_delta(json_obj([
            ("role", JsonValue::from("assistant")),
            ("content", JsonValue::from("")),
        ]));
    }

    fn emit_delta(&mut self, delta: JsonObject) {
        let mut frame = chunk_base(self.opts);
        frame.set(
            "choices",
            JsonValue::Array(vec![JsonValue::Object(json_obj([
                ("index", JsonValue::from(0u64)),
                ("delta", JsonValue::Object(delta)),
                ("finish_reason", JsonValue::Null),
            ]))]),
        );
        self.out
            .push_str(&format_sse_data(&JsonValue::Object(frame)));
    }

    fn emit_finish(&mut self, reason: &str, usage: Option<&Usage>) {
        self.ensure_role();
        let mut frame = chunk_base(self.opts);
        frame.set(
            "choices",
            JsonValue::Array(vec![JsonValue::Object(json_obj([
                ("index", JsonValue::from(0u64)),
                ("delta", JsonValue::Object(JsonObject::new())),
                ("finish_reason", JsonValue::from(reason)),
            ]))]),
        );
        if let Some(u) = usage {
            frame.set("usage", chat_usage_json(u));
        }
        self.out
            .push_str(&format_sse_data(&JsonValue::Object(frame)));
        self.out.push_str("data: [DONE]\n\n");
    }

    fn emit_error(
        &mut self,
        message: &str,
        error_type: &str,
        code: Option<&str>,
        usage: Option<&Usage>,
    ) {
        if self.opts.include_usage
            && let Some(u) = usage
        {
            let mut frame = chunk_base(self.opts);
            frame.set("usage", chat_usage_json(u));
            self.out
                .push_str(&format_sse_data(&JsonValue::Object(frame)));
        }
        self.out.push_str(&format_sse_data(&chat_error_payload(
            message, error_type, code,
        )));
    }

    fn has_broken_tool_call(&self) -> bool {
        self.saw_incomplete_tool_call || self.active_call.is_some()
    }

    fn handle_event(&mut self, event: &AdapterEvent) -> Result<(), CodecError> {
        match event {
            AdapterEvent::Heartbeat { .. } => self.out.push_str(": keepalive\n\n"),
            AdapterEvent::TextDelta { text, .. } if !text.is_empty() => {
                self.ensure_role();
                self.emit_delta(json_obj([("content", JsonValue::from(text.as_str()))]));
            }
            AdapterEvent::ThinkingDelta { thinking } if !thinking.is_empty() => {
                self.pending_thinking.push_str(thinking);
                self.ensure_role();
                self.emit_delta(json_obj([(
                    "reasoning_content",
                    JsonValue::from(thinking.as_str()),
                )]));
            }
            AdapterEvent::ReasoningRawDelta { text } if !text.is_empty() => {
                self.ensure_role();
                self.emit_delta(json_obj([(
                    "reasoning_content",
                    JsonValue::from(text.as_str()),
                )]));
            }
            AdapterEvent::ThinkingSignature { signature, .. } => {
                if let Some(sig) = signature.as_str() {
                    self.ensure_role();
                    let entry = JsonValue::Object(json_obj([
                        ("type", JsonValue::from("reasoning.text")),
                        (
                            "text",
                            JsonValue::from(std::mem::take(&mut self.pending_thinking)),
                        ),
                        ("signature", JsonValue::from(sig)),
                        ("format", JsonValue::from("anthropic-claude-v1")),
                        ("index", JsonValue::from(self.next_reasoning_idx)),
                    ]));
                    self.next_reasoning_idx += 1;
                    self.emit_delta(json_obj([(
                        "reasoning_details",
                        JsonValue::Array(vec![entry]),
                    )]));
                }
            }
            AdapterEvent::RedactedThinking { data } => {
                if let Some(red) = data.as_str() {
                    self.ensure_role();
                    let entry = JsonValue::Object(json_obj([
                        ("type", JsonValue::from("reasoning.encrypted")),
                        ("data", JsonValue::from(red)),
                        ("format", JsonValue::from("anthropic-claude-v1")),
                        ("index", JsonValue::from(self.next_reasoning_idx)),
                    ]));
                    self.next_reasoning_idx += 1;
                    self.emit_delta(json_obj([(
                        "reasoning_details",
                        JsonValue::Array(vec![entry]),
                    )]));
                }
            }
            AdapterEvent::ToolCallStart {
                id,
                name,
                provider_metadata,
            } => {
                self.ensure_role();
                let index = self.next_tool_index;
                self.next_tool_index += 1;
                self.active_call = Some(ActiveChatCall {
                    index,
                    id: id.clone(),
                    name: name.clone(),
                    arguments: String::new(),
                    provider_metadata: provider_metadata.clone(),
                });
            }
            AdapterEvent::ToolCallDelta { arguments } => {
                if let Some(call) = &mut self.active_call {
                    check_tool_args_bytes(
                        &call.id,
                        call.arguments.len().saturating_add(arguments.len()),
                        self.opts.limits,
                    )?;
                    call.arguments.push_str(arguments);
                }
            }
            AdapterEvent::ToolCallEnd { incomplete } => {
                if *incomplete {
                    self.active_call = None;
                    self.saw_incomplete_tool_call = true;
                } else if let Some(call) = self.active_call.take() {
                    self.saw_tool_use = true;
                    let tc = build_wire_tool_call(
                        Some(call.index),
                        call.id,
                        call.name,
                        call.arguments,
                        call.provider_metadata,
                    );
                    self.emit_delta(json_obj([("tool_calls", JsonValue::Array(vec![tc]))]));
                }
            }
            AdapterEvent::Done {
                usage, stop_reason, ..
            } => self.handle_done(stop_reason.as_deref(), usage.as_ref()),
            AdapterEvent::Incomplete {
                reason,
                message,
                usage,
                ..
            } => self.handle_incomplete(reason, message.as_deref(), usage.as_ref()),
            AdapterEvent::Error {
                message,
                usage,
                error_type,
                code,
                ..
            } => {
                self.terminated = true;
                self.emit_error(
                    message,
                    error_type.as_deref().unwrap_or("upstream_error"),
                    code.as_deref(),
                    usage.as_ref(),
                );
            }
            _ => {}
        }
        Ok(())
    }

    fn handle_done(&mut self, stop_reason: Option<&str>, usage: Option<&Usage>) {
        self.terminated = true;
        if self.has_broken_tool_call() {
            self.emit_error(
                "upstream stream ended with an incomplete tool call",
                "upstream_error",
                Some("incomplete_tool_call"),
                usage,
            );
            return;
        }
        match stop_reason.map(classify_stop_reason) {
            None | Some(StopReasonClass::Normal) => {
                let finish = if self.saw_tool_use {
                    "tool_calls"
                } else {
                    "stop"
                };
                self.emit_finish(finish, usage);
            }
            Some(StopReasonClass::MaxTokens) => self.emit_finish("length", usage),
            Some(StopReasonClass::ContentFilter) => self.emit_finish("content_filter", usage),
            Some(
                StopReasonClass::MalformedOutput
                | StopReasonClass::Error
                | StopReasonClass::Unknown,
            ) => {
                let raw = stop_reason.unwrap_or("unknown");
                self.emit_error(
                    &format!("upstream stream ended with non-success stop reason ({raw})"),
                    "upstream_error",
                    Some("stream_incomplete"),
                    usage,
                );
            }
        }
    }

    fn handle_incomplete(&mut self, reason: &str, message: Option<&str>, usage: Option<&Usage>) {
        self.terminated = true;
        if self.has_broken_tool_call() {
            self.emit_error(
                message.unwrap_or("upstream stream ended with an incomplete tool call"),
                "upstream_error",
                Some("incomplete_tool_call"),
                usage,
            );
            return;
        }
        match canonical_incomplete_reason(reason) {
            Some("max_output_tokens") => self.emit_finish("length", usage),
            Some("content_filter") => self.emit_finish("content_filter", usage),
            _ => {
                let fallback = format!("upstream stream ended early ({reason})");
                self.emit_error(
                    message.unwrap_or(&fallback),
                    "upstream_error",
                    Some("stream_incomplete"),
                    usage,
                );
            }
        }
    }
}

pub fn encode_chat_sse(
    events: &[AdapterEvent],
    opts: &ChatStreamEncodeOptions,
) -> Result<String, CodecError> {
    let mut enc = ChatSseEncoder::new(opts);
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
            "upstream stream ended without a terminal event",
            "upstream_error",
            Some("stream_incomplete"),
            None,
        );
    }
    Ok(enc.out)
}

struct ChatJsonFolder<'a> {
    opts: &'a ChatStreamEncodeOptions,
    text: String,
    reasoning: String,
    reasoning_details: Vec<JsonValue>,
    tool_calls: Vec<JsonValue>,
    active_call: Option<ActiveChatCall>,
    saw_incomplete_tool_call: bool,
    pending_thinking: String,
    next_reasoning_idx: u64,
    accumulated_bytes: usize,
}

impl<'a> ChatJsonFolder<'a> {
    fn new(opts: &'a ChatStreamEncodeOptions) -> Self {
        Self {
            opts,
            text: String::new(),
            reasoning: String::new(),
            reasoning_details: Vec::new(),
            tool_calls: Vec::new(),
            active_call: None,
            saw_incomplete_tool_call: false,
            pending_thinking: String::new(),
            next_reasoning_idx: 0,
            accumulated_bytes: 0,
        }
    }

    fn charge(&mut self, bytes: usize) -> Result<(), CodecError> {
        self.accumulated_bytes = self.accumulated_bytes.saturating_add(bytes);
        if self.accumulated_bytes > self.opts.limits.max_turn_bytes {
            return Err(CodecError::TurnBytesExceeded {
                actual: self.accumulated_bytes,
                limit: self.opts.limits.max_turn_bytes,
            });
        }
        Ok(())
    }

    fn has_broken_tool_call(&self) -> bool {
        self.saw_incomplete_tool_call || self.active_call.is_some()
    }

    fn step(&mut self, event: &AdapterEvent) -> Result<Option<ChatFoldedOutcome>, CodecError> {
        match event {
            AdapterEvent::TextDelta { text, .. } => {
                self.charge(text.len())?;
                self.text.push_str(text);
            }
            AdapterEvent::ThinkingDelta { thinking } => {
                self.charge(thinking.len())?;
                self.reasoning.push_str(thinking);
                self.pending_thinking.push_str(thinking);
            }
            AdapterEvent::ReasoningRawDelta { text } => {
                self.charge(text.len())?;
                self.reasoning.push_str(text);
            }
            AdapterEvent::ThinkingSignature { signature, .. } => {
                if let Some(sig) = signature.as_str() {
                    self.charge(sig.len())?;
                    self.reasoning_details.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("reasoning.text")),
                        (
                            "text",
                            JsonValue::from(std::mem::take(&mut self.pending_thinking)),
                        ),
                        ("signature", JsonValue::from(sig)),
                        ("format", JsonValue::from("anthropic-claude-v1")),
                        ("index", JsonValue::from(self.next_reasoning_idx)),
                    ])));
                    self.next_reasoning_idx += 1;
                }
            }
            AdapterEvent::RedactedThinking { data } => {
                if let Some(red) = data.as_str() {
                    self.charge(red.len())?;
                    self.reasoning_details.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("reasoning.encrypted")),
                        ("data", JsonValue::from(red)),
                        ("format", JsonValue::from("anthropic-claude-v1")),
                        ("index", JsonValue::from(self.next_reasoning_idx)),
                    ])));
                    self.next_reasoning_idx += 1;
                }
            }
            AdapterEvent::ToolCallStart {
                id,
                name,
                provider_metadata,
            } => {
                self.active_call = Some(ActiveChatCall {
                    index: 0,
                    id: id.clone(),
                    name: name.clone(),
                    arguments: String::new(),
                    provider_metadata: provider_metadata.clone(),
                });
            }
            AdapterEvent::ToolCallDelta { arguments } => {
                if let Some(call) = &self.active_call {
                    check_tool_args_bytes(
                        &call.id,
                        call.arguments.len().saturating_add(arguments.len()),
                        self.opts.limits,
                    )?;
                }
                if self.active_call.is_some() {
                    self.charge(arguments.len())?;
                    if let Some(call) = &mut self.active_call {
                        call.arguments.push_str(arguments);
                    }
                }
            }
            AdapterEvent::ToolCallEnd { incomplete } => {
                if *incomplete {
                    self.active_call = None;
                    self.saw_incomplete_tool_call = true;
                } else if let Some(call) = self.active_call.take() {
                    let tc = build_wire_tool_call(
                        None,
                        call.id,
                        call.name,
                        call.arguments,
                        call.provider_metadata,
                    );
                    self.tool_calls.push(tc);
                }
            }
            AdapterEvent::Done {
                usage, stop_reason, ..
            } => {
                return Ok(Some(
                    self.finish_done(stop_reason.as_deref(), usage.as_ref())?,
                ));
            }
            AdapterEvent::Incomplete {
                reason,
                message,
                usage,
                ..
            } => {
                return Ok(Some(self.finish_incomplete(
                    reason,
                    message.as_deref(),
                    usage.as_ref(),
                )?));
            }
            AdapterEvent::Error {
                message,
                status,
                error_type,
                code,
                ..
            } => {
                return Ok(Some(ChatFoldedOutcome::Error {
                    status: status.unwrap_or(502),
                    body: JsonDoc::from_value(chat_error_payload(
                        message,
                        error_type.as_deref().unwrap_or("upstream_error"),
                        code.as_deref(),
                    )),
                }));
            }
            _ => {}
        }
        Ok(None)
    }

    fn finish_done(
        &mut self,
        stop_reason: Option<&str>,
        usage: Option<&Usage>,
    ) -> Result<ChatFoldedOutcome, CodecError> {
        if self.has_broken_tool_call() {
            return Ok(ChatFoldedOutcome::Error {
                status: 502,
                body: JsonDoc::from_value(chat_error_payload(
                    "upstream stream ended with an incomplete tool call",
                    "upstream_error",
                    Some("incomplete_tool_call"),
                )),
            });
        }
        let finish = match stop_reason.map(classify_stop_reason) {
            None | Some(StopReasonClass::Normal) => {
                if self.tool_calls.is_empty() {
                    "stop"
                } else {
                    "tool_calls"
                }
            }
            Some(StopReasonClass::MaxTokens) => "length",
            Some(StopReasonClass::ContentFilter) => "content_filter",
            Some(
                StopReasonClass::MalformedOutput
                | StopReasonClass::Error
                | StopReasonClass::Unknown,
            ) => {
                let raw = stop_reason.unwrap_or("unknown");
                return Ok(ChatFoldedOutcome::Error {
                    status: 502,
                    body: JsonDoc::from_value(chat_error_payload(
                        &format!("upstream stream ended with non-success stop reason ({raw})"),
                        "upstream_error",
                        Some("stream_incomplete"),
                    )),
                });
            }
        };
        self.build_checked_completion(finish, usage)
    }

    fn finish_incomplete(
        &mut self,
        reason: &str,
        message: Option<&str>,
        usage: Option<&Usage>,
    ) -> Result<ChatFoldedOutcome, CodecError> {
        if self.has_broken_tool_call() {
            return Ok(ChatFoldedOutcome::Error {
                status: 502,
                body: JsonDoc::from_value(chat_error_payload(
                    message.unwrap_or("upstream stream ended with an incomplete tool call"),
                    "upstream_error",
                    Some("incomplete_tool_call"),
                )),
            });
        }
        match canonical_incomplete_reason(reason) {
            Some("max_output_tokens") => self.build_checked_completion("length", usage),
            Some("content_filter") => self.build_checked_completion("content_filter", usage),
            _ => {
                let fallback = format!("upstream stream ended early ({reason})");
                Ok(ChatFoldedOutcome::Error {
                    status: 502,
                    body: JsonDoc::from_value(chat_error_payload(
                        message.unwrap_or(&fallback),
                        "upstream_error",
                        Some("stream_incomplete"),
                    )),
                })
            }
        }
    }

    fn build_checked_completion(
        &mut self,
        finish_reason: &str,
        usage: Option<&Usage>,
    ) -> Result<ChatFoldedOutcome, CodecError> {
        let doc = build_chat_completion_doc(
            self.opts,
            std::mem::take(&mut self.text),
            std::mem::take(&mut self.reasoning),
            std::mem::take(&mut self.reasoning_details),
            std::mem::take(&mut self.tool_calls),
            finish_reason,
            usage,
        );
        check_turn_bytes(&doc, self.opts.limits)?;
        Ok(ChatFoldedOutcome::Completion(doc))
    }
}

pub fn fold_chat_json(
    events: &[AdapterEvent],
    opts: &ChatStreamEncodeOptions,
) -> Result<ChatFoldedOutcome, CodecError> {
    let mut folder = ChatJsonFolder::new(opts);
    for event in events {
        if let Some(outcome) = folder.step(event)? {
            return Ok(outcome);
        }
    }
    Ok(ChatFoldedOutcome::Error {
        status: 502,
        body: JsonDoc::from_value(chat_error_payload(
            "upstream stream ended without a terminal event",
            "upstream_error",
            Some("stream_incomplete"),
        )),
    })
}

fn build_wire_tool_call(
    index: Option<u64>,
    id: String,
    name: String,
    args: String,
    meta: Option<ProviderOpaqueToolCallMetadata>,
) -> JsonValue {
    let args_out = if args.is_empty() {
        "{}".to_owned()
    } else {
        args
    };
    let mut tc = JsonObject::new();
    if let Some(idx) = index {
        tc.set("index", JsonValue::from(idx));
    }
    tc.set("id", JsonValue::from(id));
    tc.set("type", JsonValue::from("function"));
    tc.set(
        "function",
        JsonValue::Object(json_obj([
            ("name", JsonValue::from(name)),
            ("arguments", JsonValue::from(args_out)),
        ])),
    );
    if let Some(sig) = meta
        .and_then(|m| m.google)
        .and_then(|g| g.thought_signature)
    {
        tc.set(
            "extra_content",
            JsonValue::Object(json_obj([(
                "google",
                JsonValue::Object(json_obj([("thought_signature", JsonValue::from(sig))])),
            )])),
        );
    }
    JsonValue::Object(tc)
}

fn build_chat_completion_doc(
    opts: &ChatStreamEncodeOptions,
    text: String,
    reasoning: String,
    reasoning_details: Vec<JsonValue>,
    tool_calls: Vec<JsonValue>,
    finish_reason: &str,
    usage: Option<&Usage>,
) -> JsonDoc {
    let mut message = json_obj([
        ("role", JsonValue::from("assistant")),
        (
            "content",
            if text.is_empty() {
                JsonValue::Null
            } else {
                JsonValue::from(text)
            },
        ),
        ("refusal", JsonValue::Null),
    ]);
    if !reasoning.is_empty() {
        message.set("reasoning_content", JsonValue::from(reasoning));
    }
    if !reasoning_details.is_empty() {
        message.set("reasoning_details", JsonValue::Array(reasoning_details));
    }
    if !tool_calls.is_empty() {
        message.set("tool_calls", JsonValue::Array(tool_calls));
    }

    let mut root = json_obj([
        ("id", JsonValue::from(opts.id.as_str())),
        ("object", JsonValue::from("chat.completion")),
        ("created", JsonValue::from(opts.created)),
        ("model", JsonValue::from(opts.model.as_str())),
        (
            "choices",
            JsonValue::Array(vec![JsonValue::Object(json_obj([
                ("index", JsonValue::from(0u64)),
                ("message", JsonValue::Object(message)),
                ("logprobs", JsonValue::Null),
                ("finish_reason", JsonValue::from(finish_reason)),
            ]))]),
        ),
    ]);
    if let Some(u) = usage {
        root.set("usage", chat_usage_json(u));
    }
    JsonDoc::from_value(JsonValue::Object(root))
}
