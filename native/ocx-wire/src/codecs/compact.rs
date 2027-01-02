pub mod framing;
pub mod policy;

use crate::codecs::base64::{decode_base64_canonical, decode_base64_lenient, encode_base64};
use crate::codecs::common::{
    CodecError, IdGenerator, StopReasonClass, classify_stop_reason, json_obj,
};
use crate::ir::{AdapterEvent, ContentPart, Message, MessageContent, MessagePhase};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub use framing::{
    CHECKPOINT_CONTINUATION_NOTE, COMPACT_PROMPT, HISTORICAL_REQUEST_END,
    HISTORICAL_REQUEST_END_SHORT, HISTORICAL_REQUEST_START, HISTORICAL_REQUEST_START_SHORT,
    HISTORY_BUDGET_NOTICE, OPAQUE_COMPACTION_NOTE, SUMMARY_PREFIX,
    append_checkpoint_continuation_note, budgetable_request_text, external_task_input_output,
    frame_compaction_history, is_checkpoint, is_local_compaction_checkpoint, retained_request_text,
    routed_compaction_prompt,
};
pub use policy::{
    COMPACTION_PROGRESS_REQUESTS, CompactionAcceptToken, CompactionLoopCheck,
    CompactionLoopDecision, CompactionLoopGuard, CompactionOverflowShrinkDecision,
    CompactionRecoveryConfig, CompactionRecoveryDecision, CompactionRecoveryEvidence,
    CompactionRequestKind, CompactionResponseStatus, RAPID_COMPACTION_WINDOW_MS,
    decide_compaction_overflow_shrink, decide_compaction_recovery, read_compaction_recovery_config,
};

pub const OCX_COMPACTION_PREFIX: &str = "ocx1:";
pub const RETAINED_COMPACTION_PREFIX: &str = "ocx2:";
pub const INVALID_RETAINED_COMPACTION_MESSAGE: &str =
    "Invalid OpenCodex retained compaction envelope";
pub const COMPACT_V1_RETAINED_CHAR_BUDGET: usize = 20_000 * 4;
pub const COMPACTION_IMAGE_NOTE: &str = "[Earlier image omitted from this compaction request. Retain existing analysis and source references; reopen the original attachment if visual details are still needed.]";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetainedCompaction {
    pub version: u64,
    pub summary: String,
    pub reasoning: Vec<String>,
}

/// Exact enumeration of compact wire item types (`compaction`, `compaction_summary`,
/// `context_compaction`).
pub fn is_compaction_item_type(kind: &str) -> bool {
    matches!(
        kind,
        "compaction" | "compaction_summary" | "context_compaction"
    )
}

pub fn encode_compaction_summary(summary: &str) -> String {
    format!(
        "{OCX_COMPACTION_PREFIX}{}",
        encode_base64(summary.as_bytes())
    )
}

pub fn encode_retained_compaction(summary: &str, reasoning: &[String]) -> String {
    let payload = JsonValue::Object(json_obj([
        ("version", JsonValue::from(2u64)),
        ("summary", JsonValue::from(summary)),
        (
            "reasoning",
            JsonValue::Array(
                reasoning
                    .iter()
                    .map(|r| JsonValue::from(r.as_str()))
                    .collect(),
            ),
        ),
    ]))
    .to_json_string();
    format!(
        "{RETAINED_COMPACTION_PREFIX}{}",
        encode_base64(payload.as_bytes())
    )
}

fn retained_payload_object(value: &str) -> Option<JsonObject> {
    let payload = value.strip_prefix(RETAINED_COMPACTION_PREFIX)?;
    let bytes = decode_base64_canonical(payload)?;
    let utf8 = std::str::from_utf8(&bytes).ok()?;
    let doc = JsonDoc::parse_str(utf8).ok()?;
    doc.root().as_object().cloned()
}

