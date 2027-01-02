//! Wire-format detection, prompt hashing, heading extraction, and payload parser dispatch.

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::advisor::budget::hex_encode;
use crate::secret::redact_text;

use super::prompt_anthropic::parse_anthropic_body;
use super::prompt_google::parse_google_body;
use super::prompt_openai::{parse_openai_chat_body, parse_responses_body};
pub use super::prompt_tools::strip_large_base64;
pub(crate) use super::prompt_tools::{
    build_tools_block, image_block, make_preview, other_block, safe_json_pretty, text_block,
};
use super::{CacheBreakpointInfo, PromptBlock, PromptBlockKind, PromptSectionHeading, WireFormat};

pub use super::prompt_anthropic::{
    ANTHROPIC_BILLING_HEADER_HASH, is_anthropic_billing_header_text,
};

const MAX_HEADINGS_PER_BLOCK: usize = 96;

const REQUEST_METADATA_KEYS: &[&str] = &[
    "model",
    "stream",
    "max_tokens",
    "max_output_tokens",
    "max_completion_tokens",
    "temperature",
    "top_p",
    "top_k",
    "thinking",
    "reasoning",
    "output_config",
    "tool_choice",
    "parallel_tool_calls",
    "service_tier",
    "speed",
    "prompt_cache_key",
    "prompt_cache_retention",
    "cache_control",
    "store",
    "truncation",
    "previous_response_id",
    "thread",
    "text",
    "response_format",
];

const CACHE_SETTINGS_KEYS: &[&str] = &[
    "model",
    "thinking",
    "reasoning",
    "output_config",
    "tool_choice",
    "parallel_tool_calls",
    "speed",
    "cache_control",
    "temperature",
    "top_p",
];

const SAFE_HEADER_METADATA_NAMES: &[&str] = &[
    "anthropic-beta",
    "anthropic-version",
    "openai-beta",
    "x-stainless-lang",
    "user-agent",
    "session_id",
    "session-id",
    "thread-id",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnContinuationHint {
    pub mode: String,
    pub previous_response_id: Option<String>,
    pub thread_create: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ParsePromptOptions<'a> {
    pub wire_format_hint: Option<&'a str>,
    pub model_id: Option<&'a str>,
    pub headers: Option<&'a BTreeMap<String, String>>,
    pub redact_secrets: bool,
}

#[derive(Debug, Clone)]
pub struct ParsedPromptPayload {
    pub wire_format: WireFormat,
    pub wire_model: Option<String>,
    pub blocks: Vec<PromptBlock>,
    pub total_estimated_tokens: u64,
    pub automatic_cache_control: Option<CacheBreakpointInfo>,
    pub breakpoint_block_indices: Vec<usize>,
    pub request_metadata: Map<String, Value>,
    pub settings_snapshot: Map<String, Value>,
    pub settings_fingerprint: String,
    pub continuation_hint: Option<TurnContinuationHint>,
}

pub fn sha12(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex_encode(&hasher.finalize())[..12].to_owned()
}

pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).unwrap_or_else(|_| "null".to_owned())
        }
        Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let k_json = serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_owned());
                    format!("{k_json}:{}", canonical_json(&map[k]))
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

