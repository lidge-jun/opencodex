pub mod overflow;
mod overflow_scan;

use crate::codecs::common::json_obj;
use crate::ir::{AssistantPart, Message};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub use overflow::{is_definite_context_overflow, is_throughput_limit_text};

pub const ENCRYPTED_FUNCTION_OUTPUT_REJECTION: &str =
    "Encrypted function output content could not be decrypted or decoded.";

const LITELLM_EMBEDDED_PAYLOAD_LIMIT: usize = 16_384;
const LITELLM_WRAPPER_PREFIX: &str = "litellm.BadRequestError:";
const LITELLM_WRAPPER_MARKER: &str = "OpenAIException - ";
const MAX_RELAY_SUFFIX_TAG_LENGTH: usize = 32;

const VERIFICATION_SUFFIX_DECRYPT: &str =
    " could not be verified. Reason: Encrypted content could not be decrypted or parsed.";
const VERIFICATION_SUFFIX_ITEM_ID: &str =
    " could not be verified. Reason: Encrypted content item_id did not match the target item id.";

/// Pure classification output of `classify_recovery`. Layer 1 never performs retries itself;
/// Phase 14c retry budget owners decide whether to act on the classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RecoveryClass {
    OpaqueBlob,
    AnthropicThinkingSignature,
    ContextOverflow,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct OutboundOpaqueFacts {
    pub carries_encrypted_function_output: bool,
    pub carries_opaque_blob: bool,
}

#[derive(Debug, Clone)]
pub struct RecoveryClassificationInput<'a> {
    pub status: u16,
    pub adapter_name: &'a str,
    pub error_body: &'a str,
    pub error_code: Option<&'a str>,
    pub outbound_facts: OutboundOpaqueFacts,
    pub carries_thinking_replay: bool,
    pub strip_reasoning_encrypted_content: bool,
    pub already_attempted: bool,
    pub output_emitted: bool,
    pub non_replayable: bool,
    pub explicit_veto: bool,
}

/// Returns `true` for adapters whose wire contract is OpenAI Responses (matches `resolvedAdapterWire`).
pub fn adapter_speaks_responses_wire(adapter_name: &str) -> bool {
    matches!(adapter_name, "openai-responses" | "azure" | "azure-openai")
}

fn has_nonempty_ciphertext(obj: &JsonObject) -> bool {
    obj.get("encrypted_content")
        .and_then(JsonValue::as_str)
        .is_some_and(|s| !s.is_empty())
}

fn has_encrypted_part(parts: Option<&JsonValue>) -> bool {
    let Some(arr) = parts.and_then(JsonValue::as_array) else {
        return false;
    };
    arr.iter().any(|part| {
        part.as_object().is_some_and(|o| {
            o.get("type").and_then(JsonValue::as_str) == Some("encrypted_content")
                && has_nonempty_ciphertext(o)
        })
    })
}

fn is_opaque_input_type(kind: &str) -> bool {
    matches!(
        kind,
        "reasoning" | "compaction" | "compaction_summary" | "context_compaction"
    )
}

fn is_function_output_type(kind: &str) -> bool {
    matches!(kind, "function_call_output" | "custom_tool_call_output")
}

/// Inspects a serialized Responses request body for opaque replay blobs and encrypted function
/// outputs (matches TS `outboundBodyFacts` in `src/responses/outbound-body-facts.ts`).
pub fn outbound_opaque_facts(doc: &JsonDoc) -> OutboundOpaqueFacts {
    let Some(root) = doc.root().as_object() else {
        return OutboundOpaqueFacts::default();
    };
    let Some(items) = root.get("input").and_then(JsonValue::as_array) else {
        return OutboundOpaqueFacts::default();
    };
    let mut carries_encrypted_function_output = false;
    let mut carries_opaque_item = false;
    for raw in items {
        let Some(item) = raw.as_object() else {
            continue;
        };
        let kind = item.get("type").and_then(JsonValue::as_str).unwrap_or("");
        if (is_function_output_type(kind) && has_encrypted_part(item.get("output")))
            || (kind == "agent_message" && has_encrypted_part(item.get("content")))
        {
            carries_encrypted_function_output = true;
        }
        if is_opaque_input_type(kind) && has_nonempty_ciphertext(item) {
            carries_opaque_item = true;
        }
    }
    OutboundOpaqueFacts {
        carries_encrypted_function_output,
        carries_opaque_blob: carries_encrypted_function_output || carries_opaque_item,
    }
}

