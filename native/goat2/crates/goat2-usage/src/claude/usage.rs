//! Context usage for the live meter (v1 `ClaudeContextUsage.ts`, `ClaudeCompactSettings.ts`,
//! `ClaudeReportedContext.ts` and `emitContextUsage` in `ClaudeAdapterV2.ts:2779-2830` at
//! `916b5ccc1b2`).
//!
//! `usedTokens` is the size of the current request's context (input + cache + output of the
//! latest root message), not a session total; `maxTokens` is the model's context window and
//! `autoCompactThreshold` the point Claude compacts at. An update without input is a placeholder
//! and is skipped. Cost is Claude's `total_cost_usd`, only when a result reports it.

use std::path::{Path, PathBuf};

use crate::usage::{
    ProviderUsageSnapshot, ProviderUsageStatus, ProviderUsageWindow, ThreadTokenUsageSnapshot,
    TokenUsageCost, UsageWindowKind,
};
use serde_json::{Map, Value};

/// v1 `claudeUsageLimits.ts:19-20`: five-hour session and seven-day weekly window lengths.
pub const SESSION_WINDOW_MINS: u64 = 5 * 60;
pub const WEEKLY_WINDOW_MINS: u64 = 7 * 24 * 60;

/// v1 `claudeUsageLimits.ts:30`: streamed bucket type for model-scoped overage allowances.
const OVERAGE_INCLUDED_EVENT_TYPE: &str = "seven_day_overage_included";
const SCOPED_WINDOW_PREFIX: &str = "seven_day_";

/// Probed display names reused when live `rate_limit_event` frames arrive for model-scoped buckets
/// (v1 `ClaudeScopedLimitNames`, `claudeUsageLimits.ts:41-43`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClaudeScopedLimitNames {
    pub overage_included: Option<String>,
}

/// Result of parsing Claude's `get_usage` control response (v1 `claudeUsageResponseToLimits`,
/// `claudeUsageLimits.ts:169-215`).
#[derive(Debug, Clone, PartialEq)]
pub enum ClaudeUsageProbeOutcome<I = String> {
    /// Rate limits are supported for this account (snapshot may have `status: Unavailable` if
    /// `rate_limits_available` was true without a `rate_limits` payload).
    Snapshot {
        snapshot: ProviderUsageSnapshot<I>,
        names: ClaudeScopedLimitNames,
    },
    /// Account does not expose subscription rate limits (`rate_limits_available: false`).
    Unsupported,
}

/// Clamp a percentage to `[0.0, 100.0]` (v1 `clampPercent`).
pub fn clamp_percent(value: f64) -> f64 {
    value.clamp(0.0, 100.0)
}

/// v1 `scopeToken` (`claudeUsageLimits.ts:50`): lowercase, non-alphanumeric runs -> `_`.
pub fn scope_token(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut in_sep = false;
    for ch in name.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            in_sep = false;
        } else if !in_sep {
            out.push('_');
            in_sep = true;
        }
    }
    out
}

/// v1 `scopedWindowId` (`claudeUsageLimits.ts:52-54`).
pub fn scoped_window_id(display_name: &str) -> String {
    format!("{SCOPED_WINDOW_PREFIX}{}", scope_token(display_name))
}

fn make_standard_window(
    id: &str,
    used_percent: f64,
    resets_at: Option<String>,
) -> Option<ProviderUsageWindow> {
    let (kind, label, window_duration_mins) = match id {
        "five_hour" => (UsageWindowKind::Session, "Session", SESSION_WINDOW_MINS),
        "seven_day" => (UsageWindowKind::Weekly, "Weekly", WEEKLY_WINDOW_MINS),
        _ => return None,
    };
    Some(ProviderUsageWindow {
        id: id.to_owned(),
        kind,
        label: label.to_owned(),
        model_ids: None,
        used_percent: clamp_percent(used_percent),
        resets_at,
        window_duration_mins: Some(window_duration_mins),
        exhausted: None,
        observed_at: None,
    })
}

fn scoped_window(
    display_name: &str,
    used_percent: f64,
    resets_at: Option<String>,
) -> ProviderUsageWindow {
    ProviderUsageWindow {
        id: scoped_window_id(display_name),
        kind: UsageWindowKind::Weekly,
        label: format!("Weekly · {display_name}"),
        model_ids: None,
        used_percent: clamp_percent(used_percent),
        resets_at,
        window_duration_mins: Some(WEEKLY_WINDOW_MINS),
        exhausted: None,
        observed_at: None,
    }
}

