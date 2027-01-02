//! Pure native OpenAI context windows, compaction budgets, and discovered pricing classification.

use std::collections::BTreeMap;

use serde_json::{Map, Number, Value, json};

use super::metadata::{
    NATIVE_DAYBREAK_BLUE_MODEL, NATIVE_GPT6_ASTRA_MINOR_MODEL, NATIVE_GPT6_ASTRA_MODEL,
    NATIVE_GPT6_DEFAULT_CONTEXT, NATIVE_GPT6_LUNA_MODEL, NATIVE_GPT6_MAX_CONTEXT,
    NATIVE_GPT6_SOL_MODEL, NATIVE_GPT56_CONTEXT_WINDOW, NATIVE_GPT56_MAX_INPUT_TOKENS,
    NATIVE_GPT61_DEFAULT_CONTEXT, NATIVE_GPT61_SOL_MODEL, NATIVE_GPT61_TERRA_MODEL,
    NATIVE_GPT62_ASTRA_MODEL, NATIVE_GPT62_SOL_MODEL, NATIVE_GPT63_ASTRA_MODEL,
    discovered_native_row, is_configured_native_model, pinned_native_capability_entry,
    trusted_account_bound_slug,
};
use super::types::{CatalogEnv, NativeContextLimits, RawEntry};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeContextOverride {
    pub context_window: Option<u64>,
    pub max_context_window: Option<u64>,
    pub max_input_tokens: Option<u64>,
}

