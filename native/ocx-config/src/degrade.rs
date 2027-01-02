use std::collections::HashSet;

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

use crate::document::{
    DEFAULT_APP_OWNED_MEMORY_BUDGET_MB, DEFAULT_MANAGEMENT_USAGE_MAX_READ_BYTES, DEFAULT_PORT,
    MAX_APP_OWNED_MEMORY_BUDGET_MB, MIN_APP_OWNED_MEMORY_BUDGET_MB,
};
use crate::sanitize::VALID_REASONING_EFFORTS;

const MAX_API_KEY_BUDGETS: usize = 32;
const MAIN_CODEX_ACCOUNT_ID: &str = "__main__";
const RESERVED_ACCOUNT_IDS: &[&str] = &["__proto__", "prototype", "constructor"];

const BOOL_DEGRADE_FALSE: &[&str] = &[
    "codexNativeSteering",
    "codexNativeInjection",
    "preferModelAliasIds",
    "omitDisabledNativeModels",
    "cursorEffortRows",
    "fastRows",
    "ultraFastTier",
    "emptyCompletionRetry",
    "dropCodexSafetyBuffering",
    "completeOnMaxOutputTokens",
    "showCodexCredits",
    "codexAccountPriorityFailback",
    "codexPreserveSignedInAccount",
    "codexWsReuseAcrossTurns",
    "codexWsIncrementalUpload",
    "codexAccountPickerEnabled",
];

const BOOL_DEGRADE_UNSET: &[&str] = &[
    "codexMainAccountHardLock",
    "codexFailureWindow",
    "oauthOpenBrowser",
    "linkRequestCompression",
    "usageLedgerCompression",
    "replayRefusalRetryable",
    "subagentAnyModel",
    "plaintextV2AgentMessages",
    "syncCodexSubagentDefaults",
    "codexClientCompaction",
    "codexDesktopAuthless",
    "codexReserveEnabled",
];

const OBJECT_OPT_INS: &[&str] = &[
    "privacy",
    "metricsExport",
    "serviceHealthRecovery",
    "agyDelegation",
    "desktopCompatibility",
    "nativeReasoningRetention",
    "subscriptionReserve",
    "chatgptDesktop",
    "compactionProtection",
    "compactionRecovery",
    "compactionRouting",
    "reasoningRetention",
    "workflowBudget",
    "routedCatalogDefaults",
    "blockedModelRedirects",
    "fallback",
    "dashboardTrustedProxy",
    "hub",
    "remoteGui",
    "client",
    "skills",
    "telemetry",
    "spend",
    "codexPool",
    "codexQuotaAutoRefresh",
    "quotaResetNotify",
    "catalogAutoRefresh",
    "agentTaskRecovery",
    "autoSpeed",
    "codexModelVisibility",
    "codexRoleTiers",
    "resetCreditAutoRedeem",
    "pool",
    "clientIntegrations",
    "opencodeClientExport",
    "omoClientExport",
];

/// Applies TS-compatible `.catch(...)` load-time degradation to an in-memory working document.
/// Invalid optional fields degrade individually so providers, accounts, and unknown keys survive.
pub fn degrade_for_load(doc: &mut JsonDoc) -> Vec<String> {
    let mut warnings = Vec::new();
    let Some(root) = doc.root_mut().as_object_mut() else {
        return warnings;
    };

    degrade_listener_fields(root, &mut warnings);
    degrade_enum_fields(root, &mut warnings);
    degrade_numeric_fields(root, &mut warnings);
    degrade_boolean_fields(root, &mut warnings);
    degrade_object_opt_ins(root, &mut warnings);
    degrade_aside_profile_sync(root, &mut warnings);
    degrade_protocols(root, &mut warnings);
    degrade_memory_models(root, &mut warnings);
    salvage_api_keys(root, &mut warnings);
    salvage_ultra_fast_account_ids(root, &mut warnings);
    salvage_quota_activation_holds(root);
    salvage_auto_switch_thresholds(root, &mut warnings);
    degrade_denied_models(root, &mut warnings);
    degrade_engine_field(root);
    warnings
}

fn is_safe_int_in(value: &JsonValue, min: u64, max: u64) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n >= min as f64 && n <= max as f64)
}

