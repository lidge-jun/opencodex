use std::collections::HashMap;

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

const MAX_CREDIT_PRICE_USD: f64 = 1_000_000.0;
const MAX_COST4_RATE: f64 = 1_000_000.0;
const CODEX_FORWARD_BASE_URL: &str = "https://chatgpt.com/backend-api/codex";
pub(crate) const VALID_REASONING_EFFORTS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];
const VALID_CACHE_AFFINITIES: &[&str] = &["auto", "session", "turn", "off"];
const RETRY_ON_429_KEYS: &[&str] = &[
    "enabled",
    "attempts",
    "intervalMs",
    "maxIntervalMs",
    "respectRetryAfter",
];
const COST4_RATE_KEYS: &[&str] = &["input", "output", "cacheRead", "cacheWrite"];

/// Applies TS-compatible load-time sanitizers to an in-memory working document.
/// Never touches the source file on disk and preserves all unknown keys and `${ENV_VAR}` literals.
pub fn sanitize_for_load(doc: &mut JsonDoc) -> Vec<String> {
    let mut warnings = Vec::new();
    let Some(root) = doc.root_mut().as_object_mut() else {
        return warnings;
    };
    sanitize_removed_opencode_free(root, &mut warnings);
    sanitize_batch_access(root, &mut warnings);
    sanitize_model_pins(root, &mut warnings);
    sanitize_model_display_names(root, &mut warnings);
    sanitize_auto_review(root, &mut warnings);
    sanitize_retry_on_429(root, &mut warnings);
    sanitize_model_costs(root, &mut warnings);
    sanitize_credit_price(root, &mut warnings);
    sanitize_capability_declarations(root, &mut warnings);
    warnings
}

