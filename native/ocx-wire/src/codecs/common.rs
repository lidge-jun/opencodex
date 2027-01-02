use std::fmt;

pub use crate::codecs::features::{
    build_loss_report, effort_for_thinking_budget, json_obj, json_string_val, loss_has_unsupported,
    namespaced_tool_name, obj_arr, obj_bool, obj_f64, obj_map, obj_non_empty_str, obj_str, obj_u64,
    parse_data_url, scan_chat_features, scan_messages_features, scan_responses_features,
};
use crate::ir::{AdapterEvent, LossReport, Usage};
use crate::json_doc::{JsonDoc, JsonError, JsonObject, JsonValue};

pub const MAX_TURN_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_SSE_EVENT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_TOOL_CALL_ARGS_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodecLimits {
    pub max_turn_bytes: usize,
    pub max_sse_event_bytes: usize,
    pub max_tool_call_args_bytes: usize,
}

impl Default for CodecLimits {
    fn default() -> Self {
        Self {
            max_turn_bytes: MAX_TURN_BYTES,
            max_sse_event_bytes: MAX_SSE_EVENT_BYTES,
            max_tool_call_args_bytes: MAX_TOOL_CALL_ARGS_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodecError {
    TurnBytesExceeded {
        actual: usize,
        limit: usize,
    },
    SseEventBytesExceeded {
        actual: usize,
        limit: usize,
    },
    ToolCallArgsBytesExceeded {
        call_id: String,
        actual: usize,
        limit: usize,
    },
    InvalidJson(JsonError),
    InvalidRequest {
        code: Option<String>,
        message: String,
    },
    UnsupportedModality {
        message: String,
    },
    InvalidStreamShape {
        message: String,
    },
}

impl CodecError {
    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::InvalidRequest {
            code: None,
            message: message.into(),
        }
    }

    pub fn invalid_request_coded(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::InvalidRequest {
            code: Some(code.into()),
            message: message.into(),
        }
    }

    pub fn unsupported_modality(message: impl Into<String>) -> Self {
        Self::UnsupportedModality {
            message: message.into(),
        }
    }

    pub fn invalid_stream_shape(message: impl Into<String>) -> Self {
        Self::InvalidStreamShape {
            message: message.into(),
        }
    }

    pub fn code(&self) -> Option<&str> {
        match self {
            Self::TurnBytesExceeded { .. }
            | Self::SseEventBytesExceeded { .. }
            | Self::ToolCallArgsBytesExceeded { .. } => Some("translation_buffer_limit"),
            Self::UnsupportedModality { .. } => Some("unsupported_input_modality"),
            Self::InvalidRequest { code, .. } => code.as_deref(),
            Self::InvalidJson(_) | Self::InvalidStreamShape { .. } => None,
        }
    }
}

impl fmt::Display for CodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TurnBytesExceeded { actual, limit } => {
                write!(
                    f,
                    "turn payload {actual} bytes exceeded limit {limit} bytes"
                )
            }
            Self::SseEventBytesExceeded { actual, limit } => {
                write!(
                    f,
                    "SSE event payload {actual} bytes exceeded limit {limit} bytes"
                )
            }
            Self::ToolCallArgsBytesExceeded {
                call_id,
                actual,
                limit,
            } => write!(
                f,
                "tool call {call_id} arguments {actual} bytes exceeded limit {limit} bytes"
            ),
            Self::InvalidJson(err) => write!(f, "invalid JSON: {err}"),
            Self::InvalidRequest { message, .. }
            | Self::UnsupportedModality { message }
            | Self::InvalidStreamShape { message } => f.write_str(message),
        }
    }
}

impl std::error::Error for CodecError {}

impl From<JsonError> for CodecError {
    fn from(value: JsonError) -> Self {
        Self::InvalidJson(value)
    }
}

/// Deterministic ID source injected by callers; Layer-1 codecs never access clocks or RNG.
pub trait IdGenerator {
    fn next_id(&mut self, prefix: &str) -> String;
}