fn degrade_listener_fields(root: &mut JsonObject, warnings: &mut Vec<String>) {
    if let Some(port) = root.get("port")
        && !is_safe_int_in(port, 0, 65535)
    {
        root.set("port", JsonValue::from(u64::from(DEFAULT_PORT)));
        warnings.push(format!(
            "config.json port is invalid — falling back to {DEFAULT_PORT}"
        ));
    }

    if let Some(hostname) = root.get("hostname") {
        let valid = hostname.as_str().is_some_and(|s| !s.trim().is_empty());
        if !valid {
            root.remove("hostname");
            warnings.push(
                "config.json hostname is blank or invalid — falling back to loopback".to_owned(),
            );
        }
    }

    if let Some(listener) = root.get("unauthenticatedLoopbackListener") {
        let valid = listener.as_object().is_some_and(|obj| {
            match obj.get("enabled").and_then(JsonValue::as_bool) {
                Some(false) => obj.len() == 1,
                Some(true) => obj.get("port").is_none_or(|p| is_safe_int_in(p, 1, 65535)),
                None => false,
            }
        });
        if !valid {
            root.remove("unauthenticatedLoopbackListener");
            warnings.push("invalid unauthenticatedLoopbackListener ignored on load".to_owned());
        }
    }
}

fn degrade_enum(
    root: &mut JsonObject,
    key: &str,
    allowed: &[&str],
    fallback: Option<&str>,
    warnings: &mut Vec<String>,
) {
    let Some(val) = root.get(key) else {
        return;
    };
    let valid = val.as_str().is_some_and(|s| allowed.contains(&s));
    if !valid {
        match fallback {
            Some(fb) => {
                root.set(key, JsonValue::from(fb));
            }
            None => {
                root.remove(key);
            }
        }
        warnings.push(format!("config.json {key} is invalid — degraded on load"));
    }
}

fn degrade_enum_fields(root: &mut JsonObject, warnings: &mut Vec<String>) {
    degrade_enum(
        root,
        "streamMode",
        &["auto", "legacy-tee", "eager-relay"],
        None,
        warnings,
    );
    degrade_enum(
        root,
        "responseStatePersistence",
        &["disk", "memory-only"],
        None,
        warnings,
    );
    degrade_enum(
        root,
        "runtimeRole",
        &["standalone", "hub", "client"],
        None,
        warnings,
    );
    degrade_enum(
        root,
        "upstreamRequestCompression",
        &["off", "gzip", "zstd"],
        None,
        warnings,
    );
    degrade_enum(
        root,
        "upstreamHistorySlim",
        &["off", "codex"],
        None,
        warnings,
    );
    degrade_enum(
        root,
        "nativeMainRefresh",
        &["codex", "opencodex"],
        None,
        warnings,
    );
    degrade_enum(
        root,
        "codexPinnedTransientPolicy",
        &["hold", "detour-new-threads"],
        Some("hold"),
        warnings,
    );
    degrade_enum(
        root,
        "codexAuthMethod",
        &["auto", "device-only"],
        None,
        warnings,
    );
}

fn degrade_numeric_fields(root: &mut JsonObject, warnings: &mut Vec<String>) {
    if let Some(budget) = root.get("appOwnedMemoryBudgetMb")
        && !is_safe_int_in(
            budget,
            MIN_APP_OWNED_MEMORY_BUDGET_MB,
            MAX_APP_OWNED_MEMORY_BUDGET_MB,
        )
    {
        root.set(
            "appOwnedMemoryBudgetMb",
            JsonValue::from(DEFAULT_APP_OWNED_MEMORY_BUDGET_MB),
        );
        warnings.push(format!(
            "config.json appOwnedMemoryBudgetMb is invalid — falling back to {DEFAULT_APP_OWNED_MEMORY_BUDGET_MB}"
        ));
    }

    if let Some(usage_max) = root.get("managementUsageMaxReadBytes")
        && !is_safe_int_in(usage_max, 1, (1u64 << 53) - 1)
    {
        root.set(
            "managementUsageMaxReadBytes",
            JsonValue::from(DEFAULT_MANAGEMENT_USAGE_MAX_READ_BYTES),
        );
        warnings.push("invalid managementUsageMaxReadBytes — restored default".to_owned());
    }

    for &(field, min, max) in &[
        ("usageLedgerMaxBytes", 1_048_576u64, (1u64 << 53) - 1),
        ("maxInboundBodyBytes", 0u64, (1u64 << 53) - 1),
        ("maxConcurrentInboundBodyBytes", 0u64, (1u64 << 53) - 1),
        ("maxUpstreamBodyBytes", 0u64, (1u64 << 53) - 1),
        ("upstreamHostCircuitThreshold", 0u64, 20u64),
    ] {
        if let Some(val) = root.get(field)
            && !is_safe_int_in(val, min, max)
        {
            root.remove(field);
            warnings.push(format!("invalid {field} ignored on load"));
        }
    }
}