pub fn decode_retained_compaction(value: &str) -> Option<RetainedCompaction> {
    let obj = retained_payload_object(value)?;
    for (k, _) in obj.iter() {
        let name = k.as_str()?;
        if !matches!(name, "version" | "summary" | "reasoning") {
            return None;
        }
    }
    if obj.get("version").and_then(JsonValue::as_f64) != Some(2.0) {
        return None;
    }
    let summary = obj.get("summary").and_then(JsonValue::as_str)?;
    if summary.trim().is_empty() {
        return None;
    }
    let raw_reasoning = obj.get("reasoning").and_then(JsonValue::as_array)?;
    let mut reasoning = Vec::with_capacity(raw_reasoning.len());
    for item in raw_reasoning {
        reasoning.push(item.as_str()?.to_owned());
    }
    Some(RetainedCompaction {
        version: 2,
        summary: summary.to_owned(),
        reasoning,
    })
}

/// Returns `true` when an `ocx2:` envelope declares a valid integer version `> 2` from a newer
/// build, which must stay opaque rather than failing as malformed.
pub fn is_future_retained_compaction(value: &str) -> bool {
    let Some(obj) = retained_payload_object(value) else {
        return false;
    };
    obj.get("version")
        .and_then(JsonValue::as_f64)
        .is_some_and(|v| {
            v.is_finite() && v.fract() == 0.0 && v > 2.0 && v <= 9_007_199_254_740_991.0
        })
}

/// Decodes an `ocx1:` or `ocx2:` envelope; returns `None` for real OpenAI-encrypted blobs or
/// invalid `ocx2:` payloads.
pub fn decode_compaction_summary(encrypted_content: &str) -> Option<String> {
    if encrypted_content.starts_with(RETAINED_COMPACTION_PREFIX) {
        let retained = decode_retained_compaction(encrypted_content)?;
        let mut parts = Vec::with_capacity(1 + retained.reasoning.len());
        parts.push(retained.summary);
        parts.extend(retained.reasoning);
        return Some(parts.join("\n\n"));
    }
    let payload = encrypted_content.strip_prefix(OCX_COMPACTION_PREFIX)?;
    let bytes = decode_base64_lenient(payload);
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn compaction_item_to_text(encrypted_content: Option<&str>) -> String {
    match encrypted_content.and_then(decode_compaction_summary) {
        Some(decoded) if !decoded.is_empty() => format!("{SUMMARY_PREFIX}\n\n{decoded}"),
        _ => OPAQUE_COMPACTION_NOTE.to_owned(),
    }
}

pub fn is_retained_compaction_envelope_item(item: &JsonValue) -> bool {
    let Some(obj) = item.as_object() else {
        return false;
    };
    obj.get("type")
        .and_then(JsonValue::as_str)
        .is_some_and(is_compaction_item_type)
        && obj
            .get("encrypted_content")
            .and_then(JsonValue::as_str)
            .is_some_and(|s| s.starts_with(RETAINED_COMPACTION_PREFIX))
}

/// Validates that no item in `input` carries a malformed `ocx2:` envelope (future versions `> 2`
/// are accepted as opaque).
pub fn find_invalid_retained_compaction_envelope(input: &[JsonValue]) -> Result<(), CodecError> {
    for item in input {
        if !is_retained_compaction_envelope_item(item) {
            continue;
        }
        let enc = item
            .as_object()
            .and_then(|o| o.get("encrypted_content"))
            .and_then(JsonValue::as_str)
            .unwrap_or("");
        if decode_retained_compaction(enc).is_none() && !is_future_retained_compaction(enc) {
            return Err(CodecError::invalid_request(
                INVALID_RETAINED_COMPACTION_MESSAGE,
            ));
        }
    }
    Ok(())
}

/// Expands valid `ocx2:` envelopes into an `ocx1:` item plus user text messages carrying the
/// retained reasoning frames; preserves future `ocx2:` (`version > 2`) items untouched.
pub fn expand_retained_compaction_input(input: &[JsonValue]) -> Result<Vec<JsonValue>, CodecError> {
    if !input.iter().any(is_retained_compaction_envelope_item) {
        return Ok(input.to_vec());
    }
    let mut out = Vec::with_capacity(input.len());
    for item in input {
        if !is_retained_compaction_envelope_item(item) {
            out.push(item.clone());
            continue;
        }
        let obj = item.as_object().expect("checked above");
        let enc = obj
            .get("encrypted_content")
            .and_then(JsonValue::as_str)
            .unwrap_or("");
        let Some(data) = decode_retained_compaction(enc) else {
            if is_future_retained_compaction(enc) {
                out.push(item.clone());
                continue;
            }
            return Err(CodecError::invalid_request(
                INVALID_RETAINED_COMPACTION_MESSAGE,
            ));
        };
        let mut rewritten = obj.clone();
        rewritten.set(
            "encrypted_content",
            JsonValue::from(encode_compaction_summary(&data.summary)),
        );
        out.push(JsonValue::Object(rewritten));
        for text in data.reasoning {
            out.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("message")),
                ("role", JsonValue::from("user")),
                (
                    "content",
                    JsonValue::Array(vec![JsonValue::Object(json_obj([
                        ("type", JsonValue::from("input_text")),
                        ("text", JsonValue::from(text)),
                    ]))]),
                ),
            ])));
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedCompactRequest {
    pub model: String,
    pub input: Vec<JsonValue>,
    pub has_compaction_trigger: bool,
    pub service_tier: Option<String>,
}