pub fn outbound_opaque_facts_from_str(body: Option<&str>) -> OutboundOpaqueFacts {
    let Some(text) = body else {
        return OutboundOpaqueFacts::default();
    };
    match JsonDoc::parse_str(text) {
        Ok(doc) => outbound_opaque_facts(&doc),
        Err(_) => OutboundOpaqueFacts::default(),
    }
}

/// Returns `true` when any assistant message carries signed or redacted thinking state.
pub fn messages_carry_thinking_replay(messages: &[Message]) -> bool {
    messages.iter().any(|msg| match msg {
        Message::Assistant { content, .. } => content.iter().any(|part| match part {
            AssistantPart::Thinking {
                signature,
                redacted,
                ..
            } => signature.is_some() || !redacted.is_empty(),
            _ => false,
        }),
        _ => false,
    })
}

/// Extracts the first non-blank error message string from canonical upstream JSON error envelopes.
pub fn upstream_error_message_from_payload(val: &JsonValue) -> Option<&str> {
    let obj = val.as_object()?;
    let resp = obj.get("response").and_then(JsonValue::as_object);
    let candidates = [
        obj.get("error")
            .and_then(JsonValue::as_object)
            .and_then(|e| e.get("message")),
        obj.get("last_error")
            .and_then(JsonValue::as_object)
            .and_then(|e| e.get("message")),
        resp.and_then(|r| r.get("error")?.as_object()?.get("message")),
        resp.and_then(|r| r.get("last_error")?.as_object()?.get("message")),
        resp.and_then(|r| r.get("incomplete_details")?.as_object()?.get("message")),
        if obj.get("type").and_then(JsonValue::as_str) == Some("error") {
            obj.get("message")
        } else {
            None
        },
    ];
    for candidate in candidates.into_iter().flatten() {
        if let Some(s) = candidate.as_str()
            && !s.trim().is_empty()
        {
            return Some(s);
        }
    }
    None
}

pub fn upstream_error_code(body_text: &str) -> Option<String> {
    let doc = JsonDoc::parse_str(body_text).ok()?;
    let root = doc.root().as_object()?;
    let code = root
        .get("error")
        .and_then(JsonValue::as_object)
        .and_then(|e| e.get("code"))
        .or_else(|| root.get("code"))
        .and_then(JsonValue::as_str)?;
    (code.len() <= 128).then(|| code.to_owned())
}

pub fn is_encrypted_function_output_rejection(body_text: &str) -> bool {
    if body_text.trim() == ENCRYPTED_FUNCTION_OUTPUT_REJECTION {
        return true;
    }
    let Ok(doc) = JsonDoc::parse_str(body_text) else {
        return false;
    };
    let Some(obj) = doc.root().as_object() else {
        return false;
    };
    if upstream_error_message_from_payload(doc.root()) == Some(ENCRYPTED_FUNCTION_OUTPUT_REJECTION)
    {
        return true;
    }
    if obj.get("detail").and_then(JsonValue::as_str) == Some(ENCRYPTED_FUNCTION_OUTPUT_REJECTION)
        || obj.get("message").and_then(JsonValue::as_str)
            == Some(ENCRYPTED_FUNCTION_OUTPUT_REJECTION)
        || obj.get("error").and_then(JsonValue::as_str) == Some(ENCRYPTED_FUNCTION_OUTPUT_REJECTION)
    {
        return true;
    }
    obj.get("error")
        .and_then(JsonValue::as_object)
        .and_then(|e| e.get("message"))
        .and_then(JsonValue::as_str)
        == Some(ENCRYPTED_FUNCTION_OUTPUT_REJECTION)
}

pub fn is_reasoning_blob_caller_mismatch_message(message: &str) -> bool {
    message.contains("was not issued to this caller")
        && (message.contains("encrypted_content") || message.contains("reasoning"))
}