fn degrade_boolean_fields(root: &mut JsonObject, warnings: &mut Vec<String>) {
    for &field in BOOL_DEGRADE_FALSE {
        if let Some(val) = root.get(field)
            && val.as_bool().is_none()
        {
            root.set(field, JsonValue::from(false));
            warnings.push(format!("invalid {field} degraded to false on load"));
        }
    }
    for &field in BOOL_DEGRADE_UNSET {
        if let Some(val) = root.get(field)
            && val.as_bool().is_none()
        {
            root.remove(field);
            warnings.push(format!("invalid {field} ignored on load"));
        }
    }
}

fn degrade_object_opt_ins(root: &mut JsonObject, warnings: &mut Vec<String>) {
    for &field in OBJECT_OPT_INS {
        if let Some(val) = root.get(field)
            && !val.is_object()
        {
            root.remove(field);
            warnings.push(format!("invalid {field} ignored on load"));
        }
    }
}

fn degrade_aside_profile_sync(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let Some(val) = root.get("asideProfileSync") else {
        return;
    };
    let valid = val.as_object().is_some_and(|obj| {
        let all_ok = obj.get("allProfiles").is_none_or(|v| v.as_bool().is_some());
        let profiles_ok = obj.get("profiles").is_none_or(|v| {
            v.as_object().is_some_and(|map| {
                map.iter().all(|(k, b)| {
                    k.as_str().is_some_and(is_canonical_safe_uint_key) && b.as_bool().is_some()
                })
            })
        });
        let legacy_ok = obj
            .get("legacyProfileId")
            .is_none_or(|v| v.is_null() || is_safe_int_in(v, 0, (1u64 << 53) - 1));
        all_ok && profiles_ok && legacy_ok
    });
    if !valid {
        let mut fallback = JsonObject::new();
        fallback.set("allProfiles", JsonValue::from(false));
        root.set("asideProfileSync", JsonValue::Object(fallback));
        warnings.push(
            "config.json asideProfileSync is invalid — Aside profile sync falls back to all profiles off"
                .to_owned(),
        );
    }
}

fn is_canonical_safe_uint_key(s: &str) -> bool {
    if s == "0" {
        return true;
    }
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes[0] == b'0' || !bytes.iter().all(u8::is_ascii_digit) {
        return false;
    }
    s.parse::<u64>().is_ok_and(|n| n < (1u64 << 53))
}

fn degrade_protocols(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let Some(raw) = root.get("protocols") else {
        return;
    };
    if is_valid_protocols(raw) {
        return;
    }
    let raw_obj = raw.as_object();
    let unrepresentable = raw_obj
        .and_then(|o| o.get("unrepresentable"))
        .and_then(JsonValue::as_str)
        .filter(|&s| s == "reject")
        .unwrap_or("legacy");
    let forced_tool_choice = raw_obj
        .and_then(|o| o.get("forcedToolChoice"))
        .and_then(JsonValue::as_str)
        .filter(|&s| s == "refuse" || s == "auto")
        .map(ToOwned::to_owned);
    let rollout_obj = raw_obj
        .and_then(|o| o.get("rollout"))
        .and_then(JsonValue::as_object);

    let bool_true = |key: &str| -> bool {
        rollout_obj
            .and_then(|r| r.get(key))
            .and_then(JsonValue::as_bool)
            == Some(true)
    };

    let mut rollout = JsonObject::new();
    rollout.set(
        "nativeChatCombos",
        JsonValue::from(bool_true("nativeChatCombos")),
    );
    rollout.set("managedMessagesNative", JsonValue::from(false));
    rollout.set("managedMessagesNativeOAuth", JsonValue::from(false));
    rollout.set(
        "directEncoders",
        JsonValue::from(bool_true("directEncoders")),
    );
    rollout.set(
        "antigravityDirect",
        JsonValue::from(bool_true("antigravityDirect")),
    );
    rollout.set("geminiNativeAntigravity", JsonValue::from(false));
    rollout.set("shadowPlan", JsonValue::from(bool_true("shadowPlan")));

    let mut recovered = JsonObject::new();
    recovered.set("unrepresentable", JsonValue::from(unrepresentable));
    if let Some(choice) = forced_tool_choice {
        recovered.set("forcedToolChoice", JsonValue::from(choice));
    }
    recovered.set("rollout", JsonValue::Object(rollout));
    root.set("protocols", JsonValue::Object(recovered));
    warnings.push("invalid protocols block degraded to safe defaults on load".to_owned());
}

