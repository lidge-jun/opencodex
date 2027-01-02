//! Tool definition parsing, text sanitization, and prompt block builders.

use serde_json::{Map, Value};

use crate::secret::{REDACTED, redact_text};

use super::parser::{
    canonical_json, estimate_tokens, prompt_hash, read_cache_control, sha12, strip_cache_control,
};
use super::retained_size::is_sensitive_field;
use super::{
    CacheBreakpointInfo, PromptBlock, PromptBlockKind, PromptBlockSection, PromptToolDefinition,
    WireFormat,
};

const MAX_BLOCK_TEXT_CHARS: usize = 256_000;
const MAX_RAW_DATA_CHARS: usize = 64_000;
const PREVIEW_MAX_CHARS: usize = 120;

pub(crate) fn sanitize_text(text: &str, redact: bool) -> (String, bool) {
    let safe = if redact {
        redact_text(text)
    } else {
        text.to_owned()
    };
    let chars = safe.chars().count();
    if chars <= MAX_BLOCK_TEXT_CHARS {
        return (safe, false);
    }
    let head: String = safe.chars().take(MAX_BLOCK_TEXT_CHARS).collect();
    (
        format!(
            "{head}\n… [truncated {} chars]",
            chars - MAX_BLOCK_TEXT_CHARS
        ),
        true,
    )
}

pub(crate) fn make_preview(text: &str, fallback: &str) -> String {
    let candidate = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("```"))
        .unwrap_or("");
    if candidate.is_empty() {
        return fallback.to_owned();
    }
    let clean = candidate
        .trim_start_matches('#')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if clean.chars().count() > PREVIEW_MAX_CHARS {
        format!(
            "{}…",
            clean
                .chars()
                .take(PREVIEW_MAX_CHARS - 1)
                .collect::<String>()
        )
    } else {
        clean
    }
}