fn percent_from_amounts(used: Option<f64>, limit: Option<f64>) -> Option<f64> {
    let (used, limit) = (used?, limit?);
    if !used.is_finite() || !limit.is_finite() || used < 0.0 || limit <= 0.0 {
        return None;
    }
    let percent = (used / limit) * 100.0;
    percent.is_finite().then(|| clamp_percent(percent))
}

fn read_spend_money(value: Option<&Value>) -> Option<(u64, &str, u64)> {
    let obj = value?.as_object()?;
    let amount_minor = obj.get("amount_minor")?.as_u64()?;
    let currency = obj
        .get("currency")?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let exponent = obj.get("exponent")?.as_u64()?;
    Some((amount_minor, currency, exponent))
}

/// v1 `readSpendPercent` (`claudeUsageLimits.ts:90-111`).
fn read_spend_percent(rate_limits: &Map<String, Value>) -> Option<f64> {
    if let Some(spend) = rate_limits.get("spend").and_then(Value::as_object)
        && spend.get("enabled").and_then(Value::as_bool) == Some(true)
        && let (Some((used_minor, used_cur, used_exp)), Some((limit_minor, limit_cur, limit_exp))) = (
            read_spend_money(spend.get("used")),
            read_spend_money(spend.get("limit")),
        )
        && used_cur == limit_cur
        && used_exp == limit_exp
        && let Some(percent) =
            percent_from_amounts(Some(used_minor as f64), Some(limit_minor as f64))
    {
        return Some(percent);
    }

    let extra = rate_limits.get("extra_usage")?.as_object()?;
    if extra.get("is_enabled").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let percent = percent_from_amounts(
        extra.get("used_credits").and_then(Value::as_f64),
        extra.get("monthly_limit").and_then(Value::as_f64),
    )
    .or_else(|| extra.get("utilization").and_then(Value::as_f64))?;
    (percent.is_finite() && percent >= 0.0).then(|| clamp_percent(percent))
}

/// Unavailable usage snapshot when a probe fails transiently on an authenticated account.
pub fn unavailable_usage_snapshot<I>(
    provider_instance_id: I,
    checked_at: String,
    status_detail: Option<String>,
) -> ProviderUsageSnapshot<I> {
    ProviderUsageSnapshot {
        provider_instance_id,
        account_id: None,
        checked_at,
        windows: Vec::new(),
        status: Some(ProviderUsageStatus::Unavailable),
        status_detail,
        credits: None,
        reset_credits: None,
    }
}

/// Parse `get_usage` control response (percentages are already `0..=100`;
/// v1 `claudeUsageResponseToLimits`, `claudeUsageLimits.ts:169-215`).
pub fn claude_usage_response_to_outcome<I>(
    provider_instance_id: I,
    response: &Value,
    checked_at: String,
) -> ClaudeUsageProbeOutcome<I> {
    let available = response
        .get("rate_limits_available")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !available {
        return ClaudeUsageProbeOutcome::Unsupported;
    }
    let Some(rate_limits) = response.get("rate_limits").and_then(Value::as_object) else {
        return ClaudeUsageProbeOutcome::Snapshot {
            snapshot: unavailable_usage_snapshot(
                provider_instance_id,
                checked_at,
                Some("Claude usage response omitted rate limits".to_owned()),
            ),
            names: ClaudeScopedLimitNames::default(),
        };
    };

    let mut windows = Vec::new();
    for id in ["five_hour", "seven_day"] {
        let Some(entry) = rate_limits.get(id).and_then(Value::as_object) else {
            continue;
        };
        let Some(utilization) = entry
            .get("utilization")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
        else {
            continue;
        };
        let resets_at = entry
            .get("resets_at")
            .and_then(Value::as_str)
            .and_then(crate::time::normalize_rfc3339);
        if let Some(window) = make_standard_window(id, utilization, resets_at) {
            windows.push(window);
        }
    }

    let mut overage_included: Option<String> = None;
    if let Some(model_scoped) = rate_limits.get("model_scoped").and_then(Value::as_array) {
        for entry in model_scoped {
            let Some(obj) = entry.as_object() else {
                continue;
            };
            let Some(display_name) = obj.get("display_name").and_then(Value::as_str) else {
                continue;
            };
            let Some(utilization) = obj
                .get("utilization")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
            else {
                continue;
            };
            let resets_at = obj
                .get("resets_at")
                .and_then(Value::as_str)
                .and_then(crate::time::normalize_rfc3339);
            windows.push(scoped_window(display_name, utilization, resets_at));
            if overage_included.is_none() {
                overage_included = Some(display_name.to_owned());
            }
        }
    }

    if let Some(spend_percent) = read_spend_percent(rate_limits) {
        windows.push(ProviderUsageWindow {
            id: "monthly_spend".to_owned(),
            kind: UsageWindowKind::Monthly,
            label: "Monthly spend".to_owned(),
            model_ids: None,
            used_percent: spend_percent,
            resets_at: None,
            window_duration_mins: None,
            exhausted: None,
            observed_at: None,
        });
    }

    sort_usage_windows(&mut windows);

    ClaudeUsageProbeOutcome::Snapshot {
        snapshot: ProviderUsageSnapshot {
            provider_instance_id,
            account_id: None,
            checked_at,
            windows,
            status: None,
            status_detail: None,
            credits: None,
            reset_credits: None,
        },
        names: ClaudeScopedLimitNames { overage_included },
    }
}

