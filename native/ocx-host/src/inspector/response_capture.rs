//! Zero-overhead-when-disabled response capture and non-streaming JSON response parser.

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::advisor::budget::hex_encode;
use crate::secret::redact_text;

use super::parser::{estimate_tokens, make_preview};
use super::response_sse::SseResponseAccumulator;
use super::{PromptBlock, PromptBlockKind, PromptBlockSection};

pub const MAX_RESPONSE_BLOCK_CHARS: usize = 200_000;
pub(crate) const REDACTION_MARGIN_CHARS: usize = 4_096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResponseCaptureProtocol {
    Anthropic,
    OpenaiResponses,
    OpenaiChat,
}

#[derive(Debug, Clone)]
pub(crate) struct RawResponseItem {
    pub(crate) kind: PromptBlockKind,
    pub(crate) label: String,
    pub(crate) text: String,
    pub(crate) tool_name: Option<String>,
    pub(crate) tool_call_id: Option<String>,
}

impl RawResponseItem {
    pub(crate) fn thinking(text: String) -> Self {
        Self {
            kind: PromptBlockKind::Thinking,
            label: "Thinking".to_owned(),
            text,
            tool_name: None,
            tool_call_id: None,
        }
    }

    pub(crate) fn assistant(text: String) -> Self {
        Self {
            kind: PromptBlockKind::Assistant,
            label: "Assistant".to_owned(),
            text,
            tool_name: None,
            tool_call_id: None,
        }
    }
}

/// Zero-copy-when-disabled wrapper around `SseResponseAccumulator`.
pub struct ResponseCaptureTap {
    inner: Option<SseResponseAccumulator>,
    utf8_carry: Vec<u8>,
}

impl ResponseCaptureTap {
    /// When `enabled` is `false`, allocates nothing and copies 0 bytes on `push_bytes`.
    pub fn new(enabled: bool, protocol: ResponseCaptureProtocol) -> Self {
        Self {
            inner: enabled.then(|| SseResponseAccumulator::new(protocol)),
            utf8_carry: Vec::new(),
        }
    }

    pub fn is_active(&self) -> bool {
        self.inner.is_some()
    }

    /// Push raw SSE bytes with streaming UTF-8 carry so split multi-byte characters
    /// never corrupt into `U+FFFD`; 0-byte copy no-op when disabled.
    pub fn push_bytes(&mut self, chunk: &[u8]) {
        let Some(ref mut acc) = self.inner else {
            return;
        };
        if chunk.is_empty() {
            return;
        }
        if self.utf8_carry.is_empty() {
            push_streaming_utf8(acc, chunk, &mut self.utf8_carry);
        } else {
            let mut combined = std::mem::take(&mut self.utf8_carry);
            combined.extend_from_slice(chunk);
            push_streaming_utf8(acc, &combined, &mut self.utf8_carry);
        }
    }

    pub fn upstream_response_id(&self) -> Option<&str> {
        self.inner.as_ref()?.upstream_response_id()
    }

    pub fn finish(mut self, redact: bool) -> Option<(Vec<PromptBlock>, Option<String>)> {
        let mut acc = self.inner?;
        if !self.utf8_carry.is_empty() {
            let trailing = String::from_utf8_lossy(&self.utf8_carry);
            acc.push(&trailing);
            self.utf8_carry.clear();
        }
        let id = acc.upstream_response_id().map(str::to_owned);
        Some((acc.finish(redact), id))
    }
}

fn push_streaming_utf8(acc: &mut SseResponseAccumulator, mut bytes: &[u8], carry: &mut Vec<u8>) {
    while !bytes.is_empty() {
        match std::str::from_utf8(bytes) {
            Ok(valid) => {
                acc.push(valid);
                return;
            }
            Err(err) => {
                let valid_len = err.valid_up_to();
                if valid_len > 0
                    && let Ok(valid) = std::str::from_utf8(&bytes[..valid_len])
                {
                    acc.push(valid);
                }
                match err.error_len() {
                    Some(bad_len) => {
                        acc.push("\u{FFFD}");
                        bytes = &bytes[valid_len + bad_len..];
                    }
                    None => {
                        carry.extend_from_slice(&bytes[valid_len..]);
                        return;
                    }
                }
            }
        }
    }
}

/// Non-streaming JSON response capture: 0-byte copy and 0 parsing when disabled.
pub fn capture_json_response(
    enabled: bool,
    raw_bytes: &[u8],
    protocol: ResponseCaptureProtocol,
    redact: bool,
) -> Option<(Vec<PromptBlock>, Option<String>)> {
    if !enabled {
        return None;
    }
    let val: Value = serde_json::from_slice(raw_bytes).ok()?;
    let id = extract_response_id_from_json(&val, protocol);
    let blocks = parse_response_json_to_blocks(&val, protocol, redact);
    Some((blocks, id))
}