fn is_valid_protocols(raw: &JsonValue) -> bool {
    let Some(obj) = raw.as_object() else {
        return false;
    };
    for (k, v) in obj.iter() {
        match k.as_str() {
            Some("unrepresentable") => {
                if !matches!(v.as_str(), Some("legacy" | "reject")) {
                    return false;
                }
            }
            Some("forcedToolChoice") => {
                if !matches!(v.as_str(), Some("refuse" | "auto")) {
                    return false;
                }
            }
            Some("rollout") => {
                let Some(rollout) = v.as_object() else {
                    return false;
                };
                for (rk, rv) in rollout.iter() {
                    let known = matches!(
                        rk.as_str(),
                        Some(
                            "nativeChatCombos"
                                | "managedMessagesNative"
                                | "managedMessagesNativeOAuth"
                                | "directEncoders"
                                | "antigravityDirect"
                                | "geminiNativeAntigravity"
                                | "shadowPlan"
                        )
                    );
                    if !known || rv.as_bool().is_none() {
                        return false;
                    }
                }
            }
            _ => return false,
        }
    }
    true
}

fn degrade_memory_models(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let Some(raw) = root.get("memoryModels") else {
        return;
    };
    let Some(obj) = raw.as_object() else {
        root.remove("memoryModels");
        warnings.push("config.json memoryModels is invalid — ignored on load".to_owned());
        return;
    };

    let mut cleaned = JsonObject::new();
    let mut changed = false;
    for (k, v) in obj.iter() {
        match k.as_str() {
            Some(phase @ ("extract" | "consolidation")) => {
                let valid = v.as_object().is_some_and(is_valid_memory_model_phase);
                if valid {
                    cleaned.set(phase, v.clone());
                } else {
                    changed = true;
                    warnings.push(format!(
                        "config.json memoryModels.{phase} is invalid — ignored"
                    ));
                }
            }
            _ => {
                changed = true;
                warnings.push(
                    "config.json memoryModels contains unrecognized phase — ignored".to_owned(),
                );
            }
        }
    }
    if changed {
        if cleaned.is_empty() {
            root.remove("memoryModels");
        } else {
            root.set("memoryModels", JsonValue::Object(cleaned));
        }
    }
}

fn is_valid_memory_model_phase(phase: &JsonObject) -> bool {
    let model_ok = phase
        .get("model")
        .and_then(JsonValue::as_str)
        .is_some_and(|m| !m.trim().is_empty());
    let effort_ok = phase.get("reasoningEffort").is_none_or(|v| {
        v.as_str()
            .is_some_and(|s| VALID_REASONING_EFFORTS.contains(&s))
    });
    let keys_ok = phase
        .iter()
        .all(|(k, _)| matches!(k.as_str(), Some("model" | "reasoningEffort")));
    model_ok && effort_ok && keys_ok
}

fn is_valid_iso_datetime_with_offset(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() < 20 {
        return false;
    }
    let digits = |range: std::ops::Range<usize>| bytes[range].iter().all(u8::is_ascii_digit);
    if !digits(0..4)
        || bytes[4] != b'-'
        || !digits(5..7)
        || bytes[7] != b'-'
        || !digits(8..10)
        || !matches!(bytes[10], b'T' | b't')
        || !digits(11..13)
        || bytes[13] != b':'
        || !digits(14..16)
        || bytes[16] != b':'
        || !digits(17..19)
    {
        return false;
    }
    let mut rest = &bytes[19..];
    if rest.first() == Some(&b'.') {
        rest = &rest[1..];
        let frac_len = rest.iter().take_while(|b| b.is_ascii_digit()).count();
        if frac_len == 0 {
            return false;
        }
        rest = &rest[frac_len..];
    }
    match rest {
        [b'Z' | b'z'] => true,
        [b'+' | b'-', h1, h2, b':', m1, m2] => [h1, h2, m1, m2].iter().all(|b| b.is_ascii_digit()),
        _ => false,
    }
}

