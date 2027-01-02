use crate::codecs::common::{json_obj, obj_map};
use crate::ir::Usage;
use crate::json_doc::{JsString, JsonObject, JsonValue};

const MAX_SAFE_INT_F64: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum UsageWireKind {
    Responses,
    Chat,
    Anthropic,
    Gemini,
    Ollama,
}

/// Parses a non-negative `u64` token counter from either a JSON integer (up to `2^53 - 1`,
/// covering `> 2^32` values) or a base-10 stringified unsigned integer (full `u64` range).
pub fn parse_usage_u64(value: &JsonValue) -> Option<u64> {
    match value {
        JsonValue::Number(n) => {
            if !n.is_finite() || *n < 0.0 || n.fract() != 0.0 || *n > MAX_SAFE_INT_F64 {
                return None;
            }
            Some(*n as u64)
        }
        JsonValue::String(s) => {
            let text = s.as_str()?;
            if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            text.parse::<u64>().ok()
        }
        _ => None,
    }
}

pub fn obj_usage_u64(obj: &JsonObject, key: &str) -> Option<u64> {
    obj.get(key).and_then(parse_usage_u64)
}

/// Canonical inclusive input calculation for exclusive-input providers (e.g., Anthropic):
/// `fresh_input + cache_read + cache_write = total_input`.
pub fn inclusive_input_tokens(fresh_input: u64, cache_read: u64, cache_write: u64) -> u64 {
    fresh_input
        .saturating_add(cache_read)
        .saturating_add(cache_write)
}

/// Inverse split for exclusive-input encoders: derives fresh non-cached input tokens from
/// canonical inclusive `Usage`.
pub fn exclusive_input_tokens(usage: &Usage) -> u64 {
    let cache_read = usage
        .cache_read_input_tokens
        .or(usage.cached_input_tokens)
        .unwrap_or(0);
    let cache_write = usage.cache_creation_input_tokens.unwrap_or(0);
    usage
        .input_tokens
        .saturating_sub(cache_read)
        .saturating_sub(cache_write)
}

fn is_known_responses_usage_key(key: &str) -> bool {
    matches!(
        key,
        "input_tokens"
            | "output_tokens"
            | "total_tokens"
            | "input_tokens_details"
            | "output_tokens_details"
    )
}

fn is_known_responses_input_detail_key(key: &str) -> bool {
    matches!(
        key,
        "cached_tokens" | "cache_write_tokens" | "cache_write_1h_tokens"
    )
}

fn is_known_responses_output_detail_key(key: &str) -> bool {
    key == "reasoning_tokens"
}

fn is_known_chat_usage_key(key: &str) -> bool {
    matches!(
        key,
        "prompt_tokens"
            | "completion_tokens"
            | "total_tokens"
            | "input_tokens"
            | "output_tokens"
            | "prompt_tokens_details"
            | "completion_tokens_details"
            | "input_tokens_details"
            | "output_tokens_details"
    )
}

fn is_known_anthropic_usage_key(key: &str) -> bool {
    matches!(
        key,
        "input_tokens"
            | "output_tokens"
            | "cache_read_input_tokens"
            | "cache_creation_input_tokens"
            | "cache_creation"
            | "output_tokens_details"
    )
}

fn is_known_gemini_usage_key(key: &str) -> bool {
    matches!(
        key,
        "promptTokenCount"
            | "toolUsePromptTokenCount"
            | "candidatesTokenCount"
            | "thoughtsTokenCount"
            | "cachedContentTokenCount"
            | "totalTokenCount"
    )
}

fn is_known_ollama_usage_key(key: &str) -> bool {
    matches!(
        key,
        "prompt_eval_count" | "eval_count" | "prompt_eval_cached_count"
    )
}

fn extract_unknown_keys(obj: &JsonObject, is_known: fn(&str) -> bool) -> Option<JsonObject> {
    let mut extras = JsonObject::new();
    for (k, v) in obj.iter() {
        if k.as_str().is_none_or(|name| !is_known(name)) {
            extras.set(k.into_owned(), v.clone());
        }
    }
    (!extras.is_empty()).then_some(extras)
}