pub fn extract_response_id_from_json(
    raw: &Value,
    protocol: ResponseCaptureProtocol,
) -> Option<String> {
    let rec = raw.as_object()?;
    match protocol {
        ResponseCaptureProtocol::Anthropic => rec
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        ResponseCaptureProtocol::OpenaiResponses => {
            let root = rec
                .get("response")
                .and_then(Value::as_object)
                .unwrap_or(rec);
            root.get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        }
        ResponseCaptureProtocol::OpenaiChat => None,
    }
}

pub fn parse_response_json_to_blocks(
    raw: &Value,
    protocol: ResponseCaptureProtocol,
    redact: bool,
) -> Vec<PromptBlock> {
    let Some(rec) = raw.as_object() else {
        return Vec::new();
    };
    let mut items = Vec::new();
    match protocol {
        ResponseCaptureProtocol::Anthropic => {
            if let Some(content) = rec.get("content").and_then(Value::as_array) {
                for part in content {
                    let Some(p) = part.as_object() else { continue };
                    let ptype = p.get("type").and_then(Value::as_str).unwrap_or("");
                    if ptype == "thinking"
                        && let Some(t) = p.get("thinking").and_then(Value::as_str)
                    {
                        items.push(RawResponseItem::thinking(t.to_owned()));
                    } else if ptype == "text"
                        && let Some(t) = p.get("text").and_then(Value::as_str)
                    {
                        items.push(RawResponseItem::assistant(t.to_owned()));
                    } else if matches!(ptype, "tool_use" | "server_tool_use") {
                        let name = p
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("tool")
                            .to_owned();
                        let id = p.get("id").and_then(Value::as_str).map(str::to_owned);
                        items.push(RawResponseItem {
                            kind: PromptBlockKind::ToolCall,
                            label: format!("Tool Call: {name}"),
                            text: format_tool_args(p.get("input")),
                            tool_name: Some(name),
                            tool_call_id: id,
                        });
                    }
                }
            }
        }
        ResponseCaptureProtocol::OpenaiResponses => {
            let root = rec
                .get("response")
                .and_then(Value::as_object)
                .unwrap_or(rec);
            items = extract_responses_output_items(root.get("output"));
            if items.is_empty()
                && let Some(ot) = root
                    .get("output_text")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
            {
                items.push(RawResponseItem::assistant(ot.to_owned()));
            }
        }
        ResponseCaptureProtocol::OpenaiChat => {
            if let Some(msg) = rec
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|c| c.first())
                .and_then(|c| c.get("message"))
                .and_then(Value::as_object)
            {
                let reasoning = msg
                    .get("reasoning_content")
                    .or_else(|| msg.get("reasoning"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !reasoning.trim().is_empty() {
                    items.push(RawResponseItem::thinking(reasoning.to_owned()));
                }
                if let Some(content) = msg.get("content") {
                    let txt = extract_responses_text(content);
                    if !txt.trim().is_empty() {
                        items.push(RawResponseItem::assistant(txt));
                    }
                }
                if let Some(calls) = msg.get("tool_calls").and_then(Value::as_array) {
                    for tc in calls {
                        let Some(t) = tc.as_object() else { continue };
                        let f = t.get("function").and_then(Value::as_object);
                        let name = f
                            .and_then(|o| o.get("name"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("tool")
                            .to_owned();
                        let id = t.get("id").and_then(Value::as_str).map(str::to_owned);
                        items.push(RawResponseItem {
                            kind: PromptBlockKind::ToolCall,
                            label: format!("Tool Call: {name}"),
                            text: format_tool_args(f.and_then(|o| o.get("arguments"))),
                            tool_name: Some(name),
                            tool_call_id: id,
                        });
                    }
                }
            }
        }
    }
    finalize_items_to_blocks(items, redact)
}

fn extract_responses_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| {
                p.get("text")
                    .or_else(|| p.get("refusal"))
                    .and_then(Value::as_str)
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub(crate) fn extract_responses_output_items(output: Option<&Value>) -> Vec<RawResponseItem> {
    let Some(arr) = output.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in arr {
        let Some(rec) = entry.as_object() else {
            continue;
        };
        let etype = rec.get("type").and_then(Value::as_str).unwrap_or("");
        match etype {
            "reasoning" => {
                let s = rec
                    .get("summary")
                    .map(extract_responses_text)
                    .unwrap_or_default();
                let b = rec
                    .get("content")
                    .map(extract_responses_text)
                    .unwrap_or_default();
                let combined: Vec<&str> = [s.as_str(), b.as_str()]
                    .into_iter()
                    .filter(|p| !p.trim().is_empty())
                    .collect();
                if !combined.is_empty() {
                    items.push(RawResponseItem::thinking(combined.join("\n\n")));
                }
            }
            "message" => {
                let t = rec
                    .get("content")
                    .map(extract_responses_text)
                    .unwrap_or_default();
                if !t.trim().is_empty() {
                    items.push(RawResponseItem::assistant(t));
                }
            }
            "function_call" | "custom_tool_call" | "mcp_call" => {
                let name = rec
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(etype)
                    .to_owned();
                let cid = rec
                    .get("call_id")
                    .or_else(|| rec.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                items.push(RawResponseItem {
                    kind: PromptBlockKind::ToolCall,
                    label: format!("Tool Call: {name}"),
                    text: format_tool_args(rec.get("arguments").or_else(|| rec.get("input"))),
                    tool_name: Some(name),
                    tool_call_id: cid,
                });
            }
            "web_search_call" | "file_search_call" | "code_interpreter_call" => {
                let cid = rec.get("id").and_then(Value::as_str).map(str::to_owned);
                let args = rec
                    .get("action")
                    .or_else(|| rec.get("queries"))
                    .or_else(|| rec.get("code"))
                    .or_else(|| rec.get("status"));
                items.push(RawResponseItem {
                    kind: PromptBlockKind::ToolCall,
                    label: format!("Tool Call: {etype}"),
                    text: format_tool_args(args),
                    tool_name: Some(etype.to_owned()),
                    tool_call_id: cid,
                });
            }
            _ => {}
        }
    }
    items
}

pub(crate) fn format_tool_args(raw: Option<&Value>) -> String {
    let Some(val) = raw else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if (trimmed.starts_with('{') || trimmed.starts_with('['))
            && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
            && let Ok(pretty) = serde_json::to_string_pretty(&parsed)
        {
            return pretty;
        }
        return trimmed.to_owned();
    }
    serde_json::to_string_pretty(val).unwrap_or_default()
}

pub(crate) fn finalize_items_to_blocks(
    items: Vec<RawResponseItem>,
    redact: bool,
) -> Vec<PromptBlock> {
    let mut blocks = Vec::new();
    let mut cumulative = 0u64;
    for item in items {
        let raw_trimmed = item.text.trim();
        if raw_trimmed.is_empty() && item.kind != PromptBlockKind::ToolCall {
            continue;
        }
        let mut text = if redact {
            redact_text(raw_trimmed)
        } else {
            raw_trimmed.to_owned()
        };
        let mut truncated = false;
        let text_chars = text.chars().count();
        let limit =
            if item.text.chars().count() >= MAX_RESPONSE_BLOCK_CHARS + REDACTION_MARGIN_CHARS {
                MAX_RESPONSE_BLOCK_CHARS.min(text_chars.saturating_sub(REDACTION_MARGIN_CHARS))
            } else {
                MAX_RESPONSE_BLOCK_CHARS
            };
        if text_chars > limit {
            let head: String = text.chars().take(limit).collect();
            text = format!("{head}\n… [truncated {} chars]", text_chars - limit);
            truncated = true;
        }
        let idx = blocks.len();
        let est = estimate_tokens(
            if text.is_empty() {
                item.tool_name.as_deref().unwrap_or(&item.label)
            } else {
                &text
            },
            None,
        );
        cumulative = cumulative.saturating_add(est);
        let mut hasher = Sha256::new();
        hasher.update(
            format!(
                "{:?}:{}:{}",
                item.kind,
                item.tool_name.as_deref().unwrap_or(""),
                text
            )
            .as_bytes(),
        );
        let hash = hex_encode(&hasher.finalize())[..16].to_owned();
        let preview = if item.kind == PromptBlockKind::ToolCall {
            format!(
                "{}({})",
                item.tool_name.as_deref().unwrap_or("tool"),
                make_preview(&text, "")
            )
        } else {
            make_preview(&text, &item.label)
        };
        blocks.push(PromptBlock {
            id: format!("resp-{idx}"),
            index: idx,
            section: PromptBlockSection::Response,
            section_index: idx,
            kind: item.kind,
            role: Some("assistant".to_owned()),
            label: item.label,
            tool_name: item.tool_name,
            tool_call_id: item.tool_call_id,
            tool_count: None,
            tools: None,
            text: Some(if text.is_empty() {
                "{}".to_owned()
            } else {
                text
            }),
            preview,
            raw_data: None,
            headings: None,
            cache_control: None,
            estimated_tokens: est,
            cumulative_estimated_tokens: cumulative,
            content_hash: hash.clone(),
            wire_hash: hash,
            truncated: truncated.then_some(true),
            volatile_header: None,
            inherited_from_thread: None,
        });
    }
    blocks
}