fn is_lite_llm_envelope_message(message: &str) -> bool {
    message.starts_with(LITELLM_WRAPPER_PREFIX) && message.contains(LITELLM_WRAPPER_MARKER)
}

fn lite_llm_embedded_error_payload(message: &str) -> Option<JsonDoc> {
    if !message.starts_with(LITELLM_WRAPPER_PREFIX) {
        return None;
    }
    let marker_idx = message.find(LITELLM_WRAPPER_MARKER)?;
    let search_from = marker_idx + LITELLM_WRAPPER_MARKER.len();
    let rel_brace = message[search_from..].find('{')?;
    let start = search_from + rel_brace;
    let bytes = message.as_bytes();
    let end = bytes.len().min(start + LITELLM_EMBEDDED_PAYLOAD_LIMIT);

    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    for (idx, &b) in bytes.iter().enumerate().take(end).skip(start) {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return JsonDoc::parse_str(&message[start..=idx]).ok();
                }
            }
            _ => {}
        }
    }
    None
}

pub fn is_lite_llm_wrapped_ciphertext_rejection(payload: &JsonObject) -> bool {
    let Some(message) = payload
        .get("error")
        .and_then(JsonValue::as_object)
        .and_then(|e| e.get("message"))
        .and_then(JsonValue::as_str)
    else {
        return false;
    };
    let Some(embedded) = lite_llm_embedded_error_payload(message) else {
        return false;
    };
    let Some(inner) = embedded
        .root()
        .as_object()
        .and_then(|o| o.get("error"))
        .and_then(JsonValue::as_object)
    else {
        return false;
    };
    inner.get("type").and_then(JsonValue::as_str) == Some("invalid_request_error")
        && inner.get("code").and_then(JsonValue::as_str) == Some("invalid_encrypted_content")
}

/// Strips one short trailing ASCII relay annotation such as ` [hub-]` after an upstream
/// verification sentence, rejecting multi-tag chains, nested brackets, blank/oversized tags,
/// control/non-ASCII bytes, and trailing prose.
pub fn strip_single_trailing_relay_tag(message: &str) -> &str {
    let bytes = message.as_bytes();
    if bytes.last() != Some(&b']') || bytes.len() < 3 {
        return message;
    }
    let search_floor = bytes.len().saturating_sub(MAX_RELAY_SUFFIX_TAG_LENGTH + 2);
    let mut open_idx: Option<usize> = None;
    let mut idx = bytes.len() - 2;
    loop {
        let b = bytes[idx];
        if b == b'[' {
            open_idx = Some(idx);
            break;
        }
        if !(0x20..=0x7e).contains(&b) || b == b']' {
            return message;
        }
        if idx == search_floor {
            break;
        }
        idx -= 1;
    }
    let Some(open) = open_idx else {
        return message;
    };
    let tag = &message[open + 1..bytes.len() - 1];
    if tag.is_empty() || tag.len() > MAX_RELAY_SUFFIX_TAG_LENGTH || tag.trim().is_empty() {
        return message;
    }
    let mut end = open;
    while end > 0 && matches!(bytes[end - 1], b' ' | b'\t') {
        end -= 1;
    }
    &message[..end]
}

fn is_encrypted_content_verification_rejection_message(message: Option<&str>) -> bool {
    let Some(msg) = message else {
        return false;
    };
    if !msg.starts_with("The encrypted content ") {
        return false;
    }
    let normalized = strip_single_trailing_relay_tag(msg);
    normalized.ends_with(VERIFICATION_SUFFIX_DECRYPT)
        || normalized.ends_with(VERIFICATION_SUFFIX_ITEM_ID)
}

fn is_absent_or_null(val: Option<&JsonValue>) -> bool {
    matches!(val, None | Some(JsonValue::Null))
}