fn extract_chat_unknown_usage(usage: &JsonObject) -> Option<JsonObject> {
    let mut extras = extract_unknown_keys(usage, is_known_chat_usage_key).unwrap_or_default();
    let mut extra_in = JsonObject::new();
    for key in ["prompt_tokens_details", "input_tokens_details"] {
        if let Some(d) = obj_map(usage, key)
            && let Some(u) = extract_unknown_keys(d, is_known_responses_input_detail_key)
        {
            for (k, v) in u.iter() {
                extra_in.set(k.into_owned(), v.clone());
            }
        }
    }
    if !extra_in.is_empty() {
        extras.set("input_tokens_details", JsonValue::Object(extra_in));
    }
    let mut extra_out = JsonObject::new();
    for key in ["completion_tokens_details", "output_tokens_details"] {
        if let Some(d) = obj_map(usage, key)
            && let Some(u) = extract_unknown_keys(d, is_known_responses_output_detail_key)
        {
            for (k, v) in u.iter() {
                extra_out.set(k.into_owned(), v.clone());
            }
        }
    }
    if !extra_out.is_empty() {
        extras.set("output_tokens_details", JsonValue::Object(extra_out));
    }
    (!extras.is_empty()).then_some(extras)
}

fn responses_usage_has_extras(usage: &JsonObject) -> bool {
    if extract_unknown_keys(usage, is_known_responses_usage_key).is_some() {
        return true;
    }
    if let Some(in_details) = obj_map(usage, "input_tokens_details")
        && extract_unknown_keys(in_details, is_known_responses_input_detail_key).is_some()
    {
        return true;
    }
    if let Some(out_details) = obj_map(usage, "output_tokens_details")
        && extract_unknown_keys(out_details, is_known_responses_output_detail_key).is_some()
    {
        return true;
    }
    false
}

/// Normalizes a Responses API `usage` block with full `rawUsage` passthrough, stringified
/// integer support, and `> 2^32` (`u64`) counts.
pub fn normalize_responses_usage(raw: Option<&JsonObject>) -> Option<Usage> {
    let usage = raw?;
    let input_tokens = obj_usage_u64(usage, "input_tokens").unwrap_or(0);
    let output_tokens = obj_usage_u64(usage, "output_tokens").unwrap_or(0);
    let has_extras = responses_usage_has_extras(usage);
    if input_tokens == 0 && output_tokens == 0 && !has_extras {
        return None;
    }
    let in_details = obj_map(usage, "input_tokens_details");
    let out_details = obj_map(usage, "output_tokens_details");
    let cached = in_details.and_then(|d| obj_usage_u64(d, "cached_tokens"));
    let cache_write = in_details.and_then(|d| obj_usage_u64(d, "cache_write_tokens"));
    let cache_write_1h = in_details.and_then(|d| obj_usage_u64(d, "cache_write_1h_tokens"));
    let reasoning = out_details.and_then(|d| obj_usage_u64(d, "reasoning_tokens"));
    let total = obj_usage_u64(usage, "total_tokens");
    Some(Usage {
        input_tokens,
        output_tokens,
        total_tokens: total,
        cached_input_tokens: cached,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: cache_write,
        cache_creation_1h_input_tokens: cache_write_1h,
        reasoning_output_tokens: reasoning,
        upstream_reported: true,
        raw_usage: has_extras.then(|| usage.clone()),
        ..Usage::default()
    })
}

