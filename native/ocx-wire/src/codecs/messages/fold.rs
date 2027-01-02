use crate::codecs::common::{
    CodecError, StopReasonClass, canonical_incomplete_reason, check_tool_args_bytes,
    check_turn_bytes, classify_stop_reason, json_obj,
};
use crate::codecs::messages::decode::anthropic_usage_json;
use crate::codecs::messages::stream::MessagesStreamEncodeOptions;
use crate::ir::{AdapterEvent, Usage, WebSearchStatus};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, PartialEq)]
pub enum MessagesFoldedOutcome {
    Message(JsonDoc),
    Error { status: u16, body: JsonDoc },
}

pub fn anthropic_error_type(status: u16) -> &'static str {
    match status {
        400 => "invalid_request_error",
        401 => "authentication_error",
        402 => "billing_error",
        403 => "permission_error",
        404 => "not_found_error",
        409 => "conflict_error",
        413 => "request_too_large",
        429 => "rate_limit_error",
        504 => "timeout_error",
        529 => "overloaded_error",
        s if s >= 500 => "api_error",
        _ => "invalid_request_error",
    }
}

pub(crate) fn anthropic_error_payload(
    status: u16,
    message: &str,
    error_type: Option<&str>,
    code: Option<&str>,
) -> JsonValue {
    let mut err = json_obj([
        (
            "type",
            JsonValue::from(error_type.unwrap_or_else(|| anthropic_error_type(status))),
        ),
        ("message", JsonValue::from(message)),
    ]);
    if let Some(c) = code {
        err.set("code", JsonValue::from(c));
    }
    JsonValue::Object(json_obj([
        ("type", JsonValue::from("error")),
        ("error", JsonValue::Object(err)),
    ]))
}

struct MessagesJsonFolder<'a> {
    opts: &'a MessagesStreamEncodeOptions,
    blocks: Vec<JsonValue>,
    text_buf: String,
    thinking_buf: String,
    thinking_sig: Option<String>,
    active_call: Option<(String, String, String)>,
    saw_tool_use: bool,
    saw_incomplete_tool_call: bool,
    web_search_requests: u64,
    accumulated_bytes: usize,
}