/// Exact Layer-1 port of TS `isSelfIdentifiedOpaqueBlobRejection` (`core-opaque-recovery.ts`).
pub fn is_self_identified_opaque_blob_rejection(body_text: &str) -> bool {
    if is_encrypted_function_output_rejection(body_text) {
        return true;
    }
    let Ok(doc) = JsonDoc::parse_str(body_text) else {
        return false;
    };
    let Some(record) = doc.root().as_object() else {
        return false;
    };
    if let Some(error) = record.get("error").and_then(JsonValue::as_object) {
        if let Some(msg) = error.get("message").and_then(JsonValue::as_str)
            && is_lite_llm_envelope_message(msg)
        {
            return is_lite_llm_wrapped_ciphertext_rejection(record);
        }
        if error.get("type").and_then(JsonValue::as_str) == Some("invalid_request_error") {
            if error.get("code").and_then(JsonValue::as_str) == Some("invalid_encrypted_content") {
                return true;
            }
            if is_absent_or_null(error.get("code"))
                && is_encrypted_content_verification_rejection_message(
                    error.get("message").and_then(JsonValue::as_str),
                )
            {
                return true;
            }
            if let Some(msg) = error.get("message").and_then(JsonValue::as_str)
                && is_reasoning_blob_caller_mismatch_message(msg)
            {
                return true;
            }
        }
    }

    if is_absent_or_null(record.get("error"))
        && matches!(
            record.get("type").and_then(JsonValue::as_str),
            Some("error" | "invalid_request_error")
        )
        && (record.get("code").and_then(JsonValue::as_str) == Some("invalid_encrypted_content")
            || (is_absent_or_null(record.get("code"))
                && is_encrypted_content_verification_rejection_message(
                    record.get("message").and_then(JsonValue::as_str),
                )))
    {
        return true;
    }

    if record.get("type").and_then(JsonValue::as_str) == Some("invalid_request_error")
        && let Some(msg) = record.get("message").and_then(JsonValue::as_str)
        && is_reasoning_blob_caller_mismatch_message(msg)
    {
        return true;
    }

    if record.get("code").and_then(JsonValue::as_str) == Some("invalid-argument")
        && let Some(err_str) = record.get("error").and_then(JsonValue::as_str)
    {
        return err_str.starts_with("Could not decode the compaction blob")
            || err_str.starts_with("Could not decrypt the provided encrypted_content");
    }

    false
}

/// Exact Layer-1 port of TS `isXaiReasoningDecryptRejection`.
pub fn is_xai_reasoning_decrypt_rejection(body_text: &str) -> bool {
    let Ok(doc) = JsonDoc::parse_str(body_text) else {
        return false;
    };
    let Some(obj) = doc.root().as_object() else {
        return false;
    };
    obj.get("code").and_then(JsonValue::as_str) == Some("invalid-argument")
        && obj
            .get("error")
            .and_then(JsonValue::as_str)
            .is_some_and(|s| s.starts_with("Could not decrypt the provided encrypted_content"))
}

/// Exact Layer-1 port of TS `shouldAttemptOpaqueBlobRecovery`.
pub fn should_attempt_opaque_blob_recovery(
    status: u16,
    adapter_name: &str,
    outbound_facts: OutboundOpaqueFacts,
    error_body: &str,
    already_attempted: bool,
) -> bool {
    let accepted_status = (400..500).contains(&status)
        || (status == 502
            && (!is_encrypted_function_output_rejection(error_body)
                || outbound_facts.carries_encrypted_function_output));
    accepted_status
        && adapter_speaks_responses_wire(adapter_name)
        && !already_attempted
        && outbound_facts.carries_opaque_blob
        && is_self_identified_opaque_blob_rejection(error_body)
}

/// Exact case-sensitive Layer-1 port of TS `isAnthropicThinkingSignatureBindingRejectionMessage`.
pub fn is_anthropic_thinking_signature_binding_rejection(message: &str) -> bool {
    message.contains("Invalid `signature` in `thinking` block")
        && message.contains("The block is bound to a different conversation")
}