/// Validates and projects a `/v1/responses/compact` request body.
pub fn parse_compact_request(doc: &JsonDoc) -> Result<ParsedCompactRequest, CodecError> {
    let root = doc
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_request("Invalid compaction request body"))?;
    let model = root
        .get("model")
        .and_then(JsonValue::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CodecError::invalid_request("compaction request requires a model"))?;
    let input = match root.get("input") {
        None | Some(JsonValue::Null) => Vec::new(),
        Some(JsonValue::Array(arr)) => {
            find_invalid_retained_compaction_envelope(arr)?;
            arr.clone()
        }
        Some(_) => {
            return Err(CodecError::invalid_request(
                "Invalid compaction request body",
            ));
        }
    };
    let has_compaction_trigger = input.iter().any(|item| {
        item.as_object().and_then(|o| o.get("type")?.as_str()) == Some("compaction_trigger")
    });
    let service_tier = root
        .get("service_tier")
        .and_then(JsonValue::as_str)
        .map(str::to_owned);
    Ok(ParsedCompactRequest {
        model: model.to_owned(),
        input,
        has_compaction_trigger,
        service_tier,
    })
}

/// Builds a Responses v2 internal request body from a `/v1/responses/compact` body by appending
/// `{"type":"compaction_trigger"}` and setting `stream`.
pub fn build_routed_compaction_v2_request(
    raw: &JsonDoc,
    stream: bool,
) -> Result<JsonDoc, CodecError> {
    let root = raw
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_request("Invalid compaction request body"))?;
    let mut next = root.clone();
    next.set("stream", JsonValue::Bool(stream));
    let mut input = match root.get("input") {
        None | Some(JsonValue::Null) => Vec::new(),
        Some(JsonValue::Array(arr)) => arr.to_vec(),
        Some(_) => {
            return Err(CodecError::invalid_request(
                "Invalid compaction request body",
            ));
        }
    };
    input.push(JsonValue::Object(json_obj([(
        "type",
        JsonValue::from("compaction_trigger"),
    )])));
    next.set("input", JsonValue::Array(input));
    Ok(JsonDoc::from_value(JsonValue::Object(next)))
}