fn usage_window_kind_order(kind: &UsageWindowKind) -> u8 {
    match kind {
        UsageWindowKind::Session => 0,
        UsageWindowKind::Weekly => 1,
        UsageWindowKind::Monthly => 2,
        _ => 3,
    }
}

/// Sort windows canonically (`Session < Weekly < Monthly < Other`, then `id`), matching GOAT v1
/// `sortWindows` (`packages/provider-core/src/server/usageLimits.ts:17-23`).
pub fn sort_usage_windows(windows: &mut [ProviderUsageWindow]) {
    windows.sort_by(|left, right| {
        usage_window_kind_order(&left.kind)
            .cmp(&usage_window_kind_order(&right.kind))
            .then_with(|| left.id.cmp(&right.id))
    });
}

/// Parse a streamed `rate_limit_event.rate_limit_info` object (`utilization` is `0.0..=1.0`,
/// multiplied by `100.0`; `resetsAt`/`resets_at` is epoch seconds or RFC 3339).
/// v1 `claudeRateLimitEventToUpdate` (`claudeUsageLimits.ts:154-166`).
pub fn claude_rate_limit_event_to_window(
    info: &Value,
    names: &ClaudeScopedLimitNames,
) -> Option<ProviderUsageWindow> {
    let rate_limit_type = info
        .get("rateLimitType")
        .or_else(|| info.get("rate_limit_type"))
        .and_then(Value::as_str)?;
    let utilization = info
        .get("utilization")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())?;
    let used_percent = utilization * 100.0;
    let resets_at = stated_reset(info);
    if let Some(window) = make_standard_window(rate_limit_type, used_percent, resets_at.clone()) {
        return Some(window);
    }
    if rate_limit_type == OVERAGE_INCLUDED_EVENT_TYPE
        && let Some(display_name) = names.overage_included.as_deref()
    {
        return Some(scoped_window(display_name, used_percent, resets_at));
    }
    None
}

/// The reset time a limit object states, as epoch seconds or RFC 3339.
pub fn stated_reset(limit: &Value) -> Option<String> {
    let value = limit.get("resetsAt").or_else(|| limit.get("resets_at"))?;
    match value {
        Value::Number(num) => {
            let secs = num.as_f64()?;
            (secs.is_finite() && secs > 0.0)
                .then(|| crate::time::rfc3339_ms((secs * 1000.0).round() as i64))
        }
        Value::String(text) => crate::time::normalize_rfc3339(text),
        _ => None,
    }
}