/// Pure, side-effect-free recovery classifier table for Phase 14d (P14-33).
/// Enforces at-most-once (`already_attempted`), zero recovery after first output emitted
/// (`output_emitted`), and non-replayable / explicit-veto stops. Never performs retries.
pub fn classify_recovery(input: &RecoveryClassificationInput<'_>) -> Option<RecoveryClass> {
    if input.already_attempted
        || input.output_emitted
        || input.non_replayable
        || input.explicit_veto
    {
        return None;
    }

    if should_attempt_opaque_blob_recovery(
        input.status,
        input.adapter_name,
        input.outbound_facts,
        input.error_body,
        false,
    ) {
        return Some(RecoveryClass::OpaqueBlob);
    }

    if input.adapter_name == "anthropic"
        && input.status == 400
        && !input.strip_reasoning_encrypted_content
        && input.carries_thinking_replay
    {
        let extracted = JsonDoc::parse_str(input.error_body)
            .ok()
            .and_then(|doc| upstream_error_message_from_payload(doc.root()).map(str::to_owned));
        let candidate = extracted.as_deref().unwrap_or(input.error_body);
        if is_anthropic_thinking_signature_binding_rejection(candidate) {
            return Some(RecoveryClass::AnthropicThinkingSignature);
        }
    }

    let extracted_code = input
        .error_code
        .map(str::to_owned)
        .or_else(|| upstream_error_code(input.error_body));
    let code_str = extracted_code.as_deref();
    if !matches!(
        code_str,
        Some("translation_buffer_limit" | "rate_limit_exceeded")
    ) {
        if code_str == Some("context_length_exceeded") || input.status == 413 {
            return Some(RecoveryClass::ContextOverflow);
        }
        if (matches!(input.status, 400 | 422) || input.status >= 500)
            && !is_throughput_limit_text(input.error_body)
            && is_definite_context_overflow(input.status, input.error_body)
        {
            return Some(RecoveryClass::ContextOverflow);
        }
    }

    None
}

/// Pure body rewrite matching TS `prepareOpaqueBlobRecovery` on `_rawBody.input`: replaces
/// `encrypted_content` parts inside `function_call_output`, `custom_tool_call_output`, and
/// `agent_message` items with `{"type":"input_text","text":"[encrypted content omitted]"}`.
pub fn strip_encrypted_parts_for_recovery(doc: &JsonDoc) -> JsonDoc {
    let Some(root) = doc.root().as_object() else {
        return doc.clone();
    };
    let Some(input) = root.get("input").and_then(JsonValue::as_array) else {
        return doc.clone();
    };
    let strip_parts = |parts: &[JsonValue]| -> Option<Vec<JsonValue>> {
        let mut changed = false;
        let mapped: Vec<JsonValue> = parts
            .iter()
            .map(|part| {
                if let Some(o) = part.as_object()
                    && o.get("type").and_then(JsonValue::as_str) == Some("encrypted_content")
                    && has_nonempty_ciphertext(o)
                {
                    changed = true;
                    JsonValue::Object(json_obj([
                        ("type", JsonValue::from("input_text")),
                        ("text", JsonValue::from("[encrypted content omitted]")),
                    ]))
                } else {
                    part.clone()
                }
            })
            .collect();
        changed.then_some(mapped)
    };

    let mut any_changed = false;
    let next_input: Vec<JsonValue> = input
        .iter()
        .map(|item| {
            let Some(obj) = item.as_object() else {
                return item.clone();
            };
            let kind = obj.get("type").and_then(JsonValue::as_str).unwrap_or("");
            if is_function_output_type(kind)
                && let Some(parts) = obj.get("output").and_then(JsonValue::as_array)
                && let Some(stripped) = strip_parts(parts)
            {
                any_changed = true;
                let mut cloned = obj.clone();
                cloned.set("output", JsonValue::Array(stripped));
                return JsonValue::Object(cloned);
            }
            if kind == "agent_message"
                && let Some(parts) = obj.get("content").and_then(JsonValue::as_array)
                && let Some(stripped) = strip_parts(parts)
            {
                any_changed = true;
                let mut cloned = obj.clone();
                cloned.set("content", JsonValue::Array(stripped));
                return JsonValue::Object(cloned);
            }
            item.clone()
        })
        .collect();

    if !any_changed {
        return doc.clone();
    }
    let mut next_root = root.clone();
    next_root.set("input", JsonValue::Array(next_input));
    JsonDoc::from_value(JsonValue::Object(next_root))
}