pub fn positive_u64_value(value: Option<&Value>) -> Option<u64> {
    let v = value?;
    if let Some(u) = v.as_u64() {
        return (u > 0 && u <= crate::quota::MAX_SAFE_JS_INTEGER).then_some(u);
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
        && f.fract() == 0.0
        && f > 0.0
        && f <= crate::quota::MAX_SAFE_JS_INTEGER as f64
    {
        return Some(f as u64);
    }
    None
}

pub fn positive_u64_field(entry: &RawEntry, key: &str) -> Option<u64> {
    positive_u64_value(entry.get(key))
}

pub fn apply_provider_context_cap(window: Option<u64>, cap: Option<u64>) -> Option<u64> {
    match (window, cap.filter(|c| *c > 0)) {
        (Some(w), Some(c)) if w > 0 => Some(w.min(c)),
        (w, _) => w,
    }
}

pub fn resolve_unknown_routed_context_window(cap: Option<u64>) -> u64 {
    cap.filter(|c| *c > 0).unwrap_or(128_000)
}

pub fn clamp_auto_compact_token_limit(
    context_window: u64,
    max_input_tokens: Option<u64>,
    configured_limit: Option<u64>,
) -> u64 {
    let ninety = ((context_window as f64) * 0.9).floor() as u64;
    let mut best = ninety.min(context_window);
    if let Some(limit) = max_input_tokens.filter(|v| *v > 0) {
        best = best.min(limit);
    }
    if let Some(limit) = configured_limit.filter(|v| *v > 0) {
        best = best.min(limit);
    }
    best
}

pub fn native_context_override(slug: &str, env: &CatalogEnv) -> Option<NativeContextOverride> {
    match slug {
        "gpt-5.5" => Some(NativeContextOverride {
            context_window: Some(272_000),
            max_context_window: Some(272_000),
            max_input_tokens: None,
        }),
        "gpt-5.6-sol" | "gpt-5.6-terra" | "gpt-5.6-luna" | NATIVE_DAYBREAK_BLUE_MODEL => {
            Some(NativeContextOverride {
                context_window: Some(NATIVE_GPT56_CONTEXT_WINDOW),
                max_context_window: Some(NATIVE_GPT56_MAX_INPUT_TOKENS),
                max_input_tokens: Some(NATIVE_GPT56_MAX_INPUT_TOKENS),
            })
        }
        NATIVE_GPT6_ASTRA_MODEL
        | NATIVE_GPT6_SOL_MODEL
        | NATIVE_GPT6_LUNA_MODEL
        | NATIVE_GPT62_ASTRA_MODEL
        | NATIVE_GPT63_ASTRA_MODEL
        | NATIVE_GPT6_ASTRA_MINOR_MODEL => Some(NativeContextOverride {
            context_window: Some(NATIVE_GPT6_DEFAULT_CONTEXT),
            max_context_window: Some(NATIVE_GPT6_MAX_CONTEXT),
            max_input_tokens: Some(NATIVE_GPT6_MAX_CONTEXT),
        }),
        NATIVE_GPT61_SOL_MODEL | NATIVE_GPT61_TERRA_MODEL | NATIVE_GPT62_SOL_MODEL => {
            Some(NativeContextOverride {
                context_window: Some(NATIVE_GPT61_DEFAULT_CONTEXT),
                max_context_window: Some(NATIVE_GPT6_MAX_CONTEXT),
                max_input_tokens: Some(NATIVE_GPT6_MAX_CONTEXT),
            })
        }
        _ => {
            if let Some(discovered) = discovered_native_row(slug, env) {
                let cw = positive_u64_field(discovered, "context_window")
                    .unwrap_or(NATIVE_GPT6_DEFAULT_CONTEXT);
                let max_cw = cw.max(
                    positive_u64_field(discovered, "max_context_window")
                        .unwrap_or(NATIVE_GPT6_MAX_CONTEXT),
                );
                Some(NativeContextOverride {
                    context_window: Some(cw),
                    max_context_window: Some(max_cw),
                    max_input_tokens: Some(max_cw),
                })
            } else if is_configured_native_model(slug, env) {
                Some(NativeContextOverride {
                    context_window: Some(NATIVE_GPT6_DEFAULT_CONTEXT),
                    max_context_window: Some(NATIVE_GPT6_MAX_CONTEXT),
                    max_input_tokens: Some(NATIVE_GPT6_MAX_CONTEXT),
                })
            } else {
                None
            }
        }
    }
}

pub fn native_openai_configured_context_limit(
    slug: &str,
    limits: Option<&NativeContextLimits>,
) -> Option<u64> {
    let limits = limits?;
    let overlay = limits
        .model_windows
        .get(slug)
        .copied()
        .filter(|v| *v > 0)
        .or_else(|| limits.provider_window.filter(|v| *v > 0));
    let cap = limits.cap.filter(|v| *v > 0);
    match (overlay, cap) {
        (Some(o), Some(c)) => Some(o.min(c)),
        (Some(o), None) => Some(o),
        (None, Some(c)) => Some(c),
        (None, None) => None,
    }
}

fn long_window_opt_in_ceiling(slug: &str, env: &CatalogEnv) -> Option<u64> {
    if matches!(
        slug,
        "gpt-5.6-sol" | "gpt-5.6-terra" | "gpt-5.6-luna" | NATIVE_DAYBREAK_BLUE_MODEL
    ) {
        return Some(NATIVE_GPT56_MAX_INPUT_TOKENS);
    }
    let ov = native_context_override(slug, env)?;
    let default_window = ov.context_window.filter(|v| *v > 0)?;
    let long_window = ov.max_context_window.filter(|v| *v > 0)?;
    (long_window > default_window).then_some(long_window)
}

pub fn narrow_native_openai_context_window(
    raw: Option<u64>,
    slug: &str,
    limits: Option<&NativeContextLimits>,
    env: &CatalogEnv,
) -> Option<u64> {
    let raw = raw?;
    let Some(limit) = native_openai_configured_context_limit(slug, limits) else {
        return Some(raw);
    };
    if limit <= raw {
        return Some(limit);
    }
    match long_window_opt_in_ceiling(slug, env) {
        Some(ceiling) => Some(raw.max(limit.min(ceiling))),
        None => Some(raw),
    }
}

pub fn native_openai_context_window(
    slug: &str,
    limits: Option<&NativeContextLimits>,
    env: &CatalogEnv,
) -> Option<u64> {
    let raw = native_context_override(slug, env)
        .and_then(|ov| ov.context_window)
        .or_else(|| {
            pinned_native_capability_entry(slug, env)
                .and_then(|e| positive_u64_field(&e, "context_window"))
        });
    narrow_native_openai_context_window(raw, slug, limits, env)
}

pub fn native_openai_max_input_tokens(
    slug: &str,
    limits: Option<&NativeContextLimits>,
    env: &CatalogEnv,
) -> Option<u64> {
    let raw = native_context_override(slug, env).and_then(|ov| ov.max_input_tokens)?;
    let window = native_openai_context_window(slug, limits, env);
    let narrowed = narrow_native_openai_context_window(Some(raw), slug, limits, env).unwrap_or(raw);
    Some(window.map_or(narrowed, |w| narrowed.min(w)))
}

pub fn native_openai_auto_compact_token_limit(
    slug: &str,
    limits: Option<&NativeContextLimits>,
    env: &CatalogEnv,
) -> Option<u64> {
    let context_window = native_openai_context_window(slug, limits, env)?;
    let configured = limits
        .and_then(|l| l.model_auto_compact_token_limits.get(slug).copied())
        .filter(|v| *v > 0);
    Some(clamp_auto_compact_token_limit(
        context_window,
        native_openai_max_input_tokens(slug, limits, env),
        configured,
    ))
}

pub fn apply_native_compaction_budget(
    entry: &mut RawEntry,
    retained: Option<&RawEntry>,
    window: u64,
    ceiling: u64,
    configured: Option<u64>,
) {
    let current = retained.and_then(|r| positive_u64_field(r, "auto_compact_token_limit"));
    let mut original = current.map_or(ceiling, |c| c.min(ceiling));
    if let Some(prior) = retained
        .and_then(|r| r.get("opencodex_native_compaction"))
        .and_then(Value::as_object)
    {
        let ninety = ((window as f64) * 0.9).floor() as u64;
        if prior.get("slug") == entry.get("slug")
            && positive_u64_field(prior, "window") == Some(window)
            && positive_u64_field(prior, "applied") == current
            && let (Some(curr), Some(orig)) = (current, positive_u64_field(prior, "original"))
            && orig > curr
            && orig <= ninety
        {
            original = orig.min(ceiling);
        }
    }
    let applied = clamp_auto_compact_token_limit(window, Some(original), configured);
    entry.insert(
        "auto_compact_token_limit".to_string(),
        Value::Number(Number::from(applied)),
    );
    if applied < original {
        let slug = entry.get("slug").cloned().unwrap_or(Value::Null);
        entry.insert(
            "opencodex_native_compaction".to_string(),
            json!({ "slug": slug, "window": window, "original": original, "applied": applied }),
        );
    } else {
        entry.remove("opencodex_native_compaction");
    }
}

pub fn apply_native_openai_context_override(
    entry: &mut RawEntry,
    limits: Option<&NativeContextLimits>,
    env: &CatalogEnv,
) {
    let native_slug = trusted_account_bound_slug(entry).or_else(|| {
        entry
            .get("slug")
            .and_then(Value::as_str)
            .filter(|s| !s.contains('/'))
            .map(str::to_string)
    });
    let Some(native_slug) = native_slug else {
        return;
    };
    let ov = native_context_override(&native_slug, env);
    let incoming_context = positive_u64_field(entry, "context_window");
    let configured_limit = native_openai_configured_context_limit(&native_slug, limits);
    if let Some(ov) = ov {
        if let Some(raw_ctx) = ov.context_window {
            let ctx = native_openai_context_window(&native_slug, limits, env).unwrap_or(raw_ctx);
            entry.insert(
                "context_window".to_string(),
                Value::Number(Number::from(ctx)),
            );
        }
        if let Some(raw_max) = ov.max_context_window {
            let max_ctx =
                apply_provider_context_cap(Some(raw_max), configured_limit).unwrap_or(raw_max);
            entry.insert(
                "max_context_window".to_string(),
                Value::Number(Number::from(max_ctx)),
            );
        }
    }
    for key in ["context_window", "max_context_window"] {
        if let Some(cur) = positive_u64_field(entry, key) {
            let capped = apply_provider_context_cap(Some(cur), configured_limit).unwrap_or(cur);
            if capped != cur {
                entry.insert(key.to_string(), Value::Number(Number::from(capped)));
            }
        }
    }
    if let Some(effective_ctx) = positive_u64_field(entry, "context_window") {
        let configured = limits
            .and_then(|l| l.model_auto_compact_token_limits.get(&native_slug).copied())
            .filter(|v| *v > 0);
        let hard_limits = limits.map(|l| NativeContextLimits {
            cap: l.cap,
            provider_window: l.provider_window,
            model_windows: l.model_windows.clone(),
            model_auto_compact_token_limits: BTreeMap::new(),
        });
        let derived =
            native_openai_auto_compact_token_limit(&native_slug, hard_limits.as_ref(), env);
        let retained = (incoming_context.is_none() || incoming_context == Some(effective_ctx))
            .then(|| entry.clone());
        let max_in = native_openai_max_input_tokens(&native_slug, limits, env)
            .or_else(|| ov.and_then(|o| o.max_input_tokens));
        let ceiling = clamp_auto_compact_token_limit(effective_ctx, max_in, derived);
        apply_native_compaction_budget(
            entry,
            retained.as_ref(),
            effective_ctx,
            ceiling,
            derived.and(configured),
        );
    }
}

fn is_valid_pricing_rate_str(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    if bytes.get(i) == Some(&b'-') {
        i += 1;
    }
    let int_start = i;
    while bytes.get(i).is_some_and(u8::is_ascii_digit) {
        i += 1;
    }
    if i == int_start {
        return false;
    }
    if bytes.get(i) == Some(&b'.') {
        i += 1;
        let frac_start = i;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        if i == frac_start {
            return false;
        }
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(bytes.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        let exp_start = i;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        if i == exp_start {
            return false;
        }
    }
    i == bytes.len()
}

fn pricing_rate(value: Option<&Value>) -> Option<f64> {
    let v = value?;
    if let Some(n) = v.as_f64() {
        return (n.is_finite() && n >= 0.0).then_some(n);
    }
    let trimmed = v.as_str()?.trim();
    if !is_valid_pricing_rate_str(trimmed) {
        return None;
    }
    let parsed = trimmed.parse::<f64>().ok()?;
    (parsed.is_finite() && parsed >= 0.0).then_some(parsed)
}

fn flat_pricing_status(value: &Value) -> &'static str {
    let Some(obj) = value.as_object() else {
        return "unknown";
    };
    let mut rates = Vec::new();
    for (key, val) in obj {
        let is_currency = key == "currency"
            && val
                .as_str()
                .is_some_and(|s| s.len() == 3 && s.bytes().all(|b| b.is_ascii_uppercase()));
        let is_unit = key == "unit"
            && val
                .as_str()
                .is_some_and(|s| s == "per_token" || s == "per_million_tokens");
        if is_currency || is_unit {
            continue;
        }
        rates.push(pricing_rate(Some(val)));
    }
    if rates.iter().any(|r| r.is_some_and(|v| v > 0.0)) {
        return "paid";
    }
    if rates.iter().any(Option::is_none) {
        return "unknown";
    }
    let prompt = pricing_rate(obj.get("prompt").or_else(|| obj.get("input")));
    let completion = pricing_rate(obj.get("completion").or_else(|| obj.get("output")));
    if prompt.is_none() || completion.is_none() {
        return "unknown";
    }
    "free"
}

fn go_text_pricing_status(value: &Value) -> &'static str {
    let Some(text) = value.as_object() else {
        return "unknown";
    };
    let mut rates: Vec<Option<f64>> = Vec::new();
    if text.keys().any(|k| k != "input" && k != "output") {
        rates.push(None);
    }
    for side_key in ["input", "output"] {
        let side = text.get(side_key).and_then(Value::as_object);
        rates.push(pricing_rate(side.and_then(|s| s.get("price"))));
        let Some(side) = side else { continue };
        if side.keys().any(|k| k != "price" && k != "cache") {
            rates.push(None);
        }
        if let Some(cache) = side.get("cache") {
            if let Some(cache_obj) = cache.as_object().filter(|m| !m.is_empty()) {
                for (key, rate) in cache_obj {
                    if key == "read" || key == "write" {
                        rates.push(pricing_rate(Some(rate)));
                    } else {
                        rates.push(None);
                    }
                }
            } else {
                rates.push(None);
            }
        }
    }
    if rates.iter().any(|r| r.is_some_and(|v| v > 0.0)) {
        return "paid";
    }
    if rates.iter().any(Option::is_none) {
        return "unknown";
    }
    "free"
}

pub fn discovered_pricing_status(
    item: &Map<String, Value>,
    provider_name: Option<&str>,
) -> &'static str {
    let mut flat = Vec::new();
    if let Some(p) = item.get("pricing") {
        flat.push(flat_pricing_status(p));
    }
    if let Some(p) = item
        .get("metadata")
        .and_then(Value::as_object)
        .and_then(|m| m.get("pricing"))
    {
        flat.push(flat_pricing_status(p));
    }
    let go = item
        .get("cost")
        .and_then(Value::as_object)
        .and_then(|c| c.get("text"))
        .map(go_text_pricing_status);
    if go == Some("paid") || flat.contains(&"paid") {
        return "paid";
    }
    if go == Some("unknown") || flat.contains(&"unknown") {
        return "unknown";
    }
    if !flat.is_empty() {
        return "free";
    }
    if go == Some("free") && (provider_name.is_none() || provider_name == Some("opencode-go")) {
        "free"
    } else {
        "unknown"
    }
}