/// Normalizes an OpenAI Chat Completions `usage` block (also accepting Responses alias keys).
/// `prompt_tokens` is already inclusive of cached tokens and is never double-counted.
pub fn normalize_chat_usage(raw: Option<&JsonObject>) -> Option<Usage> {
    let usage = raw?;
    let prompt =
        obj_usage_u64(usage, "prompt_tokens").or_else(|| obj_usage_u64(usage, "input_tokens"));
    let completion =
        obj_usage_u64(usage, "completion_tokens").or_else(|| obj_usage_u64(usage, "output_tokens"));
    let raw_extras = extract_chat_unknown_usage(usage);
    if prompt.is_none() && completion.is_none() && raw_extras.is_none() {
        return None;
    }
    let input_tokens = prompt.unwrap_or(0);
    let output_tokens = completion.unwrap_or(0);
    let cached = obj_map(usage, "prompt_tokens_details")
        .and_then(|d| obj_usage_u64(d, "cached_tokens"))
        .or_else(|| {
            obj_map(usage, "input_tokens_details").and_then(|d| obj_usage_u64(d, "cached_tokens"))
        });
    let cache_write = obj_map(usage, "prompt_tokens_details")
        .and_then(|d| obj_usage_u64(d, "cache_write_tokens"))
        .or_else(|| {
            obj_map(usage, "input_tokens_details")
                .and_then(|d| obj_usage_u64(d, "cache_write_tokens"))
        });
    let cache_write_1h = obj_map(usage, "prompt_tokens_details")
        .and_then(|d| obj_usage_u64(d, "cache_write_1h_tokens"))
        .or_else(|| {
            obj_map(usage, "input_tokens_details")
                .and_then(|d| obj_usage_u64(d, "cache_write_1h_tokens"))
        });
    let reasoning = obj_map(usage, "completion_tokens_details")
        .and_then(|d| obj_usage_u64(d, "reasoning_tokens"))
        .or_else(|| {
            obj_map(usage, "output_tokens_details")
                .and_then(|d| obj_usage_u64(d, "reasoning_tokens"))
        });
    let total = obj_usage_u64(usage, "total_tokens")
        .or_else(|| Some(input_tokens.saturating_add(output_tokens)));
    Some(Usage {
        input_tokens,
        output_tokens,
        total_tokens: total,
        cached_input_tokens: cached,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: cache_write,
        cache_creation_1h_input_tokens: cache_write_1h,
        reasoning_output_tokens: reasoning,
        upstream_reported: true,
        raw_usage: raw_extras,
        ..Usage::default()
    })
}

fn check_optional_u64(obj: &JsonObject, key: &str) -> Result<Option<u64>, ()> {
    match obj.get(key) {
        None => Ok(None),
        Some(v) => parse_usage_u64(v).map(Some).ok_or(()),
    }
}

/// Normalizes an Anthropic Messages `usage` block.
/// Wire `input_tokens` is exclusive of cache read and cache creation, so canonical
/// `input_tokens = fresh_input + cache_read + cache_write`.
pub fn normalize_anthropic_usage(raw: Option<&JsonObject>) -> Option<Usage> {
    let usage = raw?;
    let fresh = check_optional_u64(usage, "input_tokens").ok()?;
    let output = check_optional_u64(usage, "output_tokens").ok()?;
    let cache_read = check_optional_u64(usage, "cache_read_input_tokens").ok()?;
    let cache_write = check_optional_u64(usage, "cache_creation_input_tokens").ok()?;
    let raw_extras = extract_unknown_keys(usage, is_known_anthropic_usage_key);
    if fresh.is_none()
        && output.is_none()
        && cache_read.is_none()
        && cache_write.is_none()
        && raw_extras.is_none()
    {
        return None;
    }
    let has_cache = cache_read.is_some() || cache_write.is_some();
    let cache_read_norm = has_cache.then(|| cache_read.unwrap_or(0));
    let cache_write_norm = has_cache.then(|| cache_write.unwrap_or(0));
    let cache_write_1h = obj_map(usage, "cache_creation")
        .and_then(|cc| obj_usage_u64(cc, "ephemeral_1h_input_tokens"))
        .map(|h1| h1.min(cache_write.unwrap_or(0)));
    let out_tokens = output.unwrap_or(0);
    let reasoning = obj_map(usage, "output_tokens_details")
        .and_then(|d| obj_usage_u64(d, "thinking_tokens"))
        .filter(|&t| t <= out_tokens);
    let total_input = inclusive_input_tokens(
        fresh.unwrap_or(0),
        cache_read.unwrap_or(0),
        cache_write.unwrap_or(0),
    );
    Some(Usage {
        input_tokens: total_input,
        output_tokens: out_tokens,
        total_tokens: Some(total_input.saturating_add(out_tokens)),
        cached_input_tokens: cache_read_norm,
        cache_read_input_tokens: cache_read_norm,
        cache_creation_input_tokens: cache_write_norm,
        cache_creation_1h_input_tokens: cache_write_1h,
        reasoning_output_tokens: reasoning,
        upstream_reported: true,
        raw_usage: raw_extras,
        ..Usage::default()
    })
}