fn is_valid_api_key_budgets(raw: &JsonValue) -> bool {
    let Some(items) = raw.as_array() else {
        return false;
    };
    if items.len() > MAX_API_KEY_BUDGETS {
        return false;
    }
    let mut ids = HashSet::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            return false;
        };
        let keys_ok = obj.iter().all(|(k, _)| {
            matches!(
                k.as_str(),
                Some("id" | "metric" | "limit" | "period" | "provider" | "model")
            )
        });
        if !keys_ok {
            return false;
        }
        let Some(id) = obj.get("id").and_then(JsonValue::as_str) else {
            return false;
        };
        let trimmed_id = id.trim();
        if trimmed_id.is_empty() || trimmed_id.len() > 64 || !ids.insert(trimmed_id.to_owned()) {
            return false;
        }
        let Some(metric) = obj.get("metric").and_then(JsonValue::as_str) else {
            return false;
        };
        if !matches!(metric, "usd" | "tokens" | "requests") {
            return false;
        }
        let Some(limit) = obj.get("limit").and_then(JsonValue::as_f64) else {
            return false;
        };
        if !limit.is_finite() || limit <= 0.0 || limit > 1e12 {
            return false;
        }
        if metric != "usd" && limit.fract() != 0.0 {
            return false;
        }
        if !matches!(
            obj.get("period").and_then(JsonValue::as_str),
            Some("day" | "week" | "month" | "total")
        ) {
            return false;
        }
        for &opt_field in &["provider", "model"] {
            if let Some(val) = obj.get(opt_field) {
                let ok = val
                    .as_str()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty() && s.len() <= 256);
                if !ok {
                    return false;
                }
            }
        }
    }
    true
}

fn is_valid_scope_string_array(raw: &JsonValue) -> bool {
    raw.as_array().is_some_and(|items| {
        items.iter().all(|item| {
            item.as_str()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty() && s.len() <= 256)
        })
    })
}

fn is_valid_api_key_entry(obj: &JsonObject) -> bool {
    let key_ok = obj
        .get("key")
        .and_then(JsonValue::as_str)
        .is_some_and(|s| !s.is_empty() && s == s.trim());
    let providers_ok = obj
        .get("allowedProviders")
        .is_none_or(is_valid_scope_string_array);
    let models_ok = obj
        .get("allowedModels")
        .is_none_or(is_valid_scope_string_array);
    let metered_ok = obj
        .get("allowMeteredComboTargets")
        .is_none_or(|v| v.as_bool().is_some());
    let disabled_ok = obj.get("disabled").is_none_or(|v| v.as_bool().is_some());
    let expires_ok = obj
        .get("expiresAt")
        .is_none_or(|v| v.as_str().is_some_and(is_valid_iso_datetime_with_offset));
    let budgets_ok = obj.get("budgets").is_none_or(is_valid_api_key_budgets);
    key_ok && providers_ok && models_ok && metered_ok && disabled_ok && expires_ok && budgets_ok
}

fn salvage_api_keys(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let Some(raw) = root.get("apiKeys") else {
        return;
    };
    let Some(items) = raw.as_array() else {
        root.remove("apiKeys");
        warnings.push("invalid apiKeys ignored on load".to_owned());
        return;
    };
    let mut kept = Vec::with_capacity(items.len());
    let mut dropped = 0usize;
    for item in items {
        let valid = item.as_object().is_some_and(is_valid_api_key_entry);
        if valid {
            kept.push(item.clone());
        } else {
            dropped += 1;
        }
    }
    if dropped > 0 {
        root.set("apiKeys", JsonValue::Array(kept));
        warnings.push(format!(
            "dropped {dropped} malformed apiKeys entry(ies) on load"
        ));
    }
}

