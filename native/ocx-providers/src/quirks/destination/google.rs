//! Google OpenAI-compatible destination matching and Gemini thought-signature preservation.
//! Mirrors `src/adapters/openai-chat/google-thought-signature.ts`,
//! `src/adapters/google-antigravity-wire.ts` (`isLikelyRealThoughtSignature`), and
//! `src/responses/provider-opaque-metadata.ts`.

use ocx_wire::{JsonObject, JsonValue};
use url::Url;

const MAX_SIGNATURE_BYTES: usize = 64 * 1024;

const SYNTHETIC_ID_PREFIXES: &[&str] = &[
    "fc",
    "ctc",
    "tsc",
    "call",
    "msg",
    "rs",
    "resp",
    "reasoning",
    "item",
    "ws",
    "toolu",
    "tool",
    "func",
    "function",
];

fn is_google_rep_host(host: &str) -> bool {
    let Some(rest) = host.strip_prefix("aiplatform.") else {
        return false;
    };
    let Some(loc) = rest.strip_suffix(".rep.googleapis.com") else {
        return false;
    };
    !loc.is_empty()
        && loc
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Strict canonical Google OpenAI-compatible destination matcher:
/// HTTPS default port, no credentials/query/fragment, official Google host
/// (`generativelanguage.googleapis.com`, `aiplatform.googleapis.com`,
/// `*-aiplatform.googleapis.com`, or `aiplatform.<loc>.rep.googleapis.com`),
/// and valid Google API path (`""`, `"/v1beta"`, `"/v1beta/openai"`, `"/v1"`, `"/v1/openai"`,
/// or `"/v1/projects/..."` / `"/v1beta1/projects/..."`).
pub fn is_google_openai_compat_base_url(base_url: &str) -> bool {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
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
    let lower = host.to_ascii_lowercase();
    let host_ok = lower == "generativelanguage.googleapis.com"
        || lower == "aiplatform.googleapis.com"
        || (lower.ends_with("-aiplatform.googleapis.com")
            && lower.len() > "-aiplatform.googleapis.com".len())
        || is_google_rep_host(&lower);
    if !host_ok {
        return false;
    }
    let path = parsed.path().trim_end_matches('/');
    matches!(
        path,
        "" | "/v1beta" | "/v1beta/openai" | "/v1" | "/v1/openai"
    ) || path.starts_with("/v1/projects/")
        || path.starts_with("/v1beta1/projects/")
}

pub fn is_carryable_signature(sig: &str) -> bool {
    !sig.is_empty() && sig.len() <= MAX_SIGNATURE_BYTES
}

pub fn is_likely_real_thought_signature(sig: &str) -> bool {
    if sig.len() < 16 || !is_carryable_signature(sig) {
        return false;
    }
    if sig == "skip_thought_signature_validator" || sig == "context_engineering_is_the_way_to_go" {
        return false;
    }
    let lower = sig.to_ascii_lowercase();
    for prefix in SYNTHETIC_ID_PREFIXES {
        if let Some(rest) = lower.strip_prefix(prefix)
            && (rest.starts_with('-') || rest.starts_with('_'))
        {
            return false;
        }
    }
    sig.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'_' | b'=' | b'-'))
}

/// Extracts bounded `extra_content.google.thought_signature` from a Chat tool_call item
/// ONLY when `base_url` is a canonical Google OpenAI-compatible host.
pub fn extract_chat_tool_call_google_thought_signature(
    raw_tool_call: &JsonObject,
    base_url: &str,
) -> Option<String> {
    if !is_google_openai_compat_base_url(base_url) {
        return None;
    }
    let sig = raw_tool_call
        .get("extra_content")?
        .as_object()?
        .get("google")?
        .as_object()?
        .get("thought_signature")?
        .as_str()?;
    is_likely_real_thought_signature(sig).then(|| sig.to_owned())
}

/// Builds `extra_content.google.thought_signature` for outbound Chat tool_calls on Google hosts only.
pub fn build_google_thought_signature_extra_content(
    signature: &str,
    base_url: &str,
) -> Option<JsonObject> {
    if !is_google_openai_compat_base_url(base_url) || !is_likely_real_thought_signature(signature) {
        return None;
    }
    let mut google = JsonObject::new();
    google.set("thought_signature", JsonValue::from(signature));
    let mut extra = JsonObject::new();
    extra.set("google", JsonValue::Object(google));
    Some(extra)
}