fn sanitize_removed_opencode_free(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let retired_names: Vec<String> = root
        .get("providers")
        .and_then(JsonValue::as_object)
        .map(|providers| {
            providers
                .iter()
                .filter_map(|(name, value)| {
                    let name_str = name.as_str()?;
                    if is_retired_opencode_free(name_str, value) {
                        Some(name_str.to_owned())
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    if retired_names.is_empty() {
        return;
    }

    if let Some(providers) = root.get_mut("providers").and_then(JsonValue::as_object_mut) {
        for name in &retired_names {
            providers.remove(name);
        }
    }
    if let Some(default_provider) = root.get("defaultProvider").and_then(JsonValue::as_str)
        && retired_names.iter().any(|name| name == default_provider)
    {
        root.set("defaultProvider", JsonValue::from("openai"));
    }
    warnings.push(
        "removed retired opencode-free provider entry in memory; disk file left untouched"
            .to_owned(),
    );
}

fn is_retired_opencode_free(name: &str, value: &JsonValue) -> bool {
    if name.trim().eq_ignore_ascii_case("opencode-free") {
        return true;
    }
    let Some(obj) = value.as_object() else {
        return false;
    };
    obj.get("preset")
        .and_then(JsonValue::as_str)
        .is_some_and(|preset| preset.trim().eq_ignore_ascii_case("opencode-free"))
}

fn sanitize_batch_access(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let has_batch = root.contains_key("openaiBatch");
    let has_access = root.contains_key("openaiBatchAccess");

    if has_batch && has_access {
        root.remove("openaiBatch");
        root.remove("openaiBatchAccess");
        warnings.push(
            "openaiBatch and openaiBatchAccess conflict on load — disabling Batch CLI access"
                .to_owned(),
        );
        return;
    }

    if has_access {
        let valid = root
            .get("openaiBatchAccess")
            .and_then(JsonValue::as_str)
            .is_some_and(|v| v == "read-only");
        if !valid {
            root.remove("openaiBatchAccess");
            warnings.push("invalid openaiBatchAccess ignored; expected \"read-only\"".to_owned());
        }
    }

    if has_batch {
        let valid = root
            .get("openaiBatch")
            .and_then(JsonValue::as_object)
            .is_some_and(|obj| {
                obj.iter()
                    .all(|(k, v)| k.as_str() == Some("enabled") && v.as_bool().is_some())
            });
        if !valid {
            root.remove("openaiBatch");
            warnings.push("invalid openaiBatch ignored; Batch CLI remains off".to_owned());
        }
    }
}

fn is_valid_effort(value: &JsonValue) -> bool {
    value
        .as_str()
        .is_some_and(|s| VALID_REASONING_EFFORTS.contains(&s))
}

fn is_canonical_codex_login(name: &str, provider: &JsonObject) -> bool {
    name == "openai"
        && provider.get("adapter").and_then(JsonValue::as_str) == Some("openai-responses")
        && provider.get("authMode").and_then(JsonValue::as_str) == Some("forward")
        && provider
            .get("baseUrl")
            .and_then(JsonValue::as_str)
            .is_some_and(|url| url.trim_end_matches('/') == CODEX_FORWARD_BASE_URL)
}

fn sanitize_effort_map(owner: &mut JsonObject, field: &str) -> bool {
    let Some(raw) = owner.get(field) else {
        return false;
    };
    let Some(map) = raw.as_object() else {
        owner.remove(field);
        return true;
    };

    let mut counts: HashMap<String, usize> = HashMap::new();
    for (k, _) in map.iter() {
        if let Some(key_str) = k.as_str() {
            *counts.entry(key_str.trim().to_owned()).or_insert(0) += 1;
        }
    }

    let mut degraded = false;
    let mut cleaned = JsonObject::new();
    for (k, v) in map.iter() {
        let Some(key_str) = k.as_str() else {
            degraded = true;
            continue;
        };
        let trimmed = key_str.trim();
        if trimmed.is_empty()
            || counts.get(trimmed).copied().unwrap_or(0) != 1
            || !is_valid_effort(v)
        {
            degraded = true;
            continue;
        }
        cleaned.set(trimmed, v.clone());
    }

    if degraded {
        if cleaned.is_empty() {
            owner.remove(field);
        } else {
            owner.set(field, JsonValue::Object(cleaned));
        }
    }
    degraded
}

fn sanitize_model_pins(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let mut degraded = sanitize_effort_map(root, "modelPinnedEfforts");

    if let Some(providers) = root.get_mut("providers").and_then(JsonValue::as_object_mut) {
        let provider_keys: Vec<String> = providers
            .iter()
            .filter_map(|(k, _)| k.as_str().map(ToOwned::to_owned))
            .collect();
        for name in provider_keys {
            let Some(provider) = providers.get_mut(&name).and_then(JsonValue::as_object_mut) else {
                continue;
            };
            if provider.contains_key("codexDaybreakModel") {
                if !is_canonical_codex_login(&name, provider) {
                    provider.remove("codexDaybreakModel");
                    warnings.push(
                        "Ignoring codexDaybreakModel outside the canonical Codex login provider in config.json"
                            .to_owned(),
                    );
                } else {
                    let valid = provider
                        .get("codexDaybreakModel")
                        .and_then(JsonValue::as_str)
                        .is_some_and(|s| !s.trim().is_empty() && s.trim() == s);
                    if !valid {
                        provider.remove("codexDaybreakModel");
                        warnings.push(
                            "Invalid codexDaybreakModel in config.json. Daybreak will use Automatic until a valid model ID is set."
                                .to_owned(),
                        );
                    }
                }
            }
            if let Some(pinned) = provider.get("pinnedReasoningEffort")
                && !is_valid_effort(pinned)
            {
                provider.remove("pinnedReasoningEffort");
                degraded = true;
            }
            if sanitize_effort_map(provider, "modelPinnedReasoningEfforts") {
                degraded = true;
            }
        }
    }

    if degraded {
        warnings.push(
            "config.json contains invalid optional reasoning pins — ignoring invalid fields or entries"
                .to_owned(),
        );
    }
}

fn sanitize_model_display_names(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let mut degraded = false;
    if let Some(providers) = root.get_mut("providers").and_then(JsonValue::as_object_mut) {
        let keys: Vec<String> = providers
            .iter()
            .filter_map(|(k, _)| k.as_str().map(ToOwned::to_owned))
            .collect();
        for name in keys {
            let Some(provider) = providers.get_mut(&name).and_then(JsonValue::as_object_mut) else {
                continue;
            };
            let Some(raw) = provider.get("modelDisplayNames") else {
                continue;
            };
            let Some(map) = raw.as_object() else {
                provider.remove("modelDisplayNames");
                degraded = true;
                continue;
            };
            let mut cleaned = JsonObject::new();
            let mut changed = false;
            for (model, label) in map.iter() {
                let key_ok = model.as_str().is_some_and(|s| !s.trim().is_empty());
                let val_ok = label.as_str().is_some_and(|s| !s.trim().is_empty());
                if key_ok && val_ok {
                    cleaned.set(model.into_owned(), label.clone());
                } else {
                    changed = true;
                }
            }
            if changed {
                degraded = true;
                if cleaned.is_empty() {
                    provider.remove("modelDisplayNames");
                } else {
                    provider.set("modelDisplayNames", JsonValue::Object(cleaned));
                }
            }
        }
    }
    if degraded {
        warnings.push(
            "config.json contains invalid modelDisplayNames entries — ignoring invalid entries"
                .to_owned(),
        );
    }
}

fn sanitize_auto_review(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let mut degraded = false;
    if let Some(override_val) = root.get("autoReviewOverride") {
        let valid = override_val.is_null()
            || override_val.as_object().is_some_and(|obj| {
                let enabled_ok = obj.get("enabled").is_none_or(|v| v.as_bool().is_some());
                let model_ok = obj.get("model").is_none_or(|v| {
                    v.is_null() || v.as_str().is_some_and(|s| !s.trim().is_empty())
                });
                enabled_ok && model_ok
            });
        if !valid {
            root.remove("autoReviewOverride");
            degraded = true;
        }
    }
    if let Some(providers) = root.get_mut("providers").and_then(JsonValue::as_object_mut) {
        let keys: Vec<String> = providers
            .iter()
            .filter_map(|(k, _)| k.as_str().map(ToOwned::to_owned))
            .collect();
        for name in keys {
            let Some(provider) = providers.get_mut(&name).and_then(JsonValue::as_object_mut) else {
                continue;
            };
            if let Some(val) = provider.get("autoReviewModel")
                && val.as_str().is_none_or(|s| s.trim().is_empty())
            {
                provider.remove("autoReviewModel");
                degraded = true;
            }
            if let Some(raw_map) = provider.get("autoReviewModelOverrides") {
                match raw_map.as_object() {
                    None => {
                        provider.remove("autoReviewModelOverrides");
                        degraded = true;
                    }
                    Some(map) => {
                        let mut cleaned = JsonObject::new();
                        let mut changed = false;
                        for (k, v) in map.iter() {
                            if k.as_str().is_some_and(|s| !s.trim().is_empty())
                                && v.as_str().is_some_and(|s| !s.trim().is_empty())
                            {
                                cleaned.set(k.into_owned(), v.clone());
                            } else {
                                changed = true;
                            }
                        }
                        if changed {
                            degraded = true;
                            if cleaned.is_empty() {
                                provider.remove("autoReviewModelOverrides");
                            } else {
                                provider
                                    .set("autoReviewModelOverrides", JsonValue::Object(cleaned));
                            }
                        }
                    }
                }
            }
        }
    }
    if degraded {
        warnings.push("invalid optional autoReview settings ignored on load".to_owned());
    }
}

fn sanitize_retry_on_429(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let mut degraded = false;
    if let Some(providers) = root.get_mut("providers").and_then(JsonValue::as_object_mut) {
        let keys: Vec<String> = providers
            .iter()
            .filter_map(|(k, _)| k.as_str().map(ToOwned::to_owned))
            .collect();
        for name in keys {
            let Some(provider) = providers.get_mut(&name).and_then(JsonValue::as_object_mut) else {
                continue;
            };
            let Some(raw) = provider.get("retryOn429") else {
                continue;
            };
            let Some(policy) = raw.as_object() else {
                provider.remove("retryOn429");
                degraded = true;
                continue;
            };
            if let Some(enabled) = policy.get("enabled")
                && enabled.as_bool().is_none()
            {
                provider.remove("retryOn429");
                degraded = true;
                continue;
            }
            let had_entries = !policy.is_empty();
            let mut cleaned = JsonObject::new();
            let mut changed = false;
            for (k, v) in policy.iter() {
                let Some(key) = k.as_str() else {
                    changed = true;
                    continue;
                };
                if RETRY_ON_429_KEYS.contains(&key) && is_valid_retry_on_429_field(key, v) {
                    cleaned.set(key, v.clone());
                } else {
                    changed = true;
                }
            }
            if changed {
                degraded = true;
                if had_entries && cleaned.is_empty() {
                    provider.remove("retryOn429");
                } else {
                    provider.set("retryOn429", JsonValue::Object(cleaned));
                }
            }
        }
    }
    if degraded {
        warnings.push("invalid provider retryOn429 policy fields ignored on load".to_owned());
    }
}

fn is_valid_retry_on_429_field(key: &str, v: &JsonValue) -> bool {
    match key {
        "enabled" | "respectRetryAfter" => v.as_bool().is_some(),
        "attempts" => v
            .as_f64()
            .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && (1.0..=20.0).contains(&n)),
        "intervalMs" | "maxIntervalMs" => v
            .as_f64()
            .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && (100.0..=600_000.0).contains(&n)),
        _ => false,
    }
}

fn sanitize_model_costs(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let mut degraded = false;
    if let Some(providers) = root.get_mut("providers").and_then(JsonValue::as_object_mut) {
        let keys: Vec<String> = providers
            .iter()
            .filter_map(|(k, _)| k.as_str().map(ToOwned::to_owned))
            .collect();
        for name in keys {
            let Some(provider) = providers.get_mut(&name).and_then(JsonValue::as_object_mut) else {
                continue;
            };
            let Some(raw) = provider.get("modelCosts") else {
                continue;
            };
            let Some(map) = raw.as_object() else {
                provider.remove("modelCosts");
                degraded = true;
                continue;
            };
            let mut cleaned = JsonObject::new();
            let mut changed = false;
            for (model, cost_val) in map.iter() {
                if model.as_str().is_some_and(|s| !s.trim().is_empty())
                    && cost_val.as_object().is_some_and(is_valid_cost_row)
                {
                    cleaned.set(model.into_owned(), cost_val.clone());
                } else {
                    changed = true;
                }
            }
            if changed {
                degraded = true;
                if cleaned.is_empty() {
                    provider.remove("modelCosts");
                } else {
                    provider.set("modelCosts", JsonValue::Object(cleaned));
                }
            }
        }
    }
    if degraded {
        warnings.push("invalid provider modelCosts entries ignored on load".to_owned());
    }
}

fn is_valid_cost4_rate(val: &JsonValue) -> bool {
    val.as_f64()
        .is_some_and(|n| n.is_finite() && (0.0..=MAX_COST4_RATE).contains(&n))
}

fn is_valid_prompt_length_pricing(val: &JsonValue) -> bool {
    let Some(policy) = val.as_object() else {
        return false;
    };
    let Some(mode) = policy.get("mode").and_then(JsonValue::as_str) else {
        return false;
    };
    match mode {
        "automatic" | "flat" => policy.len() == 1,
        "custom" => {
            if policy.len() != 4 {
                return false;
            }
            let threshold_ok = policy
                .get("thresholdTokens")
                .and_then(JsonValue::as_f64)
                .is_some_and(|n| {
                    n.is_finite() && n.fract() == 0.0 && n >= 1.0 && n <= ((1u64 << 53) - 1) as f64
                });
            let comparison_ok = matches!(
                policy.get("comparison").and_then(JsonValue::as_str),
                Some("gt" | "gte")
            );
            let rates_ok = policy
                .get("rates")
                .and_then(JsonValue::as_object)
                .is_some_and(|r| {
                    r.len() == COST4_RATE_KEYS.len()
                        && COST4_RATE_KEYS
                            .iter()
                            .all(|k| r.get(k).is_some_and(is_valid_cost4_rate))
                });
            threshold_ok && comparison_ok && rates_ok
        }
        _ => false,
    }
}

fn is_valid_cost_row(obj: &JsonObject) -> bool {
    let all_rates_ok = COST4_RATE_KEYS
        .iter()
        .all(|k| obj.get(k).is_some_and(is_valid_cost4_rate));
    if !all_rates_ok {
        return false;
    }
    if let Some(plp) = obj.get("promptLengthPricing")
        && !is_valid_prompt_length_pricing(plp)
    {
        return false;
    }
    obj.iter().all(|(k, _)| {
        k.as_str()
            .is_some_and(|s| s == "promptLengthPricing" || COST4_RATE_KEYS.contains(&s))
    })
}

fn sanitize_credit_price(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let mut degraded = false;
    if let Some(providers) = root.get_mut("providers").and_then(JsonValue::as_object_mut) {
        let keys: Vec<String> = providers
            .iter()
            .filter_map(|(k, _)| k.as_str().map(ToOwned::to_owned))
            .collect();
        for name in keys {
            let Some(provider) = providers.get_mut(&name).and_then(JsonValue::as_object_mut) else {
                continue;
            };
            let Some(price) = provider.get("creditPriceUsd") else {
                continue;
            };
            let valid = price
                .as_f64()
                .is_some_and(|n| n.is_finite() && (0.0..=MAX_CREDIT_PRICE_USD).contains(&n));
            if !valid {
                provider.remove("creditPriceUsd");
                degraded = true;
            }
        }
    }
    if degraded {
        warnings.push("invalid provider creditPriceUsd ignored on load".to_owned());
    }
}

fn sanitize_capability_declarations(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let mut degraded = false;
    if let Some(providers) = root.get_mut("providers").and_then(JsonValue::as_object_mut) {
        let keys: Vec<String> = providers
            .iter()
            .filter_map(|(k, _)| k.as_str().map(ToOwned::to_owned))
            .collect();
        for name in keys {
            let Some(provider) = providers.get_mut(&name).and_then(JsonValue::as_object_mut) else {
                continue;
            };
            if let Some(val) = provider.get("cacheAffinity")
                && !val
                    .as_str()
                    .is_some_and(|s| VALID_CACHE_AFFINITIES.contains(&s))
            {
                provider.remove("cacheAffinity");
                degraded = true;
            }
            for &bool_field in &[
                "terminalContinuationGuard",
                "supportsNativeCompactionTrigger",
                "supportsNativeCompactEndpoint",
            ] {
                if let Some(val) = provider.get(bool_field)
                    && val.as_bool().is_none()
                {
                    provider.remove(bool_field);
                    degraded = true;
                }
            }
        }
    }
    if degraded {
        warnings.push("invalid provider capability declarations ignored on load".to_owned());
    }
}