fn salvage_ultra_fast_account_ids(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let Some(raw) = root.get("ultraFastAccountIds") else {
        return;
    };
    let mut seen = HashSet::new();
    let mut cleaned = Vec::new();
    let mut changed = false;

    match raw {
        JsonValue::Array(items) => {
            for item in items {
                match item.as_str() {
                    Some(s) => {
                        let trimmed = s.trim();
                        if trimmed.is_empty() || trimmed != s || !seen.insert(trimmed.to_owned()) {
                            changed = true;
                        }
                        if !trimmed.is_empty()
                            && !cleaned
                                .iter()
                                .any(|v: &JsonValue| v.as_str() == Some(trimmed))
                        {
                            cleaned.push(JsonValue::from(trimmed));
                        }
                    }
                    None => changed = true,
                }
            }
        }
        JsonValue::String(s) => {
            changed = true;
            if let Some(trimmed) = s.as_str().map(str::trim).filter(|v| !v.is_empty()) {
                cleaned.push(JsonValue::from(trimmed));
            }
        }
        _ => {
            changed = true;
        }
    }

    if changed {
        root.set("ultraFastAccountIds", JsonValue::Array(cleaned));
        warnings.push("ultraFastAccountIds contained invalid or recoverable entries".to_owned());
    }
}

fn salvage_quota_activation_holds(root: &mut JsonObject) {
    let Some(raw) = root.get("codexQuotaActivationHolds") else {
        return;
    };
    let Some(map) = raw.as_object() else {
        root.remove("codexQuotaActivationHolds");
        return;
    };
    let mut cleaned = JsonObject::new();
    for (id, entry) in map.iter() {
        let Some(id_str) = id.as_str() else {
            continue;
        };
        if id_str.trim().is_empty() {
            continue;
        }
        let Some(entry_obj) = entry.as_object() else {
            continue;
        };
        let mut row = JsonObject::new();
        for &window in &["fiveHour", "weekly"] {
            if let Some(until) = entry_obj.get(window)
                && is_safe_int_in(until, 1, (1u64 << 53) - 1)
            {
                row.set(window, until.clone());
            }
        }
        if !row.is_empty() {
            cleaned.set(id_str, JsonValue::Object(row));
        }
    }
    if cleaned.is_empty() {
        root.remove("codexQuotaActivationHolds");
    } else {
        root.set("codexQuotaActivationHolds", JsonValue::Object(cleaned));
    }
}

fn is_valid_codex_threshold_key(key: &str) -> bool {
    if key == MAIN_CODEX_ACCOUNT_ID {
        return true;
    }
    if key.is_empty() || key.len() > 64 {
        return false;
    }
    let lower = key.to_ascii_lowercase();
    if RESERVED_ACCOUNT_IDS.contains(&lower.as_str()) {
        return false;
    }
    key.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn salvage_auto_switch_thresholds(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let Some(raw) = root.get("codexAccountAutoSwitchThresholds") else {
        return;
    };
    let Some(map) = raw.as_object() else {
        root.remove("codexAccountAutoSwitchThresholds");
        warnings.push("invalid codexAccountAutoSwitchThresholds ignored on load".to_owned());
        return;
    };
    let mut cleaned = JsonObject::new();
    let mut dropped = 0usize;
    for (id, val) in map.iter() {
        let id_ok = id.as_str().is_some_and(is_valid_codex_threshold_key);
        let val_ok = is_safe_int_in(val, 0, 100);
        if id_ok && val_ok {
            cleaned.set(id.into_owned(), val.clone());
        } else {
            dropped += 1;
        }
    }
    if dropped > 0 {
        if cleaned.is_empty() {
            root.remove("codexAccountAutoSwitchThresholds");
        } else {
            root.set(
                "codexAccountAutoSwitchThresholds",
                JsonValue::Object(cleaned),
            );
        }
        warnings
            .push("dropped malformed codexAccountAutoSwitchThresholds entries on load".to_owned());
    }
}

fn degrade_denied_models(root: &mut JsonObject, warnings: &mut Vec<String>) {
    let Some(raw) = root.get("deniedModels") else {
        return;
    };
    let valid = raw.as_array().is_some_and(|items| {
        items
            .iter()
            .all(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
    });
    if !valid {
        root.remove("deniedModels");
        warnings
            .push("deniedModels ignored: expected an array of nonempty model selectors".to_owned());
    }
}

fn degrade_engine_field(root: &mut JsonObject) {
    if let Some(engine) = root.get("engine")
        && engine.as_str().is_none()
    {
        root.remove("engine");
    }
}