/// Normalizes Gemini `usageMetadata`.
/// `input_tokens = promptTokenCount + toolUsePromptTokenCount` (inclusive of cached subset);
/// `output_tokens = candidatesTokenCount + thoughtsTokenCount`.
pub fn normalize_gemini_usage(raw: Option<&JsonObject>) -> Option<Usage> {
    let usage = raw?;
    let prompt = obj_usage_u64(usage, "promptTokenCount");
    let tool_prompt = obj_usage_u64(usage, "toolUsePromptTokenCount");
    let candidates = obj_usage_u64(usage, "candidatesTokenCount");
    let thoughts = obj_usage_u64(usage, "thoughtsTokenCount");
    let cached = obj_usage_u64(usage, "cachedContentTokenCount");
    let raw_extras = extract_unknown_keys(usage, is_known_gemini_usage_key);
    if prompt.is_none()
        && tool_prompt.is_none()
        && candidates.is_none()
        && thoughts.is_none()
        && cached.is_none()
        && raw_extras.is_none()
    {
        return None;
    }
    let input_tokens = prompt.unwrap_or(0).saturating_add(tool_prompt.unwrap_or(0));
    let output_tokens = candidates
        .unwrap_or(0)
        .saturating_add(thoughts.unwrap_or(0));
    Some(Usage {
        input_tokens,
        output_tokens,
        total_tokens: Some(input_tokens.saturating_add(output_tokens)),
        cached_input_tokens: cached,
        cache_read_input_tokens: cached,
        reasoning_output_tokens: thoughts,
        upstream_reported: true,
        raw_usage: raw_extras,
        ..Usage::default()
    })
}

/// Normalizes Ollama native usage (`prompt_eval_count`, `eval_count`, optional `prompt_eval_cached_count`).
pub fn normalize_ollama_usage(raw: Option<&JsonObject>) -> Option<Usage> {
    let usage = raw?;
    let input = obj_usage_u64(usage, "prompt_eval_count");
    let output = obj_usage_u64(usage, "eval_count");
    let raw_extras = extract_unknown_keys(usage, is_known_ollama_usage_key);
    if input.is_none() && output.is_none() && raw_extras.is_none() {
        return None;
    }
    let input_tokens = input.unwrap_or(0);
    let output_tokens = output.unwrap_or(0);
    let cached = obj_usage_u64(usage, "prompt_eval_cached_count").filter(|&c| c <= input_tokens);
    Some(Usage {
        input_tokens,
        output_tokens,
        total_tokens: Some(input_tokens.saturating_add(output_tokens)),
        cached_input_tokens: cached,
        cache_read_input_tokens: cached,
        upstream_reported: true,
        raw_usage: raw_extras,
        ..Usage::default()
    })
}

