//! Z.AI destination rules and GLM-5.3-Flash checkpoint summary budget protection.
//! Mirrors `src/adapters/openai-chat/summary-budget.ts`.

use ocx_wire::{JsonDoc, JsonValue};
use url::Url;

const PROTECTED_SUMMARY_CAP: u64 = 8192;
const MIN_CHECKPOINT_TRANSCRIPT_UTF16_LEN: usize = 2000;

/// Strict canonical Z.AI destination matcher (`https://z.ai` or `https://*.z.ai`, default port,
/// no credentials/query/fragment, canonical API paths).
pub fn is_canonical_zai_destination(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if parsed.scheme() != "https"
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host_lower = host.to_ascii_lowercase();
    if host_lower != "z.ai" && !is_subdomain(&host_lower, ".z.ai") {
        return false;
    }
    let path = parsed.path().trim_end_matches('/');
    matches!(path, "" | "/v1" | "/api/paas/v4" | "/api/coding/paas/v4")
}

fn is_glm_53_flash(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "glm-5.3-flash" | "zai/glm-5.3-flash" | "z-ai/glm-5.3-flash" | "zai-org/glm-5.3-flash"
    )
}

fn is_tiny_cap(value: Option<&JsonValue>) -> bool {
    let Some(n) = value.and_then(JsonValue::as_f64) else {
        return false;
    };
    n.is_finite() && n.fract() == 0.0 && (1.0..=1024.0).contains(&n)
}

fn text_content(value: Option<&JsonValue>) -> Option<String> {
    match value? {
        JsonValue::String(s) => Some(s.to_string_lossy().into_owned()),
        JsonValue::Array(parts) => {
            let mut texts = Vec::with_capacity(parts.len());
            for part in parts {
                let obj = part.as_object()?;
                if obj.get("type").and_then(JsonValue::as_str) != Some("text") {
                    return None;
                }
                texts.push(obj.get("text")?.as_str()?);
            }
            Some(texts.join("\n"))
        }
        _ => None,
    }
}

fn has_summary_keyword(instruction: &str) -> bool {
    let lower = instruction.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut i = 0;
    while i < bytes.len() {
        if !is_word(bytes[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && is_word(bytes[i]) {
            i += 1;
        }
        let word = &lower[start..i];
        if matches!(
            word,
            "summarize"
                | "summarise"
                | "summarization"
                | "summarisation"
                | "summarizer"
                | "summariser"
                | "summarizing"
                | "summarising"
                | "summary"
                | "checkpoint"
        ) {
            return true;
        }
    }
    false
}

fn is_subdomain(host_lower: &str, dot_suffix: &str) -> bool {
    host_lower.len() > dot_suffix.len()
        && host_lower.ends_with(dot_suffix)
        && !host_lower.starts_with('.')
}

fn find_ascii_case_insensitive(haystack: &[u8], needle_lower: &[u8]) -> Option<usize> {
    if needle_lower.is_empty() || haystack.len() < needle_lower.len() {
        return None;
    }
    haystack
        .windows(needle_lower.len())
        .position(|w| w.eq_ignore_ascii_case(needle_lower))
}

fn has_conversation_envelope(transcript: &str) -> bool {
    let bytes = transcript.as_bytes();
    let open = b"<conversation>";
    let close = b"</conversation>";
    let Some(open_pos) = find_ascii_case_insensitive(bytes, open) else {
        return false;
    };
    find_ascii_case_insensitive(&bytes[open_pos + open.len()..], close).is_some()
}

/// Protects emergency checkpoint summaries on Z.AI's `glm-5.3-flash` at `high`/`max` effort
/// by raising tiny caps (`1..=1024`) to `8192` and returning `true` (signaling effort `"low"`).
pub fn protect_glm_summary_budget(doc: &mut JsonDoc, base_url: &str, effort: Option<&str>) -> bool {
    if !is_canonical_zai_destination(base_url) {
        return false;
    }
    if !matches!(effort, Some("high" | "max")) {
        return false;
    }
    let Some(model) = doc.get("model").and_then(JsonValue::as_str) else {
        return false;
    };
    if !is_glm_53_flash(model) {
        return false;
    }
    if let Some(tools) = doc.get("tools")
        && !tools.as_array().is_some_and(|a| a.is_empty())
    {
        return false;
    }
    let tiny_max = is_tiny_cap(doc.get("max_tokens"));
    let tiny_comp = is_tiny_cap(doc.get("max_completion_tokens"));
    if !tiny_max && !tiny_comp {
        return false;
    }
    let Some(messages) = doc.get("messages").and_then(JsonValue::as_array) else {
        return false;
    };
    if messages.len() != 2 {
        return false;
    }
    let (Some(sys), Some(usr)) = (messages[0].as_object(), messages[1].as_object()) else {
        return false;
    };
    let sys_role = sys.get("role").and_then(JsonValue::as_str);
    let usr_role = usr.get("role").and_then(JsonValue::as_str);
    if !matches!(sys_role, Some("system" | "developer")) || usr_role != Some("user") {
        return false;
    }
    if sys.contains_key("tool_calls")
        || usr.contains_key("tool_calls")
        || sys.contains_key("function_call")
        || usr.contains_key("function_call")
    {
        return false;
    }
    let (Some(instruction), Some(transcript)) = (
        text_content(sys.get("content")),
        text_content(usr.get("content")),
    ) else {
        return false;
    };
    if !has_summary_keyword(&instruction) || !has_conversation_envelope(&transcript) {
        return false;
    }
    if transcript.encode_utf16().count() < MIN_CHECKPOINT_TRANSCRIPT_UTF16_LEN {
        return false;
    }
    if tiny_max {
        let _ = doc.set("max_tokens", JsonValue::from(PROTECTED_SUMMARY_CAP));
    }
    if tiny_comp {
        let _ = doc.set(
            "max_completion_tokens",
            JsonValue::from(PROTECTED_SUMMARY_CAP),
        );
    }
    true
}