/// Merge an updated window into a retained window list by `id`, preserving `resets_at` and
/// `window_duration_mins` when absent on the sparse update and maintaining canonical sort order
/// (v1 `applyUsageLimitsUpdate`, `packages/provider-core/src/server/usageLimits.ts:55-70`).
pub fn merge_usage_window(
    windows: &mut Vec<ProviderUsageWindow>,
    mut updated: ProviderUsageWindow,
) {
    updated.used_percent = clamp_percent(updated.used_percent);
    if let Some(existing) = windows.iter_mut().find(|w| w.id == updated.id) {
        if updated.resets_at.is_none() {
            updated.resets_at = existing.resets_at.clone();
        }
        if updated.window_duration_mins.is_none() {
            updated.window_duration_mins = existing.window_duration_mins;
        }
        *existing = updated;
    } else {
        windows.push(updated);
    }
    sort_usage_windows(windows);
}

/// v1 CLAUDE_AUTO_COMPACT_RESERVE_TOKENS: Claude compacts 33,000 tokens short of the window.
const AUTO_COMPACT_RESERVE_TOKENS: u64 = 33_000;
/// v1 MAX_REPORTED_MODELS.
const MAX_REPORTED_MODELS: usize = 128;

/// The last measurement of a turn: a message's usage or a bare token count (after compaction).
#[derive(Debug, Clone, PartialEq)]
pub enum UsageSample {
    Message(Value),
    Count(u64),
}

/// v1 optionalClaudeUsageTokenCount: a finite, non-negative number, rounded.
pub fn token_count(value: Option<&Value>) -> Option<u64> {
    let number = value?.as_f64()?;
    (number.is_finite() && number >= 0.0).then(|| number.round() as u64)
}

/// v1 claudeMessageInputTokens.
pub fn message_input_tokens(usage: &Value) -> u64 {
    [
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ]
    .iter()
    .map(|key| token_count(usage.get(*key)).unwrap_or(0))
    .sum()
}

/// Prompt-cache miss telemetry reported by Claude `2.1.346+` in `message.diagnostics`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheMissTelemetry {
    pub message_id: Option<String>,
    pub reason_type: String,
    pub cache_missed_input_tokens: Option<u64>,
    pub cache_creation_input_tokens: Option<u64>,
    pub cache_read_input_tokens: Option<u64>,
    pub ephemeral_5m_input_tokens: Option<u64>,
    pub ephemeral_1h_input_tokens: Option<u64>,
}