impl<'a> MessagesJsonFolder<'a> {
    fn new(opts: &'a MessagesStreamEncodeOptions) -> Self {
        Self {
            opts,
            blocks: Vec::new(),
            text_buf: String::new(),
            thinking_buf: String::new(),
            thinking_sig: None,
            active_call: None,
            saw_tool_use: false,
            saw_incomplete_tool_call: false,
            web_search_requests: 0,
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

    fn flush_text(&mut self) {
        if !self.text_buf.is_empty() {
            self.blocks.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("text")),
                ("text", JsonValue::from(std::mem::take(&mut self.text_buf))),
            ])));
        }
    }

    fn flush_thinking(&mut self) {
        if !self.thinking_buf.is_empty() || self.thinking_sig.is_some() {
            let mut b = json_obj([
                ("type", JsonValue::from("thinking")),
                (
                    "thinking",
                    JsonValue::from(std::mem::take(&mut self.thinking_buf)),
                ),
            ]);
            if let Some(s) = self.thinking_sig.take() {
                b.set("signature", JsonValue::from(s));
            }
            self.blocks.push(JsonValue::Object(b));
        }
    }

    fn step(&mut self, event: &AdapterEvent) -> Result<Option<MessagesFoldedOutcome>, CodecError> {
        match event {
            AdapterEvent::TextDelta { text, .. } => {
                self.charge(text.len())?;
                self.flush_thinking();
                self.text_buf.push_str(text);
            }
            AdapterEvent::ThinkingDelta { thinking } => {
                self.charge(thinking.len())?;
                self.flush_text();
                self.thinking_buf.push_str(thinking);
            }
            AdapterEvent::ReasoningRawDelta { text } => {
                self.charge(text.len())?;
                self.flush_text();
                self.thinking_buf.push_str(text);
            }
            AdapterEvent::ThinkingSignature { signature, .. } => {
                if let Some(s) = signature.as_str() {
                    self.charge(s.len())?;
                    self.thinking_sig = Some(s.to_owned());
                    self.flush_thinking();
                }
            }
            AdapterEvent::RedactedThinking { data } => {
                self.flush_text();
                if let Some(d) = data.as_str() {
                    self.charge(d.len())?;
                    self.blocks.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("redacted_thinking")),
                        ("data", JsonValue::from(d)),
                    ])));
                }
            }
            AdapterEvent::ToolCallStart { id, name, .. } => {
                self.flush_text();
                self.flush_thinking();
                self.active_call = Some((id.clone(), name.clone(), String::new()));
            }
            AdapterEvent::ToolCallDelta { arguments } => {
                if let Some((ref id, _, ref buf)) = self.active_call {
                    check_tool_args_bytes(
                        id,
                        buf.len().saturating_add(arguments.len()),
                        self.opts.limits,
                    )?;
                }
                if self.active_call.is_some() {
                    self.charge(arguments.len())?;
                    if let Some((_, _, ref mut buf)) = self.active_call {
                        buf.push_str(arguments);
                    }
                }
            }
            AdapterEvent::ToolCallEnd { incomplete } => {
                if *incomplete {
                    self.active_call = None;
                    self.saw_incomplete_tool_call = true;
                } else if let Some((id, name, args)) = self.active_call.take() {
                    self.saw_tool_use = true;
                    let input_val = if args.is_empty() {
                        JsonValue::Object(JsonObject::new())
                    } else {
                        JsonDoc::parse_str(&args)
                            .map(JsonDoc::into_value)
                            .unwrap_or_else(|_| JsonValue::Object(JsonObject::new()))
                    };
                    self.blocks.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("tool_use")),
                        ("id", JsonValue::from(id)),
                        ("name", JsonValue::from(name)),
                        ("input", input_val),
                    ])));
                }
            }
            AdapterEvent::WebSearchCallEnd { status, .. }
                if *status != Some(WebSearchStatus::Failed) =>
            {
                self.web_search_requests += 1;
            }
            AdapterEvent::Done {
                usage,
                stop_reason,
                end_turn,
                ..
            } => {
                return Ok(Some(self.finish_done(
                    stop_reason.as_deref(),
                    *end_turn,
                    usage.as_ref(),
                )?));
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
                let st = status.unwrap_or(529);
                return Ok(Some(MessagesFoldedOutcome::Error {
                    status: st,
                    body: JsonDoc::from_value(anthropic_error_payload(
                        st,
                        message,
                        error_type.as_deref(),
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
        end_turn: Option<bool>,
        usage: Option<&Usage>,
    ) -> Result<MessagesFoldedOutcome, CodecError> {
        if self.has_broken_tool_call() {
            return Ok(MessagesFoldedOutcome::Error {
                status: 529,
                body: JsonDoc::from_value(anthropic_error_payload(
                    529,
                    "upstream stream ended with an incomplete tool call",
                    Some("overloaded_error"),
                    Some("incomplete_tool_call"),
                )),
            });
        }
        if end_turn == Some(false) && !self.saw_tool_use {
            return Ok(MessagesFoldedOutcome::Error {
                status: 529,
                body: JsonDoc::from_value(anthropic_error_payload(
                    529,
                    "upstream turn ended without a final answer",
                    Some("overloaded_error"),
                    None,
                )),
            });
        }
        self.flush_text();
        self.flush_thinking();
        let sr = match stop_reason.map(classify_stop_reason) {
            None | Some(StopReasonClass::Normal) => {
                if self.saw_tool_use {
                    "tool_use"
                } else {
                    "end_turn"
                }
            }
            Some(StopReasonClass::MaxTokens) => "max_tokens",
            Some(StopReasonClass::ContentFilter) => "refusal",
            Some(
                StopReasonClass::MalformedOutput
                | StopReasonClass::Error
                | StopReasonClass::Unknown,
            ) => {
                let raw = stop_reason.unwrap_or("unknown");
                return Ok(MessagesFoldedOutcome::Error {
                    status: 529,
                    body: JsonDoc::from_value(anthropic_error_payload(
                        529,
                        &format!("upstream response ended with non-success stop reason ({raw})"),
                        Some("overloaded_error"),
                        None,
                    )),
                });
            }
        };
        self.build_checked_message(sr, usage)
    }

    fn finish_incomplete(
        &mut self,
        reason: &str,
        message: Option<&str>,
        usage: Option<&Usage>,
    ) -> Result<MessagesFoldedOutcome, CodecError> {
        if self.has_broken_tool_call() {
            return Ok(MessagesFoldedOutcome::Error {
                status: 529,
                body: JsonDoc::from_value(anthropic_error_payload(
                    529,
                    message.unwrap_or("upstream stream ended with an incomplete tool call"),
                    Some("overloaded_error"),
                    Some("incomplete_tool_call"),
                )),
            });
        }
        match canonical_incomplete_reason(reason) {
            Some("max_output_tokens") => {
                self.flush_text();
                self.flush_thinking();
                self.build_checked_message("max_tokens", usage)
            }
            Some("content_filter") => {
                self.flush_text();
                self.flush_thinking();
                self.build_checked_message("refusal", usage)
            }
            _ => {
                let fallback = format!("upstream response was incomplete ({reason})");
                Ok(MessagesFoldedOutcome::Error {
                    status: 529,
                    body: JsonDoc::from_value(anthropic_error_payload(
                        529,
                        message.unwrap_or(&fallback),
                        Some("overloaded_error"),
                        None,
                    )),
                })
            }
        }
    }

    fn build_checked_message(
        &mut self,
        stop_reason: &str,
        usage: Option<&Usage>,
    ) -> Result<MessagesFoldedOutcome, CodecError> {
        let doc = build_message_doc(
            self.opts,
            std::mem::take(&mut self.blocks),
            stop_reason,
            usage,
            self.web_search_requests,
        );
        check_turn_bytes(&doc, self.opts.limits)?;
        Ok(MessagesFoldedOutcome::Message(doc))
    }
}

pub fn fold_messages_json(
    events: &[AdapterEvent],
    opts: &MessagesStreamEncodeOptions,
) -> Result<MessagesFoldedOutcome, CodecError> {
    let mut folder = MessagesJsonFolder::new(opts);
    for event in events {
        if let Some(outcome) = folder.step(event)? {
            return Ok(outcome);
        }
    }
    Ok(MessagesFoldedOutcome::Error {
        status: 529,
        body: JsonDoc::from_value(anthropic_error_payload(
            529,
            "upstream stream ended without a terminal event",
            Some("overloaded_error"),
            None,
        )),
    })
}

fn build_message_doc(
    opts: &MessagesStreamEncodeOptions,
    content: Vec<JsonValue>,
    stop_reason: &str,
    usage: Option<&Usage>,
    web_search_requests: u64,
) -> JsonDoc {
    JsonDoc::from_value(JsonValue::Object(json_obj([
        ("id", JsonValue::from(opts.id.as_str())),
        ("type", JsonValue::from("message")),
        ("role", JsonValue::from("assistant")),
        ("content", JsonValue::Array(content)),
        ("model", JsonValue::from(opts.model.as_str())),
        ("stop_reason", JsonValue::from(stop_reason)),
        ("stop_sequence", JsonValue::Null),
        ("usage", anthropic_usage_json(usage, web_search_requests)),
    ])))
}