/// Unified entry point dispatching to the protocol-specific usage normalizer.
pub fn normalize_usage(kind: UsageWireKind, raw: Option<&JsonObject>) -> Option<Usage> {
    match kind {
        UsageWireKind::Responses => normalize_responses_usage(raw),
        UsageWireKind::Chat => normalize_chat_usage(raw),
        UsageWireKind::Anthropic => normalize_anthropic_usage(raw),
        UsageWireKind::Gemini => normalize_gemini_usage(raw),
        UsageWireKind::Ollama => normalize_ollama_usage(raw),
    }
}

fn u64_to_json_value(value: u64) -> JsonValue {
    if value <= 9_007_199_254_740_991 {
        JsonValue::from(value)
    } else {
        JsonValue::String(JsString::from(value.to_string()))
    }
}

/// Serializes canonical `Usage` back into a Responses API `usage` JSON object, preserving
/// unknown fields from `raw_usage` verbatim while keeping normalized known keys authoritative
/// (matches TS `responsesUsage` in `src/bridge/internal.ts`).
pub fn responses_usage_json(usage: Option<&Usage>) -> JsonValue {
    let Some(u) = usage else {
        return JsonValue::Object(json_obj([
            ("input_tokens", JsonValue::from(0u64)),
            ("output_tokens", JsonValue::from(0u64)),
            ("total_tokens", JsonValue::from(0u64)),
            (
                "input_tokens_details",
                JsonValue::Object(json_obj([("cached_tokens", JsonValue::from(0u64))])),
            ),
            (
                "output_tokens_details",
                JsonValue::Object(json_obj([("reasoning_tokens", JsonValue::from(0u64))])),
            ),
        ]));
    };

    let input_tokens = match u.context_total_tokens {
        Some(ctx) => ctx.saturating_sub(u.output_tokens),
        None => u.input_tokens,
    };
    let base_total = input_tokens.saturating_add(u.output_tokens);
    let total_tokens = match u.context_total_tokens {
        Some(ctx) => ctx,
        None => u.total_tokens.map_or(base_total, |t| t.max(base_total)),
    };

    let mut out = JsonObject::new();
    let mut input_details = JsonObject::new();
    let mut output_details = JsonObject::new();

    if let Some(raw) = &u.raw_usage {
        for (k, v) in raw.iter() {
            if k.as_str().is_some_and(is_known_responses_usage_key) {
                continue;
            }
            out.set(k.into_owned(), v.clone());
        }
        if let Some(raw_in) = obj_map(raw, "input_tokens_details") {
            for (k, v) in raw_in.iter() {
                if k.as_str().is_some_and(|name| {
                    name == "cache_write_tokens" || name == "cache_write_1h_tokens"
                }) {
                    continue;
                }
                input_details.set(k.into_owned(), v.clone());
            }
        }
        if let Some(raw_out) = obj_map(raw, "output_tokens_details") {
            for (k, v) in raw_out.iter() {
                output_details.set(k.into_owned(), v.clone());
            }
        }
    }

    out.set("input_tokens", u64_to_json_value(input_tokens));
    out.set("output_tokens", u64_to_json_value(u.output_tokens));
    out.set("total_tokens", u64_to_json_value(total_tokens));

    let cache_read = u
        .cached_input_tokens
        .or(u.cache_read_input_tokens)
        .unwrap_or(0)
        .min(input_tokens);
    input_details.set("cached_tokens", u64_to_json_value(cache_read));
    if let Some(write) = u.cache_creation_input_tokens {
        let clamped_write = write.min(input_tokens.saturating_sub(cache_read));
        input_details.set("cache_write_tokens", u64_to_json_value(clamped_write));
        if let Some(write_1h) = u.cache_creation_1h_input_tokens {
            input_details.set(
                "cache_write_1h_tokens",
                u64_to_json_value(write_1h.min(clamped_write)),
            );
        }
    }
    output_details.set(
        "reasoning_tokens",
        u64_to_json_value(u.reasoning_output_tokens.unwrap_or(0)),
    );

    out.set("input_tokens_details", JsonValue::Object(input_details));
    out.set("output_tokens_details", JsonValue::Object(output_details));
    JsonValue::Object(out)
}