/// Parse `message.diagnostics.cache_miss_reason` (nested object shape emitted by Claude `2.1.346+`,
/// e.g. `{"type": "messages_changed", "cache_missed_input_tokens": 12220}`, plus camelCase and
/// flat string variants) together with prompt-cache usage counters. Skips `<synthetic>` frames.
pub fn parse_cache_miss_telemetry(body: &Value) -> Option<CacheMissTelemetry> {
    if body.get("model").and_then(Value::as_str) == Some("<synthetic>") {
        return None;
    }
    let diagnostics = body.get("diagnostics")?.as_object()?;
    let raw_reason = diagnostics
        .get("cache_miss_cause")
        .or_else(|| diagnostics.get("cacheMissCause"))
        .or_else(|| diagnostics.get("cache_miss_reason"))
        .or_else(|| diagnostics.get("cacheMissReason"))
        .filter(|v| !v.is_null())?;

    let (reason_type, cache_missed_input_tokens) = match raw_reason {
        Value::Object(obj) => {
            let reason = obj
                .get("type")
                .or_else(|| obj.get("reason"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?
                .chars()
                .take(128)
                .collect::<String>();
            let missed = token_count(
                obj.get("cache_missed_input_tokens")
                    .or_else(|| obj.get("cacheMissedInputTokens")),
            )
            .or_else(|| {
                token_count(
                    diagnostics
                        .get("cache_missed_input_tokens")
                        .or_else(|| diagnostics.get("cacheMissedInputTokens")),
                )
            });
            (reason, missed)
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            let missed = token_count(
                diagnostics
                    .get("cache_missed_input_tokens")
                    .or_else(|| diagnostics.get("cacheMissedInputTokens")),
            );
            (trimmed.chars().take(128).collect::<String>(), missed)
        }
        _ => return None,
    };

    let usage = body.get("usage");
    let cache_creation = usage.and_then(|u| u.get("cache_creation"));
    let message_id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    // The provider owns this string. Never relay arbitrary diagnostic text to logs or cards.
    let reason_type = match reason_type.as_str() {
        "messages_changed"
        | "tools_changed"
        | "system_prompt_changed"
        | "model_changed"
        | "cache_expired"
        | "cold_start"
        | "prompt_changed"
        | "cache_evicted" => reason_type,
        _ => "unknown".to_owned(),
    };
    Some(CacheMissTelemetry {
        message_id,
        reason_type,
        cache_missed_input_tokens,
        cache_creation_input_tokens: token_count(
            usage.and_then(|u| u.get("cache_creation_input_tokens")),
        ),
        cache_read_input_tokens: token_count(usage.and_then(|u| u.get("cache_read_input_tokens"))),
        ephemeral_5m_input_tokens: token_count(
            cache_creation.and_then(|c| c.get("ephemeral_5m_input_tokens")),
        ),
        ephemeral_1h_input_tokens: token_count(
            cache_creation.and_then(|c| c.get("ephemeral_1h_input_tokens")),
        ),
    })
}

/// v1 mergeClaudeStreamUsage: `message_delta` usage is per-message cumulative; absent or null
/// fields keep the `message_start` values.
pub fn merge_stream_usage(current: &Value, delta: &Value) -> Value {
    let mut merged = current.as_object().cloned().unwrap_or_default();
    if let Some(iterations) = delta.get("iterations").filter(|v| !v.is_null()) {
        merged.insert("iterations".into(), iterations.clone());
    }
    if let Some(cache_creation) = delta
        .get("cache_creation")
        .filter(|v| v.is_object())
        .or_else(|| current.get("cache_creation").filter(|v| v.is_object()))
    {
        merged.insert("cache_creation".into(), cache_creation.clone());
    }
    for (key, fallback) in [
        ("input_tokens", Value::from(0)),
        ("cache_creation_input_tokens", Value::Null),
        ("cache_read_input_tokens", Value::Null),
        ("output_tokens", Value::from(0)),
    ] {
        let value = token_count(delta.get(key))
            .or_else(|| token_count(current.get(key)))
            .map(Value::from)
            .unwrap_or(fallback);
        merged.insert(key.into(), value);
    }
    Value::Object(merged)
}

/// v1 claudeAutoCompactThreshold: a window at or above the model's context never applies.
pub fn auto_compact_threshold(window: Option<u64>, max_tokens: Option<u64>) -> Option<u64> {
    let window = window.filter(|w| *w > 0)?;
    if max_tokens.is_some_and(|max| window >= max) {
        return None;
    }
    window
        .checked_sub(AUTO_COMPACT_RESERVE_TOKENS)
        .filter(|threshold| *threshold > 0)
}

fn empty_snapshot(used_tokens: u64) -> ThreadTokenUsageSnapshot {
    ThreadTokenUsageSnapshot {
        used_tokens,
        total_processed_tokens: None,
        max_tokens: None,
        input_tokens: None,
        cached_input_tokens: None,
        output_tokens: None,
        reasoning_output_tokens: None,
        last_used_tokens: None,
        last_input_tokens: None,
        last_cached_input_tokens: None,
        last_output_tokens: None,
        last_reasoning_output_tokens: None,
        tool_uses: None,
        duration_ms: None,
        auto_compact_threshold: None,
        cache_miss_cause: None,
        compacts_automatically: None,
        cost: None,
    }
}

/// v1 claudeProviderTurnTokenUsage, or the bare-count form of emitContextUsage. None for usage
/// without input (v1 skips `inputTokens <= 0`). The `last*` fields carry the same request's
/// numbers.
pub fn snapshot(
    sample: &UsageSample,
    max_tokens: Option<u64>,
    auto_compact_window: Option<u64>,
) -> Option<ThreadTokenUsageSnapshot> {
    let max_tokens = max_tokens.filter(|max| *max > 0);
    let threshold = auto_compact_threshold(auto_compact_window, max_tokens);
    match sample {
        UsageSample::Count(count) => {
            let mut snapshot = empty_snapshot(*count);
            snapshot.max_tokens = max_tokens;
            snapshot.auto_compact_threshold = threshold;
            Some(snapshot)
        }
        UsageSample::Message(usage) => {
            // After an advisor call the totals can count the same context twice; v1 takes the
            // last "message" iteration.
            let sample = usage
                .get("iterations")
                .and_then(Value::as_array)
                .and_then(|iterations| {
                    iterations
                        .iter()
                        .rev()
                        .find(|i| i.get("type").and_then(Value::as_str) == Some("message"))
                })
                .unwrap_or(usage);
            let input = message_input_tokens(sample);
            if input == 0 {
                return None;
            }
            let output = token_count(sample.get("output_tokens")).unwrap_or(0);
            let cached = token_count(sample.get("cache_read_input_tokens")).unwrap_or(0);
            let used = input.saturating_add(output);
            let mut snapshot = empty_snapshot(used);
            snapshot.max_tokens = max_tokens;
            snapshot.input_tokens = Some(input);
            snapshot.cached_input_tokens = Some(cached);
            snapshot.output_tokens = Some(output);
            snapshot.reasoning_output_tokens = Some(0);
            snapshot.last_used_tokens = Some(used);
            snapshot.last_input_tokens = Some(input);
            snapshot.last_cached_input_tokens = Some(cached);
            snapshot.last_output_tokens = Some(output);
            snapshot.last_reasoning_output_tokens = Some(0);
            snapshot.auto_compact_threshold = threshold;
            Some(snapshot)
        }
    }
}

/// Claude's `total_cost_usd` from a result, when it reports one.
pub fn result_cost(result: &Value) -> Option<TokenUsageCost> {
    let amount = result.get("total_cost_usd")?.as_f64()?;
    if !amount.is_finite() || amount < 0.0 {
        return None;
    }
    Some(TokenUsageCost {
        amount: serde_json::Number::from_f64(amount)?,
        currency: "USD".to_string(),
    })
}

/// v1 createClaudeReportedContext: context windows a result's `modelUsage` reported, per API
/// model id. Returns whether anything changed.
pub fn record_reported_windows(
    windows: &mut std::collections::HashMap<String, u64>,
    model_usage: Option<&Value>,
) -> bool {
    let Some(models) = model_usage.and_then(Value::as_object) else {
        return false;
    };
    let mut changed = false;
    for (model, entry) in models {
        if model.len() > 256 {
            continue;
        }
        let Some(window) = entry
            .get("contextWindow")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 1.0)
            .map(|v| v.round() as u64)
        else {
            continue;
        };
        if windows.get(model) == Some(&window) {
            continue;
        }
        if !windows.contains_key(model) && windows.len() >= MAX_REPORTED_MODELS {
            continue;
        }
        windows.insert(model.clone(), window);
        changed = true;
    }
    changed
}

/// The context window the bundled catalog gives an API model id (v1
/// resolveClaudeCatalogContextWindowTokens). A model with a selectable window takes its `1m`
/// size only when the id carries the `[1m]` suffix; otherwise the window is left to what Claude
/// reports, since GOAT 2 passes the model id through without the catalog's suffixes.
/// `manifest` is the catalog's JSON text.
pub fn catalog_context_window(manifest: &str, api_model_id: &str) -> Option<u64> {
    let manifest: Value = serde_json::from_str(manifest).ok()?;
    let trimmed = api_model_id.trim();
    let lower = trimmed.to_ascii_lowercase();
    let (base, one_million) = match lower.strip_suffix("[1m]") {
        Some(base) => (base.to_string(), true),
        None => (lower.clone(), false),
    };
    let stripped = crate::claude::models::strip_claude_backend_decoration(&base);
    let stripped_no_date = crate::claude::models::strip_date_suffix(&stripped);
    let model = manifest.get("models")?.as_array()?.iter().find(|model| {
        let matches = |candidate: &str| {
            model
                .get("slug")
                .and_then(Value::as_str)
                .is_some_and(|slug| slug.eq_ignore_ascii_case(candidate))
                || model
                    .get("aliases")
                    .and_then(Value::as_array)
                    .is_some_and(|aliases| {
                        aliases
                            .iter()
                            .filter_map(Value::as_str)
                            .any(|alias| alias.eq_ignore_ascii_case(candidate))
                    })
        };
        matches(&base)
            || (stripped != base && matches(&stripped))
            || (stripped_no_date != stripped && matches(stripped_no_date))
    })?;
    let profile = model.get("profile")?.as_str()?;
    let runtime = manifest.pointer(&format!("/profiles/{profile}/adapter/claudeCode"))?;
    if let Some(fixed) = runtime
        .get("fixedContextWindowTokens")
        .and_then(Value::as_u64)
    {
        return Some(fixed);
    }
    if one_million {
        return runtime
            .pointer("/contextWindowTokens/1m")
            .and_then(Value::as_u64);
    }
    None
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object()?.get(key)
}

fn settings_env(settings: &Value, key: &str) -> Option<String> {
    field(field(settings, "env")?, key)?
        .as_str()
        .map(str::to_owned)
}

/// v1 windowFrom: a per-model `modelSettings.<model>.autoCompactWindow` ("auto" clears it), else
/// the top-level `autoCompactWindow`, each an integer in 100,000..=1,000,000.
fn window_from(settings: &Value, model: &str) -> Option<Option<u64>> {
    let valid = |value: Option<&Value>| {
        value
            .and_then(Value::as_u64)
            .filter(|v| (100_000..=1_000_000).contains(v))
    };
    let model_window = field(settings, "modelSettings")
        .and_then(|m| field(m, model))
        .and_then(|m| field(m, "autoCompactWindow"));
    if model_window.and_then(Value::as_str) == Some("auto") {
        return Some(None);
    }
    valid(model_window)
        .or_else(|| valid(field(settings, "autoCompactWindow")))
        .map(Some)
}

/// Claude settings files, most specific first (v1 settingsFilesByPrecedence: local, project,
/// then the Claude home's user settings). v1 also looks for `settings.local.json` at the
/// repository root; GOAT 2 reads it from the working directory only.
pub fn settings_files(cwd: &str, config_dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    if !cwd.is_empty() {
        let dir = Path::new(cwd).join(".claude");
        files.push(dir.join("settings.local.json"));
        files.push(dir.join("settings.json"));
    }
    files.push(config_dir.join("settings.json"));
    files
}

/// v1 resolveAutoCompactWindow (`ClaudeCompactSettings.ts:39-91`): disabled compaction
/// (`autoCompactEnabled: false`, `DISABLE_COMPACT`, `DISABLE_AUTO_COMPACT`) gives None;
/// otherwise `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then the settings window (including the
/// `autoCompactWindow` provider setting folded into `launch_settings` and env by `launch.rs`).
/// Settings env beats the process env; launch settings beat the files. `read` returns a settings
/// file's text, or None when it cannot be read; it is not called for files that cannot matter.
pub fn resolve_auto_compact_window(
    model: &str,
    launch_settings: &Map<String, Value>,
    files: &[PathBuf],
    env: &dyn Fn(&str) -> Option<String>,
    read: &dyn Fn(&Path) -> Option<String>,
) -> Option<u64> {
    let model = {
        let lower = model.to_ascii_lowercase();
        if lower.ends_with("[1m]") {
            model[..model.len() - 4].to_string()
        } else {
            model.to_string()
        }
    };
    let names = [
        "DISABLE_COMPACT",
        "DISABLE_AUTO_COMPACT",
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    ];
    let launch = Value::Object(launch_settings.clone());
    let mut found: Vec<Option<String>> = names.iter().map(|n| settings_env(&launch, n)).collect();
    let mut enabled = field(&launch, "autoCompactEnabled").and_then(Value::as_bool);
    let mut window = window_from(&launch, &model);
    for file in files {
        if enabled.is_some() && window.is_some() && found.iter().all(Option::is_some) {
            break;
        }
        let Some(settings) = read(file).and_then(|text| serde_json::from_str::<Value>(&text).ok())
        else {
            continue;
        };
        for (slot, name) in found.iter_mut().zip(names) {
            if slot.is_none() {
                *slot = settings_env(&settings, name);
            }
        }
        if enabled.is_none() {
            enabled = field(&settings, "autoCompactEnabled").and_then(Value::as_bool);
        }
        if window.is_none() {
            window = window_from(&settings, &model);
        }
    }
    let lookup = |index: usize| found[index].clone().or_else(|| env(names[index]));
    let truthy = |value: Option<String>| {
        value.is_some_and(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
    };
    if enabled == Some(false) || truthy(lookup(0)) || truthy(lookup(1)) {
        return None;
    }
    if let Some(numeric) =
        lookup(2).and_then(|v| crate::claude::launch::valid_auto_compact_window(&v))
    {
        return Some(numeric);
    }
    window.flatten()
}

#[cfg(test)]
mod tests;