pub fn strip_cache_control(value: &Value) -> Value {
    match value {
        Value::Array(arr) => Value::Array(arr.iter().map(strip_cache_control).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if k == "cache_control" {
                    continue;
                }
                out.insert(k.clone(), strip_cache_control(v));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn read_cache_control(value: &Value) -> Option<CacheBreakpointInfo> {
    let raw = value.as_object()?.get("cache_control")?.as_object()?;
    let kind = raw
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ephemeral")
        .to_owned();
    let ttl = raw
        .get("ttl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Some(CacheBreakpointInfo { kind, ttl })
}

pub fn prompt_hash(value: &Value) -> String {
    sha12(&canonical_json(value))
}

/// Model-aware token estimate matching `src/lib/token-estimate.ts`.
pub fn estimate_tokens(text: &str, model_id: Option<&str>) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let mut total_units = 0usize;
    let mut cjk_units = 0usize;
    for ch in text.chars() {
        let units = ch.len_utf16();
        total_units += units;
        if is_cjk_char(ch) {
            cjk_units += units;
        }
    }
    if total_units == 0 {
        return 0;
    }
    let latin = total_units.saturating_sub(cjk_units) as f64;
    let latin_ratio = chars_per_token(model_id);
    let est = if cjk_units == 0 {
        (total_units as f64 / latin_ratio).ceil()
    } else {
        (latin / latin_ratio + cjk_units as f64 / 1.5).ceil()
    };
    (est as u64).max(1)
}

fn chars_per_token(model_id: Option<&str>) -> f64 {
    let Some(id) = model_id else { return 4.0 };
    let lower = id.to_ascii_lowercase();
    if lower.starts_with("kiro") {
        return 2.8;
    }
    if ["claude", "deepseek", "minimax", "glm", "qwen"]
        .iter()
        .any(|p| lower.starts_with(p))
    {
        return 3.5;
    }
    4.0
}

fn is_cjk_char(ch: char) -> bool {
    let cp = ch as u32;
    (0xac00..=0xd7a3).contains(&cp)
        || (0x1100..=0x11ff).contains(&cp)
        || (0x3130..=0x318f).contains(&cp)
        || (0x4e00..=0x9fff).contains(&cp)
        || (0x3400..=0x4dbf).contains(&cp)
        || (0x3040..=0x30ff).contains(&cp)
        || (0x20000..=0x2ebef).contains(&cp)
}

pub fn detect_wire_format(body: &Map<String, Value>, hint: Option<&str>) -> WireFormat {
    let lower = hint.unwrap_or("").to_ascii_lowercase();
    if lower.contains("anthropic") || lower == "messages" {
        return WireFormat::Anthropic;
    }
    if lower.contains("responses") || lower == "codex" || lower == "openai-responses" {
        return WireFormat::OpenaiResponses;
    }
    if lower.contains("chat") || lower == "openai-chat" {
        return WireFormat::OpenaiChat;
    }
    if lower.contains("google") || lower.contains("gemini") {
        return WireFormat::Google;
    }
    if body.contains_key("input") || body.contains_key("instructions") {
        return WireFormat::OpenaiResponses;
    }
    if body.contains_key("contents")
        || body.contains_key("systemInstruction")
        || body.contains_key("system_instruction")
    {
        return WireFormat::Google;
    }
    if (body.contains_key("system") || body.get("thread").is_some_and(Value::is_object))
        && body.get("messages").is_some_and(Value::is_array)
    {
        return WireFormat::Anthropic;
    }
    if let Some(msgs) = body.get("messages").and_then(Value::as_array) {
        for msg in msgs {
            if let Some(parts) = msg.get("content").and_then(Value::as_array)
                && parts.iter().any(|p| {
                    matches!(
                        p.get("type").and_then(Value::as_str),
                        Some("tool_use" | "tool_result" | "thinking")
                    )
                })
            {
                return WireFormat::Anthropic;
            }
        }
        return WireFormat::OpenaiChat;
    }
    WireFormat::Generic
}

pub fn extract_turn_continuation_hint(
    body: &Map<String, Value>,
    wire_format: WireFormat,
) -> Option<TurnContinuationHint> {
    if wire_format == WireFormat::Anthropic
        && let Some(thread) = body.get("thread").and_then(Value::as_object)
    {
        let kind = thread
            .get("type")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if kind == "continue" {
            let prev_id = thread
                .get("previous_message_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    body.get("diagnostics")
                        .and_then(Value::as_object)
                        .and_then(|d| d.get("previous_message_id"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .map(str::to_owned);
            return Some(TurnContinuationHint {
                mode: "anthropic-thread".to_owned(),
                previous_response_id: prev_id,
                thread_create: false,
            });
        }
        if kind == "create" {
            return Some(TurnContinuationHint {
                mode: "anthropic-thread".to_owned(),
                previous_response_id: None,
                thread_create: true,
            });
        }
    }
    if wire_format == WireFormat::OpenaiResponses
        && let Some(prev) = body
            .get("previous_response_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return Some(TurnContinuationHint {
            mode: "openai-previous-response".to_owned(),
            previous_response_id: Some(prev.to_owned()),
            thread_create: false,
        });
    }
    None
}

pub fn extract_headings(
    block_id: &str,
    text: &str,
    model_id: Option<&str>,
) -> Vec<PromptSectionHeading> {
    if text.len() < 180 {
        return Vec::new();
    }
    let mut headings = Vec::new();
    let mut in_fence = false;
    let mut offset = 0usize;
    for raw_line in text.split('\n') {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
        } else if !in_fence && !trimmed.is_empty() && headings.len() < MAX_HEADINGS_PER_BLOCK {
            if let Some((level, title)) = parse_markdown_heading(trimmed) {
                headings.push(PromptSectionHeading {
                    id: format!("{block_id}-h-{}", headings.len()),
                    level,
                    title,
                    char_offset: offset,
                    estimated_tokens: 0,
                    xml_tag_name: None,
                    depth: None,
                });
            } else if let Some(tag) = parse_open_xml_tag(trimmed) {
                headings.push(PromptSectionHeading {
                    id: format!("{block_id}-h-{}", headings.len()),
                    level: 1,
                    title: format!("<{tag}>").chars().take(96).collect(),
                    char_offset: offset,
                    estimated_tokens: 0,
                    xml_tag_name: Some(tag.to_owned()),
                    depth: Some(0),
                });
            }
        }
        offset = offset.saturating_add(raw_line.len() + 1);
    }
    for i in 0..headings.len() {
        let start = headings[i].char_offset.min(text.len());
        let end = headings
            .get(i + 1)
            .map_or(text.len(), |h| h.char_offset.min(text.len()));
        if end >= start && text.is_char_boundary(start) && text.is_char_boundary(end) {
            headings[i].estimated_tokens = estimate_tokens(&text[start..end], model_id);
        }
    }
    headings
}

fn parse_markdown_heading(trimmed: &str) -> Option<(u8, String)> {
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if !(1..=3).contains(&hashes) {
        return None;
    }
    let title = trimmed[hashes..]
        .strip_prefix(' ')?
        .trim()
        .trim_end_matches('#')
        .trim();
    (!title.is_empty()).then(|| (hashes as u8, title.chars().take(96).collect()))
}

fn parse_open_xml_tag(trimmed: &str) -> Option<&str> {
    if !trimmed.starts_with('<')
        || !trimmed.ends_with('>')
        || trimmed.starts_with("</")
        || trimmed.ends_with("/>")
    {
        return None;
    }
    let tag = trimmed[1..trimmed.len() - 1].split_whitespace().next()?;
    if tag.len() < 2
        || tag.len() > 41
        || !tag.as_bytes()[0].is_ascii_alphabetic()
        || !tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'.' | b'-'))
    {
        return None;
    }
    let lower = tag.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "p" | "br"
            | "hr"
            | "div"
            | "span"
            | "code"
            | "pre"
            | "ul"
            | "ol"
            | "li"
            | "b"
            | "i"
            | "em"
            | "strong"
            | "a"
            | "img"
    ) {
        return None;
    }
    Some(tag)
}