pub fn strip_large_base64(value: &Value, redact: bool, depth: usize) -> Value {
    if depth > 8 {
        return Value::String("[…]".to_owned());
    }
    match value {
        Value::String(s) => {
            if s.starts_with("data:") && s.len() > 512 {
                let raw_mime = s[5..].split([';', ',']).next().unwrap_or("");
                let mime = sanitize_data_uri_mime(raw_mime, redact);
                let kb = ((s.len() as f64 * 0.75) / 1024.0).round().max(1.0) as u64;
                return Value::String(format!("[data-uri: {mime}, ~{kb} KB]"));
            }
            let safe = if redact { redact_text(s) } else { s.clone() };
            let chars = safe.chars().count();
            if chars <= MAX_RAW_DATA_CHARS {
                Value::String(safe)
            } else {
                let head: String = safe.chars().take(MAX_RAW_DATA_CHARS).collect();
                Value::String(format!(
                    "{head}… [truncated {} chars]",
                    chars - MAX_RAW_DATA_CHARS
                ))
            }
        }
        Value::Array(arr) => Value::Array(
            arr.iter()
                .take(200)
                .map(|v| strip_large_base64(v, redact, depth + 1))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if redact && is_sensitive_field(k) {
                    out.insert(k.clone(), Value::String(REDACTED.to_owned()));
                } else if matches!(k.as_str(), "data" | "encrypted_content" | "signature")
                    && let Some(s) = v.as_str()
                    && s.len() > 256
                {
                    out.insert(
                        k.clone(),
                        Value::String(format!("[{k}: {} chars]", s.len())),
                    );
                } else {
                    out.insert(k.clone(), strip_large_base64(v, redact, depth + 1));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub(crate) fn safe_json_pretty(value: &Value, redact: bool) -> String {
    let cleaned = strip_large_base64(value, redact, 0);
    let raw = match cleaned {
        Value::String(s) => s,
        other => serde_json::to_string_pretty(&other).unwrap_or_default(),
    };
    sanitize_text(&raw, redact).0
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn text_block(
    section: PromptBlockSection,
    section_index: usize,
    kind: PromptBlockKind,
    role: Option<&str>,
    label: &str,
    tool_name: Option<String>,
    tool_call_id: Option<String>,
    raw_text: &str,
    model_id: Option<&str>,
    redact: bool,
    content_hash: String,
    wire_hash: String,
    cache_control: Option<CacheBreakpointInfo>,
    volatile_header: bool,
) -> PromptBlock {
    let (text, truncated) = sanitize_text(raw_text, redact);
    let preview = make_preview(&text, tool_name.as_deref().unwrap_or(label));
    let estimated_tokens = estimate_tokens(raw_text, model_id);
    PromptBlock {
        id: String::new(),
        index: 0,
        section,
        section_index,
        kind,
        role: role.map(str::to_owned),
        label: label.to_owned(),
        tool_name,
        tool_call_id,
        tool_count: None,
        tools: None,
        text: Some(text),
        preview,
        raw_data: None,
        headings: None,
        cache_control,
        estimated_tokens,
        cumulative_estimated_tokens: 0,
        content_hash,
        wire_hash,
        truncated: truncated.then_some(true),
        volatile_header: volatile_header.then_some(true),
        inherited_from_thread: None,
    }
}

fn is_valid_mime_part(part: &str) -> bool {
    !part.is_empty()
        && part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

fn sanitize_data_uri_mime(raw_mime: &str, redact: bool) -> String {
    if raw_mime.len() > 64 {
        return "binary".to_owned();
    }
    let Some((major, minor)) = raw_mime.split_once('/') else {
        return "binary".to_owned();
    };
    if minor.contains('/') || !is_valid_mime_part(major) || !is_valid_mime_part(minor) {
        return "binary".to_owned();
    }
    if redact && redact_text(raw_mime) != raw_mime {
        return "binary".to_owned();
    }
    raw_mime.to_owned()
}

pub(crate) fn summarize_media_block(block: &Map<String, Value>, redact: bool) -> String {
    let clean = |s: &str| -> String { if redact { redact_text(s) } else { s.to_owned() } };
    if let Some(src) = block.get("source").and_then(Value::as_object) {
        let media_type = clean(
            src.get("media_type")
                .and_then(Value::as_str)
                .unwrap_or("binary"),
        );
        let btype = clean(block.get("type").and_then(Value::as_str).unwrap_or("image"));
        if let Some(url) = src.get("url").and_then(Value::as_str) {
            let safe_url = clean(url);
            let head: String = safe_url.chars().take(80).collect();
            return format!("[{btype}: {media_type} ({head})]");
        }
        let kb = src
            .get("data")
            .and_then(Value::as_str)
            .map(|d| ((d.len() as f64 * 0.75) / 1024.0).round().max(1.0) as u64);
        return match kb {
            Some(k) => format!("[{btype}: {media_type}, ~{k} KB]"),
            None => format!("[{btype}: {media_type}]"),
        };
    }
    if let Some(inline) = block.get("inlineData").and_then(Value::as_object) {
        let mime = clean(
            inline
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or("binary"),
        );
        let kb = inline
            .get("data")
            .and_then(Value::as_str)
            .filter(|d| !d.is_empty())
            .map(|d| ((d.len() as f64 * 0.75) / 1024.0).round().max(1.0) as u64);
        return match kb {
            Some(k) => format!("[Media: {mime}, ~{k} KB]"),
            None => format!("[Media: {mime}]"),
        };
    }
    format!(
        "[{}]",
        clean(block.get("type").and_then(Value::as_str).unwrap_or("media"))
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn image_block(
    section_index: usize,
    role: Option<&str>,
    label: &str,
    part: &Map<String, Value>,
    redact: bool,
    content_hash: String,
    wire_hash: String,
    cache_control: Option<CacheBreakpointInfo>,
) -> PromptBlock {
    let summary = summarize_media_block(part, redact);
    PromptBlock {
        id: String::new(),
        index: 0,
        section: PromptBlockSection::Messages,
        section_index,
        kind: PromptBlockKind::Image,
        role: role.map(str::to_owned),
        label: label.to_owned(),
        tool_name: None,
        tool_call_id: None,
        tool_count: None,
        tools: None,
        text: Some(summary.clone()),
        preview: summary,
        raw_data: None,
        headings: None,
        cache_control,
        estimated_tokens: 1_000,
        cumulative_estimated_tokens: 0,
        content_hash,
        wire_hash,
        truncated: None,
        volatile_header: None,
        inherited_from_thread: None,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn other_block(
    section_index: usize,
    role: Option<&str>,
    label: &str,
    value: &Value,
    model_id: Option<&str>,
    redact: bool,
    wire_hash: String,
    cache_control: Option<CacheBreakpointInfo>,
) -> PromptBlock {
    let text = safe_json_pretty(value, redact);
    let preview = make_preview(&text, label);
    let estimated_tokens = estimate_tokens(&text, model_id);
    PromptBlock {
        id: String::new(),
        index: 0,
        section: PromptBlockSection::Messages,
        section_index,
        kind: PromptBlockKind::Other,
        role: role.map(str::to_owned),
        label: label.to_owned(),
        tool_name: None,
        tool_call_id: None,
        tool_count: None,
        tools: None,
        text: Some(text),
        preview,
        raw_data: None,
        headings: None,
        cache_control,
        estimated_tokens,
        cumulative_estimated_tokens: 0,
        content_hash: wire_hash.clone(),
        wire_hash,
        truncated: None,
        volatile_header: None,
        inherited_from_thread: None,
    }
}

pub(crate) fn build_tools_block(
    raw_tools: &[Value],
    wire_format: WireFormat,
    model_id: Option<&str>,
    redact: bool,
) -> Option<PromptBlock> {
    if raw_tools.is_empty() {
        return None;
    }
    let mut defs = Vec::new();
    for (i, raw) in raw_tools.iter().enumerate() {
        let Some(obj) = raw.as_object() else { continue };
        let cache_control = read_cache_control(raw);
        if wire_format == WireFormat::Google
            && let Some(decls) = obj.get("functionDeclarations").and_then(Value::as_array)
        {
            for decl in decls {
                let Some(d) = decl.as_object() else { continue };
                let name = d
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("tool_{}", defs.len()));
                let desc = d
                    .get("description")
                    .and_then(Value::as_str)
                    .map(|s| if redact { redact_text(s) } else { s.to_owned() });
                let schema = d
                    .get("parameters")
                    .map(|p| strip_large_base64(p, redact, 0));
                let raw_text = canonical_json(decl);
                defs.push(PromptToolDefinition {
                    name,
                    description: desc,
                    schema,
                    cache_control: None,
                    estimated_tokens: estimate_tokens(&raw_text, model_id),
                    content_hash: sha12(&raw_text),
                });
            }
            continue;
        }
        let (name, desc, schema) = if wire_format == WireFormat::OpenaiChat
            && obj.get("type").and_then(Value::as_str) == Some("function")
            && let Some(f) = obj.get("function").and_then(Value::as_object)
        {
            (
                f.get("name")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("tool_{i}")),
                f.get("description").and_then(Value::as_str),
                f.get("parameters"),
            )
        } else {
            (
                obj.get("name")
                    .or_else(|| obj.get("type"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("tool_{i}")),
                obj.get("description").and_then(Value::as_str),
                obj.get("input_schema")
                    .or_else(|| obj.get("parameters"))
                    .or_else(|| obj.get("format")),
            )
        };
        let clean_desc = desc.map(|s| if redact { redact_text(s) } else { s.to_owned() });
        let clean_schema = schema.map(|s| strip_large_base64(s, redact, 0));
        let stripped = canonical_json(&strip_cache_control(raw));
        defs.push(PromptToolDefinition {
            name,
            description: clean_desc,
            schema: clean_schema,
            cache_control,
            estimated_tokens: estimate_tokens(&stripped, model_id),
            content_hash: sha12(&stripped),
        });
    }
    if defs.is_empty() {
        return None;
    }
    let last_cache = defs.iter().rev().find_map(|t| t.cache_control.clone());
    let total_tok: u64 = defs.iter().map(|t| t.estimated_tokens).sum();
    let preview_names: Vec<&str> = defs.iter().take(5).map(|t| t.name.as_str()).collect();
    let more = if defs.len() > 5 {
        format!(" +{}", defs.len() - 5)
    } else {
        String::new()
    };
    let preview = format!("{}{more}", preview_names.join(", "));
    let stripped_all = Value::Array(raw_tools.iter().map(strip_cache_control).collect());
    Some(PromptBlock {
        id: String::new(),
        index: 0,
        section: PromptBlockSection::Tools,
        section_index: 0,
        kind: PromptBlockKind::ToolDefinitions,
        role: None,
        label: format!("Tools ({})", defs.len()),
        tool_name: None,
        tool_call_id: None,
        tool_count: Some(defs.len()),
        tools: Some(defs),
        text: None,
        preview,
        raw_data: None,
        headings: None,
        cache_control: last_cache,
        estimated_tokens: total_tok,
        cumulative_estimated_tokens: 0,
        content_hash: prompt_hash(&stripped_all),
        wire_hash: prompt_hash(&Value::Array(raw_tools.to_vec())),
        truncated: None,
        volatile_header: None,
        inherited_from_thread: None,
    })
}