/// Builds a canonical compaction v2 output item `{"type":"compaction","id":"cmp_...","encrypted_content":...}`.
pub fn build_compaction_v2_item(encrypted_content: &str, ids: &mut dyn IdGenerator) -> JsonObject {
    json_obj([
        ("type", JsonValue::from("compaction")),
        ("id", JsonValue::from(ids.next_id("cmp_"))),
        ("encrypted_content", JsonValue::from(encrypted_content)),
    ])
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactionV2Output {
    /// Native provider ciphertext (non-`ocx1:` / non-`ocx2:` blob) preserved verbatim.
    NativeOpaque { encrypted_content: String },
    /// Proxy-owned `ocx1:` / `ocx2:` envelope decoded to non-empty summary text.
    RoutedSummary {
        encrypted_content: String,
        decoded_summary: String,
    },
}

/// Validates a completed Responses v2 compaction turn, enforcing the **exactly 1**
/// `{"type":"compaction","encrypted_content":...}` output item invariant.
pub fn validate_compaction_v2_output(
    response_doc: &JsonDoc,
) -> Result<CompactionV2Output, CodecError> {
    let root = response_doc.root().as_object().ok_or_else(|| {
        CodecError::invalid_stream_shape("compaction turn returned invalid object")
    })?;
    if let Some(err) = root.get("error")
        && !err.is_null()
    {
        let msg = err
            .as_str()
            .or_else(|| err.as_object()?.get("message")?.as_str())
            .unwrap_or("compaction turn failed");
        return Err(CodecError::invalid_stream_shape(msg));
    }
    let status = root
        .get("status")
        .and_then(JsonValue::as_str)
        .unwrap_or("unknown");
    if status != "completed" {
        return Err(CodecError::invalid_stream_shape(format!(
            "compaction turn did not complete (status: {status})"
        )));
    }
    let output = root
        .get("output")
        .and_then(JsonValue::as_array)
        .unwrap_or(&[]);
    let compaction_items: Vec<&JsonObject> = output
        .iter()
        .filter_map(JsonValue::as_object)
        .filter(|o| o.get("type").and_then(JsonValue::as_str) == Some("compaction"))
        .collect();
    if compaction_items.len() != 1 {
        return Err(CodecError::invalid_stream_shape(format!(
            "compaction turn produced {} compaction items, expected exactly 1",
            compaction_items.len()
        )));
    }
    let encrypted = compaction_items[0]
        .get("encrypted_content")
        .and_then(JsonValue::as_str)
        .unwrap_or("");
    if !encrypted.trim().is_empty() && !encrypted.starts_with(OCX_COMPACTION_PREFIX) {
        if encrypted.starts_with(RETAINED_COMPACTION_PREFIX) {
            if is_future_retained_compaction(encrypted) {
                return Ok(CompactionV2Output::NativeOpaque {
                    encrypted_content: encrypted.to_owned(),
                });
            }
            let decoded = decode_compaction_summary(encrypted).ok_or_else(|| {
                CodecError::invalid_stream_shape("compaction turn produced an empty summary")
            })?;
            if decoded.trim().is_empty() {
                return Err(CodecError::invalid_stream_shape(
                    "compaction turn produced an empty summary",
                ));
            }
            return Ok(CompactionV2Output::RoutedSummary {
                encrypted_content: encrypted.to_owned(),
                decoded_summary: decoded,
            });
        }
        return Ok(CompactionV2Output::NativeOpaque {
            encrypted_content: encrypted.to_owned(),
        });
    }
    let decoded = decode_compaction_summary(encrypted).ok_or_else(|| {
        CodecError::invalid_stream_shape("compaction turn produced an empty summary")
    })?;
    if decoded.trim().is_empty() {
        return Err(CodecError::invalid_stream_shape(
            "compaction turn produced an empty summary",
        ));
    }
    Ok(CompactionV2Output::RoutedSummary {
        encrypted_content: encrypted.to_owned(),
        decoded_summary: decoded,
    })
}

/// Extracts non-blank plain-text user messages from a Responses `input` array for v1 compact retention.
pub fn extract_compact_user_messages(input: &[JsonValue]) -> Vec<String> {
    let mut out = Vec::new();
    for item in input {
        let Some(rec) = item.as_object() else {
            continue;
        };
        if let Some(kind) = rec.get("type").and_then(JsonValue::as_str)
            && kind != "message"
        {
            continue;
        }
        if rec.get("role").and_then(JsonValue::as_str) != Some("user") {
            continue;
        }
        let text = match rec.get("content") {
            Some(JsonValue::String(s)) => s.as_str().unwrap_or("").to_owned(),
            Some(JsonValue::Array(arr)) => {
                let mut acc = String::new();
                for block in arr {
                    if let Some(b) = block.as_object()
                        && matches!(
                            b.get("type").and_then(JsonValue::as_str),
                            Some("input_text" | "text")
                        )
                        && let Some(t) = b.get("text").and_then(JsonValue::as_str)
                    {
                        acc.push_str(t);
                    }
                }
                acc
            }
            _ => String::new(),
        };
        if !text.trim().is_empty() {
            out.push(text);
        }
    }
    out
}

fn compact_user_message_item(text: &str) -> JsonValue {
    JsonValue::Object(json_obj([
        ("type", JsonValue::from("message")),
        ("role", JsonValue::from("user")),
        (
            "content",
            JsonValue::Array(vec![JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_text")),
                ("text", JsonValue::from(text)),
            ]))]),
        ),
    ]))
}

