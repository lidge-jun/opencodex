use serde::{Deserialize, Serialize};

use crate::combo_cooldown::days_from_civil;
use crate::ledgers::key_budgets_store::{
    BudgetTarget, KeyUsageAlias, KeyUsageBucket, MigratedBudget,
};
use crate::usage_store::parse_iso8601_ms;

const DAY_MS: i64 = 86_400_000;
const OPENAI_CODEX_PROVIDER_ID: &str = "openai";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApiKeyStatus {
    Active,
    Disabled,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BudgetMetric {
    Usd,
    Tokens,
    Requests,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BudgetPeriod {
    Day,
    Week,
    Month,
    Total,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BudgetUnavailableReason {
    Importing,
    Storage,
    Unrecovered,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyBudgetRule {
    pub id: String,
    pub metric: BudgetMetric,
    pub limit: f64,
    pub period: BudgetPeriod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyBudgetStatus {
    pub id: String,
    pub metric: BudgetMetric,
    pub limit: f64,
    pub period: BudgetPeriod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub used: f64,
    /// Exact integer microdollars for USD budgets (0 for non-USD metrics).
    pub used_micro_usd: i128,
    pub unpriced_requests: i64,
    pub period_start: Option<String>,
    pub resets_at: Option<String>,
    pub exhausted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<BudgetUnavailableReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ambiguous: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetExclusion {
    pub budget_id: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub resets_at_ms: Option<i64>,
    pub unavailable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BudgetPeriodBounds {
    pub start_ms: Option<i64>,
    pub resets_at_ms: Option<i64>,
}

pub fn api_key_status(
    disabled: Option<bool>,
    expires_at: Option<&str>,
    now_ms: i64,
) -> ApiKeyStatus {
    if disabled == Some(true) {
        return ApiKeyStatus::Disabled;
    }
    if let Some(raw) = expires_at {
        let parsed = parse_iso8601_instant_ms(raw);
        if parsed.is_none_or(|ts| ts <= now_ms) {
            return ApiKeyStatus::Expired;
        }
    }
    ApiKeyStatus::Active
}

pub fn parse_iso8601_instant_ms(raw: &str) -> Option<i64> {
    if let Some(ms) = parse_iso8601_ms(raw) {
        return Some(ms);
    }
    let bytes = raw.as_bytes();
    if bytes.len() < 25 {
        return None;
    }
    let tz_pos = bytes.len() - 6;
    let sign = match bytes[tz_pos] {
        b'+' => 1i64,
        b'-' => -1i64,
        _ => return None,
    };
    if bytes[tz_pos + 3] != b':' {
        return None;
    }
    let tz_h: i64 = raw.get(tz_pos + 1..tz_pos + 3)?.parse().ok()?;
    let tz_m: i64 = raw.get(tz_pos + 4..tz_pos + 6)?.parse().ok()?;
    if tz_h > 23 || tz_m > 59 {
        return None;
    }
    let as_utc = format!("{}Z", &raw[..tz_pos]);
    let base_ms = parse_iso8601_ms(&as_utc)?;
    Some(base_ms - sign * (tz_h * 3600 + tz_m * 60) * 1000)
}

/// UTC calendar period bounds containing `now_ms`. Weeks start on ISO Monday UTC 00:00.
pub fn budget_period_bounds(period: BudgetPeriod, now_ms: i64) -> BudgetPeriodBounds {
    let day = now_ms.div_euclid(DAY_MS);
    let midnight = day * DAY_MS;
    match period {
        BudgetPeriod::Day => BudgetPeriodBounds {
            start_ms: Some(midnight),
            resets_at_ms: Some(midnight + DAY_MS),
        },
        BudgetPeriod::Week => {
            let utc_dow = (day + 4).rem_euclid(7);
            let days_since_monday = (utc_dow + 6) % 7;
            let start = midnight - days_since_monday * DAY_MS;
            BudgetPeriodBounds {
                start_ms: Some(start),
                resets_at_ms: Some(start + 7 * DAY_MS),
            }
        }
        BudgetPeriod::Month => {
            let (year, month, _) = civil_from_days(day);
            let start = days_from_civil(year, month as i64, 1) * DAY_MS;
            let (next_year, next_month) = if month == 12 {
                (year + 1, 1)
            } else {
                (year, month + 1)
            };
            BudgetPeriodBounds {
                start_ms: Some(start),
                resets_at_ms: Some(days_from_civil(next_year, next_month as i64, 1) * DAY_MS),
            }
        }
        BudgetPeriod::Total => BudgetPeriodBounds {
            start_ms: None,
            resets_at_ms: None,
        },
    }
}

pub fn utc_day_key(timestamp_ms: i64) -> String {
    let (year, month, day) = civil_from_days(timestamp_ms.div_euclid(DAY_MS));
    format!("{year:04}-{month:02}-{day:02}")
}

pub fn format_iso8601_utc_ms(timestamp_ms: i64) -> String {
    let day = timestamp_ms.div_euclid(DAY_MS);
    let rem = timestamp_ms.rem_euclid(DAY_MS);
    let hour = rem / 3_600_000;
    let minute = (rem % 3_600_000) / 60_000;
    let second = (rem % 60_000) / 1_000;
    let millis = rem % 1_000;
    let (year, month, d) = civil_from_days(day);
    format!("{year:04}-{month:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

pub fn canonical_usage_provider_label(provider: &str) -> &str {
    match provider {
        "chatgpt" | "openai-multi" => "openai",
        _ => provider,
    }
}

fn is_codex_account_log_label(suffix: &str) -> bool {
    let bytes = suffix.as_bytes();
    bytes.len() == 7
        && bytes[0] == b'p'
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

pub fn base_provider_label(provider: &str) -> &str {
    let canonical = canonical_usage_provider_label(provider);
    if canonical != provider {
        return canonical;
    }
    let Some(cut) = provider.rfind('-') else {
        return canonical;
    };
    if cut == 0 {
        return canonical;
    }
    if matches!(
        provider,
        "openai-main" | "chatgpt-main" | "openai-multi-main"
    ) || is_codex_account_log_label(&provider[cut + 1..])
    {
        canonical_usage_provider_label(&provider[..cut])
    } else {
        provider
    }
}

pub fn budget_provider_key(provider: &str) -> String {
    let name = provider.trim();
    let lower = name.to_lowercase();
    let alias = canonical_usage_provider_label(&lower);
    if alias != lower {
        alias.to_owned()
    } else {
        base_provider_label(name).to_owned()
    }
}

pub fn same_budget_provider(a: &str, b: &str) -> bool {
    budget_provider_key(a).eq_ignore_ascii_case(&budget_provider_key(b))
}

pub fn budget_model_key(model: &str) -> String {
    model.trim().to_lowercase()
}

pub fn xai_oauth_fast_logical_model(provider: &str, model_id: &str) -> Option<&'static str> {
    (provider == "xai" && model_id == "grok-4.7-build-fast").then_some("grok-4.7")
}

fn xai_lane_logical_model(model_key: &str) -> Option<String> {
    if let Some(slash) = model_key.find('/') {
        if slash > 0 && &model_key[..slash] != "xai" {
            return None;
        }
        let logical = xai_oauth_fast_logical_model("xai", &model_key[slash + 1..])?;
        Some(format!("xai/{logical}"))
    } else {
        xai_oauth_fast_logical_model("xai", model_key).map(str::to_owned)
    }
}

pub fn budget_covers_destination(
    budget_provider: Option<&str>,
    budget_model: Option<&str>,
    provider: &str,
    model: Option<&str>,
) -> bool {
    if let Some(bp) = budget_provider
        && !same_budget_provider(bp, provider)
    {
        return false;
    }
    let Some(bm) = budget_model else {
        return true;
    };
    let Some(model) = model else {
        return true;
    };
    let provider_key = budget_provider_key(provider).to_lowercase();
    let model_key = budget_model_key(model);
    let qualified = format!("{provider_key}/{model_key}");
    let names = |wanted: &str| wanted == model_key || wanted == qualified;
    let wanted = budget_model_key(bm);
    names(&wanted)
        || (provider_key == "xai"
            && xai_lane_logical_model(&wanted).is_some_and(|logical| names(&logical)))
}

fn account_namespace_of<'a>(label: &'a str, routed_provider: &str) -> Option<&'a str> {
    let prefix_len = routed_provider.len() + 1;
    if label.len() > prefix_len
        && label.starts_with(routed_provider)
        && label.as_bytes()[routed_provider.len()] == b'-'
    {
        Some(&label[prefix_len..])
    } else {
        None
    }
}

fn without_namespace<'a>(model: &'a str, namespace: &str) -> &'a str {
    let prefix = format!("{}/", namespace.to_lowercase());
    if model.to_lowercase().starts_with(&prefix) {
        &model[namespace.len() + 1..]
    } else {
        model
    }
}

pub fn aliased_identities(
    aliases: &[KeyUsageAlias],
    provider: &str,
    model: &str,
) -> Vec<(String, String)> {
    let mut identities = vec![(provider.to_owned(), model.to_owned())];
    let mut idx = 0;
    while idx < identities.len() {
        let (cur_provider, cur_model) = identities[idx].clone();
        for alias in aliases {
            if let Some(fp) = alias.from.provider.as_deref()
                && !same_budget_provider(fp, &cur_provider)
            {
                continue;
            }
            if let Some(fm) = alias.from.model.as_deref()
                && fm != cur_model
            {
                continue;
            }
            let next_provider = alias
                .to
                .provider
                .clone()
                .unwrap_or_else(|| cur_provider.clone());
            let next_model = alias.to.model.clone().unwrap_or_else(|| cur_model.clone());
            if !identities
                .iter()
                .any(|(kp, km)| same_budget_provider(kp, &next_provider) && km == &next_model)
            {
                identities.push((next_provider, next_model));
            }
        }
        idx += 1;
    }
    identities
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BucketShare {
    Used,
    Ambiguous,
}

pub fn bucket_share(
    budget: &ApiKeyBudgetRule,
    aliases: &[KeyUsageAlias],
    bucket: &KeyUsageBucket,
) -> Option<BucketShare> {
    let budget_aliases: Vec<KeyUsageAlias> = aliases
        .iter()
        .filter(|a| a.budget_id == budget.id)
        .cloned()
        .collect();
    let counts = |prov: &str, model: &str| {
        aliased_identities(&budget_aliases, prov, model)
            .into_iter()
            .any(|(p, m)| {
                budget_covers_destination(
                    budget.provider.as_deref(),
                    budget.model.as_deref(),
                    &p,
                    Some(&m),
                )
            })
    };
    let as_logged = counts(&bucket.provider, &bucket.model);
    let namespace = if bucket.ambiguous {
        account_namespace_of(&bucket.provider, OPENAI_CODEX_PROVIDER_ID)
    } else {
        None
    };
    let Some(ns) = namespace else {
        return as_logged.then_some(BucketShare::Used);
    };
    let as_namespace = counts(
        OPENAI_CODEX_PROVIDER_ID,
        without_namespace(&bucket.model, ns),
    );
    if as_logged && as_namespace {
        Some(BucketShare::Used)
    } else if as_logged || as_namespace {
        Some(BucketShare::Ambiguous)
    } else {
        None
    }
}

pub fn intent_reaches(
    intent: &MigratedBudget,
    budgets: &[MigratedBudget],
    current: &BudgetTarget,
) -> bool {
    let mut visited = vec![intent as *const MigratedBudget];
    let mut target = BudgetTarget {
        provider: intent.provider.clone(),
        model: intent.model.clone(),
    };
    loop {
        if target == *current {
            return true;
        }
        let next = budgets.iter().find(|candidate| {
            !visited.contains(&(*candidate as *const MigratedBudget))
                && candidate.key_id == intent.key_id
                && candidate.budget_id == intent.budget_id
                && candidate.from == target
        });
        let Some(next_intent) = next else {
            return false;
        };
        visited.push(next_intent as *const MigratedBudget);
        target = BudgetTarget {
            provider: next_intent.provider.clone(),
            model: next_intent.model.clone(),
        };
    }
}