#[derive(Debug, Clone, Default)]
pub struct SequentialIdGenerator {
    next: u64,
}

impl SequentialIdGenerator {
    pub fn new() -> Self {
        Self { next: 0 }
    }

    pub fn starting_at(start: u64) -> Self {
        Self { next: start }
    }
}

impl IdGenerator for SequentialIdGenerator {
    fn next_id(&mut self, prefix: &str) -> String {
        self.next = self.next.saturating_add(1);
        format!("{prefix}{:06}", self.next)
    }
}

pub fn preserve_or_generate_id(
    received: Option<&str>,
    prefix: &str,
    ids: &mut dyn IdGenerator,
) -> String {
    match received {
        Some(id) if !id.is_empty() => id.to_owned(),
        _ => ids.next_id(prefix),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectedResponses {
    pub doc: JsonDoc,
    pub loss: LossReport,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EncodedWireRequest {
    pub doc: JsonDoc,
    pub loss: LossReport,
}

/// Single cross-protocol stop/finish reason classification.
/// Unknown reasons never classify as Normal so unmodeled stops cannot mask failure as success.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StopReasonClass {
    Normal,
    MaxTokens,
    ContentFilter,
    MalformedOutput,
    Error,
    Unknown,
}

pub fn classify_stop_reason(raw: &str) -> StopReasonClass {
    match raw.trim().to_ascii_lowercase().as_str() {
        "stop" | "tool_calls" | "function_call" | "end_turn" | "tool_use" | "stop_sequence" => {
            StopReasonClass::Normal
        }
        "length"
        | "max_tokens"
        | "max_output_tokens"
        | "model_context_window_exceeded"
        | "model_context_window_exceeded_exception"
        | "pause_turn" => StopReasonClass::MaxTokens,
        "content_filter"
        | "content-filter"
        | "refusal"
        | "safety"
        | "recitation"
        | "blocklist"
        | "prohibited_content"
        | "spii"
        | "image_safety"
        | "image_prohibited_content"
        | "language" => StopReasonClass::ContentFilter,
        "malformed_function_call" | "malformed_response" | "unexpected_tool_call" => {
            StopReasonClass::MalformedOutput
        }
        "error" => StopReasonClass::Error,
        _ => StopReasonClass::Unknown,
    }
}

pub fn canonical_incomplete_reason(raw: &str) -> Option<&'static str> {
    match classify_stop_reason(raw) {
        StopReasonClass::MaxTokens => Some("max_output_tokens"),
        StopReasonClass::ContentFilter => Some("content_filter"),
        _ => None,
    }
}

pub fn terminal_event_for_stop_reason(
    raw_reason: &str,
    usage: Option<Usage>,
    tool_calls_started: usize,
    saw_visible_output: bool,
    provider_label: &str,
) -> AdapterEvent {
    let trimmed = raw_reason.trim();
    match classify_stop_reason(trimmed) {
        StopReasonClass::Normal => AdapterEvent::Done {
            usage,
            compaction_encrypted_content: None,
            stop_reason: Some(trimmed.to_owned()),
            end_turn: None,
            provider_state: None,
        },
        StopReasonClass::MaxTokens => {
            if tool_calls_started > 0 {
                AdapterEvent::Error {
                    message: format!(
                        "{provider_label} response truncated upstream before the turn completed ({trimmed})"
                    ),
                    usage,
                    status: Some(502),
                    error_type: Some("upstream_error".to_owned()),
                    code: Some("stream_incomplete".to_owned()),
                    api_key_recovery: false,
                    retryable: None,
                    retry_after_seconds: None,
                    replay_safe_before_output: None,
                }
            } else {
                AdapterEvent::Incomplete {
                    reason: "max_output_tokens".to_owned(),
                    message: None,
                    usage,
                    retryable: Some(false),
                    end_turn: None,
                    provider_state: None,
                }
            }
        }
        StopReasonClass::ContentFilter => AdapterEvent::Incomplete {
            reason: "content_filter".to_owned(),
            message: Some(format!("{provider_label} stopped output ({trimmed})")),
            usage,
            retryable: Some(false),
            end_turn: None,
            provider_state: None,
        },
        StopReasonClass::MalformedOutput => {
            let is_malformed_call = trimmed.eq_ignore_ascii_case("malformed_function_call");
            if is_malformed_call || (tool_calls_started == 0 && !saw_visible_output) {
                AdapterEvent::Error {
                    message: format!(
                        "{provider_label} response truncated upstream before the turn completed ({trimmed})"
                    ),
                    usage,
                    status: Some(502),
                    error_type: Some("upstream_error".to_owned()),
                    code: None,
                    api_key_recovery: false,
                    retryable: None,
                    retry_after_seconds: None,
                    replay_safe_before_output: Some(tool_calls_started == 0),
                }
            } else {
                AdapterEvent::Incomplete {
                    reason: "content_filter".to_owned(),
                    message: Some(format!("{provider_label} output dropped ({trimmed})")),
                    usage,
                    retryable: Some(false),
                    end_turn: None,
                    provider_state: None,
                }
            }
        }
        StopReasonClass::Error => AdapterEvent::Error {
            message: format!("upstream ended the turn with stop_reason \"{trimmed}\""),
            usage,
            status: Some(502),
            error_type: Some("upstream_error".to_owned()),
            code: None,
            api_key_recovery: false,
            retryable: None,
            retry_after_seconds: None,
            replay_safe_before_output: None,
        },
        StopReasonClass::Unknown => AdapterEvent::Incomplete {
            reason: format!("unknown_stop_reason:{trimmed}"),
            message: Some(format!(
                "{provider_label} ended with unrecognized stop reason \"{trimmed}\""
            )),
            usage,
            retryable: Some(false),
            end_turn: None,
            provider_state: None,
        },
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseFrame {
    Comment(String),
    Event { event: Option<String>, data: String },
}

pub fn parse_sse_frames(raw: &str, limits: CodecLimits) -> Result<Vec<SseFrame>, CodecError> {
    if raw.len() > limits.max_turn_bytes {
        return Err(CodecError::TurnBytesExceeded {
            actual: raw.len(),
            limit: limits.max_turn_bytes,
        });
    }
    let mut frames = Vec::new();
    let mut current_event: Option<String> = None;
    let mut data_lines: Vec<&str> = Vec::new();
    let mut data_bytes: usize = 0;

    let flush = |frames: &mut Vec<SseFrame>,
                 current_event: &mut Option<String>,
                 data_lines: &mut Vec<&str>,
                 data_bytes: &mut usize| {
        if current_event.is_none() && data_lines.is_empty() {
            return;
        }
        let data = data_lines.join("\n");
        frames.push(SseFrame::Event {
            event: current_event.take(),
            data,
        });
        data_lines.clear();
        *data_bytes = 0;
    };

    let bytes = raw.as_bytes();
    let mut start = 0;
    while start <= bytes.len() {
        let mut end = start;
        while end < bytes.len() && bytes[end] != b'\n' && bytes[end] != b'\r' {
            end += 1;
        }
        let line = &raw[start..end];
        let next_start = if end < bytes.len() {
            if bytes[end] == b'\r' && end + 1 < bytes.len() && bytes[end + 1] == b'\n' {
                end + 2
            } else {
                end + 1
            }
        } else {
            bytes.len() + 1
        };

        if line.is_empty() {
            flush(
                &mut frames,
                &mut current_event,
                &mut data_lines,
                &mut data_bytes,
            );
        } else if let Some(comment) = line.strip_prefix(':') {
            frames.push(SseFrame::Comment(
                comment.strip_prefix(' ').unwrap_or(comment).to_owned(),
            ));
        } else if let Some(rest) = line.strip_prefix("event:") {
            current_event = Some(rest.strip_prefix(' ').unwrap_or(rest).to_owned());
        } else if let Some(rest) = line.strip_prefix("data:") {
            let payload = rest.strip_prefix(' ').unwrap_or(rest);
            let added = payload.len() + usize::from(!data_lines.is_empty());
            data_bytes = data_bytes.saturating_add(added);
            if data_bytes > limits.max_sse_event_bytes {
                return Err(CodecError::SseEventBytesExceeded {
                    actual: data_bytes,
                    limit: limits.max_sse_event_bytes,
                });
            }
            data_lines.push(payload);
        }
        start = next_start;
    }

    flush(
        &mut frames,
        &mut current_event,
        &mut data_lines,
        &mut data_bytes,
    );
    Ok(frames)
}

pub fn format_sse_data(payload: &JsonValue) -> String {
    format!("data: {}\n\n", payload.to_json_string())
}

pub fn format_sse_named_event(event: &str, payload: &JsonValue) -> String {
    format!("event: {event}\ndata: {}\n\n", payload.to_json_string())
}

pub fn check_turn_bytes(doc: &JsonDoc, limits: CodecLimits) -> Result<(), CodecError> {
    let serialized_len = doc.to_json_string().len();
    if serialized_len > limits.max_turn_bytes {
        return Err(CodecError::TurnBytesExceeded {
            actual: serialized_len,
            limit: limits.max_turn_bytes,
        });
    }
    Ok(())
}

pub fn check_tool_args_bytes(
    call_id: &str,
    bytes: usize,
    limits: CodecLimits,
) -> Result<(), CodecError> {
    if bytes > limits.max_tool_call_args_bytes {
        return Err(CodecError::ToolCallArgsBytesExceeded {
            call_id: call_id.to_owned(),
            actual: bytes,
            limit: limits.max_tool_call_args_bytes,
        });
    }
    Ok(())
}

pub fn parse_or_repair_tool_arguments(
    call_id: &str,
    raw: Option<&str>,
    limits: CodecLimits,
) -> Result<JsonObject, CodecError> {
    let Some(raw) = raw else {
        return Ok(JsonObject::new());
    };
    check_tool_args_bytes(call_id, raw.len(), limits)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(JsonObject::new());
    }
    if let Ok(doc) = JsonDoc::parse_str(trimmed)
        && let Some(obj) = doc.root().as_object()
    {
        return Ok(obj.clone());
    }
    if let Some(obj) = repair_mimo_tool_call_envelope(trimmed) {
        return Ok(obj);
    }
    if let Some(obj) = repair_json_object_envelope(trimmed) {
        return Ok(obj);
    }
    Ok(JsonObject::new())
}

fn repair_mimo_tool_call_envelope(text: &str) -> Option<JsonObject> {
    let suffix = "</function></tool_call>";
    let stripped = text.strip_suffix(suffix)?;
    if !stripped.starts_with('{') {
        return None;
    }
    for candidate in [
        stripped.to_owned(),
        format!("{stripped}}}"),
        format!("{stripped}\"}}"),
    ] {
        if let Ok(doc) = JsonDoc::parse_str(&candidate)
            && let Some(obj) = doc.root().as_object()
        {
            return Some(obj.clone());
        }
    }
    None
}

fn repair_json_object_envelope(text: &str) -> Option<JsonObject> {
    if !text.ends_with('}') {
        return None;
    }
    let candidate = if text.starts_with('"') {
        format!("{{{text}")
    } else {
        format!("{{\"{text}")
    };
    if let Ok(doc) = JsonDoc::parse_str(&candidate)
        && let Some(obj) = doc.root().as_object()
    {
        return Some(obj.clone());
    }
    None
}

pub fn validate_streamed_tool_arguments(
    call_id: &str,
    raw: &str,
    limits: CodecLimits,
) -> Result<(), CodecError> {
    check_tool_args_bytes(call_id, raw.len(), limits)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let parsed = JsonDoc::parse_str(trimmed).map_err(|_| {
        CodecError::invalid_stream_shape(format!(
            "tool call {call_id} streamed malformed arguments (invalid JSON)"
        ))
    })?;
    if !parsed.root().is_object() {
        return Err(CodecError::invalid_stream_shape(format!(
            "tool call {call_id} streamed non-object arguments"
        )));
    }
    Ok(())
}