pub fn parse_prompt_payload(
    raw_body: &Value,
    options: &ParsePromptOptions<'_>,
) -> ParsedPromptPayload {
    let empty_map = Map::new();
    let body = raw_body.as_object().unwrap_or(&empty_map);
    let wire_format = detect_wire_format(body, options.wire_format_hint);
    let wire_model = body
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let model_for_estimate = wire_model.as_deref().or(options.model_id);

    let drafts = match wire_format {
        WireFormat::Anthropic => {
            parse_anthropic_body(body, model_for_estimate, options.redact_secrets)
        }
        WireFormat::OpenaiResponses => {
            parse_responses_body(body, model_for_estimate, options.redact_secrets)
        }
        WireFormat::OpenaiChat => {
            parse_openai_chat_body(body, model_for_estimate, options.redact_secrets)
        }
        WireFormat::Google => parse_google_body(body, model_for_estimate, options.redact_secrets),
        WireFormat::Generic => vec![other_block(
            0,
            None,
            "Payload",
            raw_body,
            model_for_estimate,
            options.redact_secrets,
            prompt_hash(raw_body),
            None,
        )],
    };

    let mut cumulative = 0u64;
    let mut breakpoint_block_indices = Vec::new();
    let mut blocks = Vec::with_capacity(drafts.len());
    for (index, mut block) in drafts.into_iter().enumerate() {
        cumulative = cumulative.saturating_add(block.estimated_tokens);
        let id = format!("blk-{index}");
        let headings = if matches!(
            block.kind,
            PromptBlockKind::System
                | PromptBlockKind::Developer
                | PromptBlockKind::User
                | PromptBlockKind::Assistant
        ) && let Some(ref txt) = block.text
        {
            let h = extract_headings(&id, txt, model_for_estimate);
            (!h.is_empty()).then_some(h)
        } else {
            None
        };
        if block.cache_control.is_some() {
            breakpoint_block_indices.push(index);
        }
        block.id = id;
        block.index = index;
        block.headings = headings;
        block.cumulative_estimated_tokens = cumulative;
        blocks.push(block);
    }

    let mut request_metadata = Map::new();
    if wire_format == WireFormat::OpenaiResponses {
        let conv = body.get("conversation").and_then(|c| {
            c.as_str().or_else(|| {
                c.as_object()
                    .and_then(|o| o.get("id"))
                    .and_then(Value::as_str)
            })
        });
        if let Some(c) = conv.map(str::trim).filter(|s| !s.is_empty()) {
            let mut hasher = Sha256::new();
            hasher.update(c.as_bytes());
            let digest = hex_encode(&hasher.finalize())[..32].to_owned();
            request_metadata.insert("conversationDigest".to_owned(), Value::String(digest));
        }
    }
    for &key in REQUEST_METADATA_KEYS {
        if let Some(val) = body.get(key) {
            request_metadata.insert(
                key.to_owned(),
                strip_large_base64(val, options.redact_secrets, 0),
            );
        }
    }
    if let Some(headers) = options.headers {
        let mut header_meta = Map::new();
        for &name in SAFE_HEADER_METADATA_NAMES {
            if let Some((_, val)) = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)) {
                let clean = if options.redact_secrets {
                    redact_text(val)
                } else {
                    val.clone()
                };
                header_meta.insert(name.to_owned(), Value::String(clean));
            }
        }
        if !header_meta.is_empty() {
            request_metadata.insert("_headers".to_owned(), Value::Object(header_meta));
        }
    }

    let mut settings_snapshot = Map::new();
    for &key in CACHE_SETTINGS_KEYS {
        if let Some(val) = body.get(key) {
            settings_snapshot.insert(
                key.to_owned(),
                strip_large_base64(val, options.redact_secrets, 0),
            );
        }
    }
    let settings_fingerprint = prompt_hash(&Value::Object(settings_snapshot.clone()));
    let automatic_cache_control = (wire_format == WireFormat::Anthropic)
        .then(|| read_cache_control(raw_body))
        .flatten();
    let continuation_hint = extract_turn_continuation_hint(body, wire_format);

    ParsedPromptPayload {
        wire_format,
        wire_model,
        blocks,
        total_estimated_tokens: cumulative,
        automatic_cache_control,
        breakpoint_block_indices,
        request_metadata,
        settings_snapshot,
        settings_fingerprint,
        continuation_hint,
    }
}
