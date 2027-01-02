#![forbid(unsafe_code)]

//! Pure HTTP JSON/SSE translation and eligibility checks for local Antigravity ACP fallback.
//!
//! Only text-only, tool-free, stateless turns without unhonorable output controls targeting
//! Antigravity-supported Gemini or Claude models on `/v1/responses`, `/v1/chat/completions`,
//! or `/v1/messages` are admitted. Everything else is declined so `ocx-child` preserves the
//! original `503 home_unreachable` answer.

use std::io::{self, Write};

use ocx_acp::options::is_requested_model_supported_family;
use ocx_acp::pool::ChatMessage;
use ocx_acp::protocol::AcpUsage;
use ocx_acp::types::{TurnOutcome, TurnStopReason};
use serde_json::{Value, json};

use crate::http_wire::{HttpRequestHead, write_json_response};
use crate::platform::{now_epoch_ms, random_hex};

pub const ACP_FALLBACK_HEADER: &str = "x-opencodex-acp-fallback";
pub const ACP_FALLBACK_ACCOUNT_HEADER: &str = "x-opencodex-acp-account";
const MAX_FALLBACK_BODY_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FallbackEndpoint {
    Responses,
    ChatCompletions,
    Messages,
}

impl FallbackEndpoint {
    pub fn from_method_and_path(method: &str, path: &str) -> Option<Self> {
        if method != "POST" {
            return None;
        }
        match path {
            "/v1/responses" => Some(Self::Responses),
            "/v1/chat/completions" => Some(Self::ChatCompletions),
            "/v1/messages" => Some(Self::Messages),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EligibilityError {
    UnsupportedEndpoint,
    BodyTooLarge,
    InvalidJson,
    MissingModel,
    ModelNotEligible,
    ToolsNotSupported,
    NonTextContentNotSupported,
    UnsupportedOption,
    EmptyConversation,
}

#[derive(Debug, Clone)]
pub struct ParsedFallbackTurn {
    pub endpoint: FallbackEndpoint,
    pub requested_model: String,
    pub bare_model: String,
    pub reasoning_effort: Option<String>,
    pub system_prompt: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub stream: bool,
    pub include_usage: bool,
    pub raw_body: Value,
}

impl ParsedFallbackTurn {
    /// The Home owns both native and proxy-managed Persistent. A local account
    /// cannot replace it, even on an otherwise eligible text-only request.
    /// Cancellation watches also cover ordinary summaries, so the watch alone
    /// cannot decide which turns are allowed to fall back.
    pub(crate) fn requires_persistent_home(&self, req: &HttpRequestHead) -> bool {
        if self.endpoint != FallbackEndpoint::Responses {
            return false;
        }
        let body = &self.raw_body;
        if matches!(
            self.reasoning_effort.as_deref(),
            Some("disabled" | "persistent")
        ) || body["reasoning_effort"] == "persistent"
            || body.pointer("/reasoning/experimental/persistent").is_some()
        {
            return true;
        }

        const META: &str = "x-codex-turn-metadata";
        let metadata = body["client_metadata"][META].as_str();
        req.headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case(META))
            .map(|(_, value)| value.as_str())
            .chain(metadata)
            .any(|value| {
                serde_json::from_str::<Value>(value)
                    .is_ok_and(|turn| turn["reasoning_effort"] == "persistent")
            })
    }
}

/// Return the bare Gemini/Claude model id if `model` is eligible for local Antigravity ACP.
///
/// Accepts `antigravity-acp/<model>`, `antigravity/<model>`, or an unprefixed `<model>` whose
/// bare id belongs to the supported Gemini/Claude families. Any other `provider/<model>` prefix
/// is rejected so explicitly routed non-Antigravity requests never silently switch providers.
pub fn eligible_antigravity_model(model: &str) -> Option<String> {
    let trimmed = model.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
        return None;
    }
    let bare = match trimmed.split_once('/') {
        Some((prefix, rest)) => {
            if prefix.eq_ignore_ascii_case("antigravity-acp")
                || prefix.eq_ignore_ascii_case("antigravity")
            {
                rest.trim()
            } else {
                return None;
            }
        }
        None => trimmed,
    };
    if bare.contains('/') || !is_requested_model_supported_family(bare) {
        return None;
    }
    Some(bare.to_owned())
}

fn has_unsupported_tools(obj: &serde_json::Map<String, Value>) -> bool {
    let has_tools = obj.get("tools").is_some_and(|v| match v {
        Value::Null => false,
        Value::Array(arr) => !arr.is_empty(),
        _ => true,
    });
    let has_functions = obj.get("functions").is_some_and(|v| match v {
        Value::Null => false,
        Value::Array(arr) => !arr.is_empty(),
        _ => true,
    });
    if has_tools || has_functions {
        return true;
    }
    // Allow harmless `"none"` or `"auto"` when no tools/functions are declared; reject anything
    // that forces a tool call (e.g. `"required"`, `"any"`, or a tool-choice object).
    for key in ["tool_choice", "function_call"] {
        if let Some(choice) = obj.get(key)
            && !choice.is_null()
            && !matches!(choice.as_str(), Some("none" | "auto"))
        {
            return true;
        }
    }
    false
}

fn has_non_text_modalities(obj: &serde_json::Map<String, Value>) -> bool {
    let Some(modalities) = obj.get("modalities") else {
        return false;
    };
    match modalities {
        Value::Null => false,
        Value::Array(arr) => arr.iter().any(|m| m.as_str() != Some("text")),
        _ => true,
    }
}

/// Reject stateful conversation refs and output/sampling controls ACP cannot honor, so the caller
/// gets the normal `503 home_unreachable` rather than a silently altered or context-less answer.
///
/// Requested token limits (`max_tokens`, `max_output_tokens`, `max_completion_tokens`) are
/// accepted without enforcement, matching Home's own `agy-acp` adapter (and required by every
/// valid Anthropic `/v1/messages` request).
fn has_unsupported_options(
    endpoint: FallbackEndpoint,
    obj: &serde_json::Map<String, Value>,
) -> bool {
    // Server-side conversation state and stored prompt templates: answering locally would drop
    // earlier context or template instructions.
    for key in ["previous_response_id", "conversation", "prompt"] {
        if obj.get(key).is_some_and(|v| !v.is_null()) {
            return true;
        }
    }
    if endpoint == FallbackEndpoint::Responses
        && obj.get("background").and_then(Value::as_bool) == Some(true)
    {
        return true;
    }
    // Structured output formats and stop/multi-choice controls ACP cannot enforce.
    for key in ["output_format", "structured_outputs"] {
        if obj.get(key).is_some_and(|v| !v.is_null()) {
            return true;
        }
    }
    if endpoint == FallbackEndpoint::Messages
        && let Some(out_cfg) = obj.get("output_config").and_then(Value::as_object)
        && (out_cfg.get("format").is_some_and(|v| !v.is_null())
            || out_cfg.get("output_format").is_some_and(|v| !v.is_null()))
    {
        return true;
    }
    for key in ["stop", "stop_sequences"] {
        if let Some(v) = obj.get(key)
            && match v {
                Value::Null => false,
                Value::Array(arr) => !arr.is_empty(),
                Value::String(s) => !s.is_empty(),
                _ => true,
            }
        {
            return true;
        }
    }
    if let Some(n) = obj.get("n")
        && !n.is_null()
        && n.as_u64() != Some(1)
    {
        return true;
    }
    if let Some(rf) = obj.get("response_format")
        && !rf.is_null()
    {
        let is_plain_text = rf
            .as_object()
            .is_some_and(|m| m.get("type").and_then(Value::as_str) == Some("text") && m.len() == 1);
        if !is_plain_text {
            return true;
        }
    }
    if endpoint == FallbackEndpoint::Responses
        && let Some(text_cfg) = obj.get("text")
        && !text_cfg.is_null()
    {
        let Some(text_obj) = text_cfg.as_object() else {
            return true;
        };
        if let Some(fmt) = text_obj.get("format")
            && !fmt.is_null()
        {
            let is_plain_text = fmt.as_object().is_some_and(|m| {
                m.get("type").and_then(Value::as_str) == Some("text") && m.len() == 1
            });
            if !is_plain_text {
                return true;
            }
        }
    }
    false
}

fn extract_text_content(value: &Value) -> Result<String, EligibilityError> {
    match value {
        Value::String(s) => Ok(s.clone()),
        Value::Array(parts) => {
            let mut out = String::new();
            for part in parts {
                let obj = part
                    .as_object()
                    .ok_or(EligibilityError::NonTextContentNotSupported)?;
                let kind = obj
                    .get("type")
                    .and_then(Value::as_str)
                    .ok_or(EligibilityError::NonTextContentNotSupported)?;
                match kind {
                    "text" | "input_text" | "output_text" => {
                        let text = obj
                            .get("text")
                            .and_then(Value::as_str)
                            .ok_or(EligibilityError::NonTextContentNotSupported)?;
                        if !out.is_empty() && !text.is_empty() {
                            out.push('\n');
                        }
                        out.push_str(text);
                    }
                    "tool_use" | "tool_result" | "function_call" | "function_call_output" => {
                        return Err(EligibilityError::ToolsNotSupported);
                    }
                    _ => return Err(EligibilityError::NonTextContentNotSupported),
                }
            }
            Ok(out)
        }
        _ => Err(EligibilityError::NonTextContentNotSupported),
    }
}

fn append_system(dst: &mut Option<String>, text: String) {
    if text.trim().is_empty() {
        return;
    }
    match dst {
        Some(existing) => {
            existing.push_str("\n\n");
            existing.push_str(&text);
        }
        None => *dst = Some(text),
    }
}

fn parse_chat_or_messages_list(
    raw_messages: &[Value],
    allow_system_roles: bool,
    system_prompt: &mut Option<String>,
) -> Result<Vec<ChatMessage>, EligibilityError> {
    let mut messages = Vec::with_capacity(raw_messages.len());
    for item in raw_messages {
        let obj = item.as_object().ok_or(EligibilityError::InvalidJson)?;
        if obj.get("tool_calls").is_some_and(|v| !v.is_null())
            || obj.get("function_call").is_some_and(|v| !v.is_null())
        {
            return Err(EligibilityError::ToolsNotSupported);
        }
        let role = obj
            .get("role")
            .and_then(Value::as_str)
            .ok_or(EligibilityError::InvalidJson)?;
        let content_val = obj.get("content").ok_or(EligibilityError::InvalidJson)?;
        let text = extract_text_content(content_val)?;
        match role {
            "system" | "developer" if allow_system_roles => append_system(system_prompt, text),
            "user" => messages.push(ChatMessage::user(text)),
            "assistant" => messages.push(ChatMessage::assistant(text)),
            "tool" | "function" => return Err(EligibilityError::ToolsNotSupported),
            _ => return Err(EligibilityError::NonTextContentNotSupported),
        }
    }
    Ok(messages)
}

fn parse_responses_input(
    input: &Value,
    system_prompt: &mut Option<String>,
) -> Result<Vec<ChatMessage>, EligibilityError> {
    match input {
        Value::String(s) => Ok(vec![ChatMessage::user(s.clone())]),
        Value::Array(items) => {
            let mut messages = Vec::with_capacity(items.len());
            for item in items {
                let obj = item.as_object().ok_or(EligibilityError::InvalidJson)?;
                if let Some(kind) = obj.get("type").and_then(Value::as_str) {
                    match kind {
                        "message" => {}
                        "function_call"
                        | "function_call_output"
                        | "computer_call"
                        | "computer_call_output"
                        | "mcp_call" => return Err(EligibilityError::ToolsNotSupported),
                        _ => return Err(EligibilityError::NonTextContentNotSupported),
                    }
                }
                let role = obj
                    .get("role")
                    .and_then(Value::as_str)
                    .ok_or(EligibilityError::InvalidJson)?;
                let content_val = obj.get("content").ok_or(EligibilityError::InvalidJson)?;
                let text = extract_text_content(content_val)?;
                match role {
                    "system" | "developer" => append_system(system_prompt, text),
                    "user" => messages.push(ChatMessage::user(text)),
                    "assistant" => messages.push(ChatMessage::assistant(text)),
                    _ => return Err(EligibilityError::NonTextContentNotSupported),
                }
            }
            Ok(messages)
        }
        _ => Err(EligibilityError::NonTextContentNotSupported),
    }
}

/// Parse and validate an inbound HTTP request for local Antigravity ACP fallback eligibility.
pub fn parse_fallback_request(
    method: &str,
    path: &str,
    body: &[u8],
) -> Result<ParsedFallbackTurn, EligibilityError> {
    let endpoint = FallbackEndpoint::from_method_and_path(method, path)
        .ok_or(EligibilityError::UnsupportedEndpoint)?;
    if body.len() > MAX_FALLBACK_BODY_BYTES {
        return Err(EligibilityError::BodyTooLarge);
    }
    let raw_body: Value =
        serde_json::from_slice(body).map_err(|_| EligibilityError::InvalidJson)?;
    let obj = raw_body.as_object().ok_or(EligibilityError::InvalidJson)?;
    let requested_model = obj
        .get("model")
        .and_then(Value::as_str)
        .ok_or(EligibilityError::MissingModel)?
        .trim()
        .to_owned();
    let bare_model =
        eligible_antigravity_model(&requested_model).ok_or(EligibilityError::ModelNotEligible)?;
    if has_unsupported_tools(obj) {
        return Err(EligibilityError::ToolsNotSupported);
    }
    if has_non_text_modalities(obj) {
        return Err(EligibilityError::NonTextContentNotSupported);
    }
    if has_unsupported_options(endpoint, obj) {
        return Err(EligibilityError::UnsupportedOption);
    }
    let stream = obj.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let include_usage = obj
        .get("stream_options")
        .and_then(Value::as_object)
        .and_then(|o| o.get("include_usage"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut system_prompt = None;
    let (messages, reasoning_effort) = match endpoint {
        FallbackEndpoint::ChatCompletions => {
            let raw_msgs = obj
                .get("messages")
                .and_then(Value::as_array)
                .ok_or(EligibilityError::InvalidJson)?;
            let msgs = parse_chat_or_messages_list(raw_msgs, true, &mut system_prompt)?;
            let effort = obj
                .get("reasoning_effort")
                .and_then(Value::as_str)
                .or_else(|| {
                    obj.get("reasoning")
                        .and_then(Value::as_object)
                        .and_then(|r| r.get("effort"))
                        .and_then(Value::as_str)
                })
                .map(str::to_owned);
            (msgs, effort)
        }
        FallbackEndpoint::Responses => {
            if let Some(instr) = obj.get("instructions")
                && !instr.is_null()
            {
                let text = instr.as_str().ok_or(EligibilityError::UnsupportedOption)?;
                append_system(&mut system_prompt, text.to_owned());
            }
            let input = obj.get("input").ok_or(EligibilityError::InvalidJson)?;
            let msgs = parse_responses_input(input, &mut system_prompt)?;
            let effort = obj
                .get("reasoning")
                .and_then(Value::as_object)
                .and_then(|r| r.get("effort"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            (msgs, effort)
        }
        FallbackEndpoint::Messages => {
            if let Some(sys) = obj.get("system")
                && !sys.is_null()
            {
                append_system(&mut system_prompt, extract_text_content(sys)?);
            }
            let raw_msgs = obj
                .get("messages")
                .and_then(Value::as_array)
                .ok_or(EligibilityError::InvalidJson)?;
            let msgs = parse_chat_or_messages_list(raw_msgs, false, &mut system_prompt)?;
            let effort = obj
                .get("output_config")
                .and_then(Value::as_object)
                .and_then(|c| c.get("effort"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            (msgs, effort)
        }
    };
    if messages.is_empty() {
        return Err(EligibilityError::EmptyConversation);
    }
    Ok(ParsedFallbackTurn {
        endpoint,
        requested_model,
        bare_model,
        reasoning_effort,
        system_prompt,
        messages,
        stream,
        include_usage,
        raw_body,
    })
}

fn usage_counts(usage: Option<&AcpUsage>) -> (u64, u64) {
    usage.map_or((0, 0), |u| (u.input_tokens, u.output_tokens))
}

fn chat_finish_reason(stop: TurnStopReason) -> &'static str {
    match stop {
        TurnStopReason::ToolUse => "tool_calls",
        TurnStopReason::EndTurn => "stop",
        TurnStopReason::MaxTokens => "length",
        TurnStopReason::Refusal => "content_filter",
    }
}

fn messages_stop_reason(stop: TurnStopReason) -> &'static str {
    match stop {
        TurnStopReason::ToolUse => "tool_use",
        TurnStopReason::EndTurn => "end_turn",
        TurnStopReason::MaxTokens => "max_tokens",
        TurnStopReason::Refusal => "refusal",
    }
}

fn responses_terminal_meta(stop: TurnStopReason) -> (&'static str, &'static str, Value) {
    match stop {
        TurnStopReason::ToolUse | TurnStopReason::EndTurn => {
            ("completed", "response.completed", Value::Null)
        }
        TurnStopReason::MaxTokens => (
            "incomplete",
            "response.incomplete",
            json!({ "reason": "max_output_tokens" }),
        ),
        TurnStopReason::Refusal => (
            "incomplete",
            "response.incomplete",
            json!({ "reason": "content_filter" }),
        ),
    }
}

fn format_json_body(
    endpoint: FallbackEndpoint,
    model: &str,
    outcome: &TurnOutcome,
    id_suffix: &str,
    created_sec: u64,
) -> Value {
    let (input_tokens, output_tokens) = usage_counts(outcome.usage.as_ref());
    match endpoint {
        FallbackEndpoint::ChatCompletions => {
            let mut msg = json!({ "role": "assistant", "content": outcome.text });
            if !outcome.thinking.is_empty()
                && let Some(map) = msg.as_object_mut()
            {
                map.insert("reasoning_content".to_owned(), json!(outcome.thinking));
            }
            json!({
                "id": format!("chatcmpl-acp-{id_suffix}"),
                "object": "chat.completion",
                "created": created_sec,
                "model": model,
                "choices": [{
                    "index": 0,
                    "message": msg,
                    "finish_reason": chat_finish_reason(outcome.stop_reason),
                }],
                "usage": {
                    "prompt_tokens": input_tokens,
                    "completion_tokens": output_tokens,
                    "total_tokens": input_tokens.saturating_add(output_tokens),
                }
            })
        }
        FallbackEndpoint::Responses => {
            let (status, _, incomplete_details) = responses_terminal_meta(outcome.stop_reason);
            let item_status = if outcome.stop_reason == TurnStopReason::EndTurn {
                "completed"
            } else {
                "incomplete"
            };
            json!({
                "id": format!("resp_acp_{id_suffix}"),
                "object": "response",
                "created_at": created_sec,
                "status": status,
                "incomplete_details": incomplete_details,
                "model": model,
                "output": [{
                    "id": format!("msg_acp_{id_suffix}"),
                    "type": "message",
                    "status": item_status,
                    "role": "assistant",
                    "content": [{
                        "type": "output_text",
                        "text": outcome.text,
                        "annotations": [],
                    }],
                }],
                "output_text": outcome.text,
                "usage": {
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "total_tokens": input_tokens.saturating_add(output_tokens),
                }
            })
        }
        FallbackEndpoint::Messages => {
            let mut content = Vec::new();
            if !outcome.thinking.is_empty() {
                content.push(json!({ "type": "thinking", "thinking": outcome.thinking }));
            }
            content.push(json!({ "type": "text", "text": outcome.text }));
            json!({
                "id": format!("msg_acp_{id_suffix}"),
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": content,
                "stop_reason": messages_stop_reason(outcome.stop_reason),
                "stop_sequence": Value::Null,
                "usage": {
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                }
            })
        }
    }
}

fn sanitize_header_account_id(account_id: &str) -> String {
    let cleaned: String = account_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '@'))
        .take(128)
        .collect();
    if cleaned.is_empty() {
        "local".to_owned()
    } else {
        cleaned
    }
}

fn write_sse_event<W: Write>(writer: &mut W, name: &str, data: &Value) -> io::Result<()> {
    write!(writer, "event: {name}\ndata: {data}\n\n")
}

/// Write an HTTP 200 JSON or spec-complete SSE response for a locally executed ACP fallback turn.
pub fn write_fallback_http_response<W: Write>(
    writer: &mut W,
    endpoint: FallbackEndpoint,
    stream: bool,
    include_usage: bool,
    model: &str,
    account_id: &str,
    outcome: &TurnOutcome,
) -> io::Result<()> {
    if outcome.stop_reason == TurnStopReason::ToolUse {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Local ACP fallback does not accept tool turns.",
        ));
    }
    let safe_account = sanitize_header_account_id(account_id);
    let id_suffix = random_hex(8).unwrap_or_else(|_| "0000000000000000".to_owned());
    let created_sec = now_epoch_ms() / 1000;
    let body_val = format_json_body(endpoint, model, outcome, &id_suffix, created_sec);
    if !stream {
        let bytes = serde_json::to_vec(&body_val).unwrap_or_default();
        return write_json_response(
            writer,
            200,
            "OK",
            &[
                ("Cache-Control", "no-store"),
                (ACP_FALLBACK_HEADER, "local"),
                (ACP_FALLBACK_ACCOUNT_HEADER, &safe_account),
            ],
            &bytes,
        );
    }

    let (input_tokens, output_tokens) = usage_counts(outcome.usage.as_ref());
    write!(
        writer,
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store\r\n{ACP_FALLBACK_HEADER}: local\r\n{ACP_FALLBACK_ACCOUNT_HEADER}: {safe_account}\r\nConnection: close\r\n\r\n"
    )?;
    match endpoint {
        FallbackEndpoint::ChatCompletions => {
            let cid = format!("chatcmpl-acp-{id_suffix}");
            let mut sent_role = false;
            if !outcome.thinking.is_empty() {
                sent_role = true;
                let chunk = json!({
                    "id": cid, "object": "chat.completion.chunk", "created": created_sec, "model": model,
                    "choices": [{ "index": 0, "delta": { "role": "assistant", "reasoning_content": outcome.thinking }, "finish_reason": Value::Null }],
                });
                write!(writer, "data: {chunk}\n\n")?;
            }
            if !outcome.text.is_empty() || !sent_role {
                let delta = if sent_role {
                    json!({ "content": outcome.text })
                } else {
                    json!({ "role": "assistant", "content": outcome.text })
                };
                let chunk = json!({
                    "id": cid, "object": "chat.completion.chunk", "created": created_sec, "model": model,
                    "choices": [{ "index": 0, "delta": delta, "finish_reason": Value::Null }],
                });
                write!(writer, "data: {chunk}\n\n")?;
            }
            let stop_chunk = json!({
                "id": cid, "object": "chat.completion.chunk", "created": created_sec, "model": model,
                "choices": [{ "index": 0, "delta": {}, "finish_reason": chat_finish_reason(outcome.stop_reason) }],
            });
            write!(writer, "data: {stop_chunk}\n\n")?;
            if include_usage {
                let usage_chunk = json!({
                    "id": cid, "object": "chat.completion.chunk", "created": created_sec, "model": model,
                    "choices": [],
                    "usage": {
                        "prompt_tokens": input_tokens,
                        "completion_tokens": output_tokens,
                        "total_tokens": input_tokens.saturating_add(output_tokens),
                    }
                });
                write!(writer, "data: {usage_chunk}\n\n")?;
            }
            write!(writer, "data: [DONE]\n\n")?;
        }
        FallbackEndpoint::Responses => {
            let resp_id = format!("resp_acp_{id_suffix}");
            let msg_id = format!("msg_acp_{id_suffix}");
            let mut seq = 0u64;
            let mut next_seq = || {
                let cur = seq;
                seq += 1;
                cur
            };
            let in_progress = json!({
                "id": resp_id, "object": "response", "created_at": created_sec,
                "status": "in_progress", "model": model, "output": [],
            });
            write_sse_event(
                writer,
                "response.created",
                &json!({ "type": "response.created", "sequence_number": next_seq(), "response": in_progress }),
            )?;
            write_sse_event(
                writer,
                "response.in_progress",
                &json!({ "type": "response.in_progress", "sequence_number": next_seq(), "response": in_progress }),
            )?;
            write_sse_event(
                writer,
                "response.output_item.added",
                &json!({
                    "type": "response.output_item.added",
                    "sequence_number": next_seq(),
                    "output_index": 0,
                    "item": { "id": msg_id, "type": "message", "status": "in_progress", "role": "assistant", "content": [] },
                }),
            )?;
            write_sse_event(
                writer,
                "response.content_part.added",
                &json!({
                    "type": "response.content_part.added",
                    "sequence_number": next_seq(),
                    "item_id": msg_id, "output_index": 0, "content_index": 0,
                    "part": { "type": "output_text", "text": "", "annotations": [] },
                }),
            )?;
            if !outcome.text.is_empty() {
                write_sse_event(
                    writer,
                    "response.output_text.delta",
                    &json!({
                        "type": "response.output_text.delta",
                        "sequence_number": next_seq(),
                        "item_id": msg_id, "output_index": 0, "content_index": 0,
                        "delta": outcome.text,
                    }),
                )?;
            }
            write_sse_event(
                writer,
                "response.output_text.done",
                &json!({
                    "type": "response.output_text.done",
                    "sequence_number": next_seq(),
                    "item_id": msg_id, "output_index": 0, "content_index": 0,
                    "text": outcome.text,
                }),
            )?;
            let done_part =
                json!({ "type": "output_text", "text": outcome.text, "annotations": [] });
            write_sse_event(
                writer,
                "response.content_part.done",
                &json!({
                    "type": "response.content_part.done",
                    "sequence_number": next_seq(),
                    "item_id": msg_id, "output_index": 0, "content_index": 0,
                    "part": done_part,
                }),
            )?;
            let item_status = if outcome.stop_reason == TurnStopReason::EndTurn {
                "completed"
            } else {
                "incomplete"
            };
            write_sse_event(
                writer,
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done",
                    "sequence_number": next_seq(),
                    "output_index": 0,
                    "item": { "id": msg_id, "type": "message", "status": item_status, "role": "assistant", "content": [done_part] },
                }),
            )?;
            let (_, terminal_event, _) = responses_terminal_meta(outcome.stop_reason);
            write_sse_event(
                writer,
                terminal_event,
                &json!({ "type": terminal_event, "sequence_number": next_seq(), "response": body_val }),
            )?;
        }
        FallbackEndpoint::Messages => {
            write_sse_event(
                writer,
                "message_start",
                &json!({
                    "type": "message_start",
                    "message": {
                        "id": format!("msg_acp_{id_suffix}"),
                        "type": "message",
                        "role": "assistant",
                        "model": model,
                        "content": [],
                        "stop_reason": Value::Null,
                        "stop_sequence": Value::Null,
                        "usage": { "input_tokens": input_tokens, "output_tokens": 0 },
                    }
                }),
            )?;
            let mut next_idx = 0usize;
            if !outcome.thinking.is_empty() {
                write_sse_event(
                    writer,
                    "content_block_start",
                    &json!({ "type": "content_block_start", "index": next_idx, "content_block": { "type": "thinking", "thinking": "" } }),
                )?;
                write_sse_event(
                    writer,
                    "content_block_delta",
                    &json!({ "type": "content_block_delta", "index": next_idx, "delta": { "type": "thinking_delta", "thinking": outcome.thinking } }),
                )?;
                write_sse_event(
                    writer,
                    "content_block_stop",
                    &json!({ "type": "content_block_stop", "index": next_idx }),
                )?;
                next_idx += 1;
            }
            write_sse_event(
                writer,
                "content_block_start",
                &json!({ "type": "content_block_start", "index": next_idx, "content_block": { "type": "text", "text": "" } }),
            )?;
            if !outcome.text.is_empty() {
                write_sse_event(
                    writer,
                    "content_block_delta",
                    &json!({ "type": "content_block_delta", "index": next_idx, "delta": { "type": "text_delta", "text": outcome.text } }),
                )?;
            }
            write_sse_event(
                writer,
                "content_block_stop",
                &json!({ "type": "content_block_stop", "index": next_idx }),
            )?;
            write_sse_event(
                writer,
                "message_delta",
                &json!({
                    "type": "message_delta",
                    "delta": { "stop_reason": messages_stop_reason(outcome.stop_reason), "stop_sequence": Value::Null },
                    "usage": { "input_tokens": input_tokens, "output_tokens": output_tokens },
                }),
            )?;
            write_sse_event(writer, "message_stop", &json!({ "type": "message_stop" }))?;
        }
    }
    writer.flush()
}