/// Builds the `/v1/responses/compact` v1 replacement `output` array: recent user messages within
/// the 80,000 UTF-16 code-unit budget (never splitting a surrogate pair) followed by the summary.
pub fn build_compact_v1_output(user_messages: &[String], summary: &str) -> Vec<JsonValue> {
    let mut selected: Vec<String> = Vec::new();
    let mut remaining = COMPACT_V1_RETAINED_CHAR_BUDGET;
    for msg in user_messages.iter().rev() {
        if remaining == 0 {
            break;
        }
        let utf16_len: usize = msg.encode_utf16().count();
        if utf16_len <= remaining {
            selected.push(msg.clone());
            remaining -= utf16_len;
        } else {
            // Keep the tail of `remaining` UTF-16 code units without splitting a surrogate pair.
            let skip_units = utf16_len - remaining;
            let mut units_seen = 0usize;
            let mut byte_start = msg.len();
            for (idx, ch) in msg.char_indices() {
                if units_seen >= skip_units {
                    byte_start = idx;
                    break;
                }
                units_seen += ch.len_utf16();
                if units_seen > skip_units {
                    // `skip_units` landed on the low surrogate of this 2-unit char; advance past it.
                    byte_start = idx + ch.len_utf8();
                    break;
                }
            }
            selected.push(msg[byte_start..].to_owned());
            break;
        }
    }
    selected.reverse();
    let summary_text = if !summary.trim().is_empty() {
        format!("{SUMMARY_PREFIX}\n{summary}")
    } else {
        "(no summary available)".to_owned()
    };
    let mut output: Vec<JsonValue> = selected
        .iter()
        .map(|m| compact_user_message_item(m))
        .collect();
    output.push(compact_user_message_item(&summary_text));
    output
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionSummaryPolicy {
    TextOnly,
    Vertex,
}

/// Pure event-stream filter matching TS `guardCompactionSummary` (`src/responses/compaction-summary.ts`).
pub fn guard_compaction_summary_events(
    events: &[AdapterEvent],
    policy: CompactionSummaryPolicy,
) -> Vec<AdapterEvent> {
    let mut out = Vec::with_capacity(events.len());
    let mut has_text = false;
    let mut attempted_tool = false;
    for event in events {
        match event {
            AdapterEvent::TextDelta {
                text,
                anthropic_thinking_signature: None,
                ..
            } => {
                if !text.trim().is_empty() {
                    has_text = true;
                }
                out.push(event.clone());
            }
            AdapterEvent::Error { .. } | AdapterEvent::Incomplete { .. } => {
                out.push(event.clone());
                break;
            }
            AdapterEvent::Done {
                stop_reason, usage, ..
            } => {
                let truncated = stop_reason.as_deref().is_some_and(|r| {
                    matches!(
                        classify_stop_reason(r),
                        StopReasonClass::MaxTokens
                            | StopReasonClass::ContentFilter
                            | StopReasonClass::MalformedOutput
                    )
                });
                let bad_stop = stop_reason
                    .as_deref()
                    .is_some_and(|r| r != "end_turn" && r != "stop_sequence");
                if !truncated
                    && ((policy == CompactionSummaryPolicy::TextOnly && attempted_tool)
                        || !has_text
                        || bad_stop)
                {
                    let msg = match policy {
                        CompactionSummaryPolicy::TextOnly => {
                            "Compaction requires a non-empty text summary without tool calls and a normal completion."
                        }
                        CompactionSummaryPolicy::Vertex => {
                            "Compaction requires a non-empty text summary and a normal completion."
                        }
                    };
                    out.push(AdapterEvent::Error {
                        message: msg.to_owned(),
                        usage: usage.clone(),
                        status: Some(502),
                        error_type: Some("upstream_error".to_owned()),
                        code: Some("compaction_invalid_summary".to_owned()),
                        api_key_recovery: false,
                        retryable: Some(false),
                        retry_after_seconds: None,
                        replay_safe_before_output: None,
                    });
                } else {
                    out.push(event.clone());
                }
                break;
            }
            AdapterEvent::ToolCallStart { .. }
            | AdapterEvent::ToolCallDelta { .. }
            | AdapterEvent::ToolCallEnd { .. }
            | AdapterEvent::WebSearchCallBegin { .. }
            | AdapterEvent::WebSearchCallEnd { .. } => {
                attempted_tool = true;
                out.push(AdapterEvent::Heartbeat {
                    replay_unsafe: false,
                    preflight_ready: false,
                });
            }
            _ => {
                out.push(AdapterEvent::Heartbeat {
                    replay_unsafe: false,
                    preflight_ready: false,
                });
            }
        }
    }
    out
}

/// Replaces image parts appearing before a later `final_answer` assistant turn with
/// `COMPACTION_IMAGE_NOTE` (matches TS `omitEarlierCompactionImages`).
pub fn omit_earlier_compaction_images(messages: &[Message]) -> Vec<Message> {
    let mut final_answer_seen = false;
    let mut result = messages.to_vec();
    for idx in (0..messages.len()).rev() {
        match &messages[idx] {
            Message::Assistant { phase, content, .. }
                if *phase == Some(MessagePhase::FinalAnswer)
                    && content.iter().any(|p| match p {
                        crate::ir::AssistantPart::Text { text } => !text.trim().is_empty(),
                        _ => false,
                    }) =>
            {
                final_answer_seen = true;
            }
            Message::User {
                content: MessageContent::Parts(parts),
                timestamp,
            } if final_answer_seen
                && parts.iter().any(|p| matches!(p, ContentPart::Image { .. })) =>
            {
                let replaced = parts
                    .iter()
                    .map(|p| match p {
                        ContentPart::Image { .. } => ContentPart::Text {
                            text: COMPACTION_IMAGE_NOTE.to_owned(),
                        },
                        other => other.clone(),
                    })
                    .collect();
                result[idx] = Message::User {
                    content: MessageContent::Parts(replaced),
                    timestamp: *timestamp,
                };
            }
            Message::ToolResult {
                tool_call_id,
                tool_name,
                tool_namespace,
                content: MessageContent::Parts(parts),
                contains_encrypted_content,
                is_error,
                timestamp,
            } if final_answer_seen
                && parts.iter().any(|p| matches!(p, ContentPart::Image { .. })) =>
            {
                let replaced = parts
                    .iter()
                    .map(|p| match p {
                        ContentPart::Image { .. } => ContentPart::Text {
                            text: COMPACTION_IMAGE_NOTE.to_owned(),
                        },
                        other => other.clone(),
                    })
                    .collect();
                result[idx] = Message::ToolResult {
                    tool_call_id: tool_call_id.clone(),
                    tool_name: tool_name.clone(),
                    tool_namespace: tool_namespace.clone(),
                    content: MessageContent::Parts(replaced),
                    contains_encrypted_content: *contains_encrypted_content,
                    is_error: *is_error,
                    timestamp: *timestamp,
                };
            }
            _ => {}
        }
    }
    result
}
