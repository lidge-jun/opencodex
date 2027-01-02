//! OpenCodex-owned Cursor quota response parsers (`api2.cursor.sh`).
//!
//! Pure port of `src/providers/quota/cursor.ts`: `GetCurrentPeriodUsage` (with optional
//! `GetPlanInfo` and `GetUnificationLegacySuperGrokPlan`), `/api/usage/summary`, and
//! `/auth/usage`. Unrecognized or malformed payloads return an explicit parse error.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use crate::quota::wire::{
    as_object, normalize_percent, normalize_reset_at, to_finite_number, utc_add_one_month_midnight,
};
use crate::quota::{
    ParsedCursorPlanMetadata, ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaOutcomeKind,
    VendorQuotaParseError, VendorQuotaResponse,
};

const MAX_PLAN_FIELD_CHARS: usize = 80;
const MAX_PLAN_LABEL_CHARS: usize = 120;

fn is_control_or_bidi(code: u32) -> bool {
    code <= 0x1f
        || (0x7f..=0x9f).contains(&code)
        || (0x202a..=0x202e).contains(&code)
        || (0x2066..=0x2069).contains(&code)
}

fn sanitize_plan_text(value: Option<&Value>, max_chars: usize) -> Option<String> {
    let raw = value?.as_str()?;
    if raw.contains('@') {
        return None;
    }
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let code = ch as u32;
        if matches!(code, 0x09 | 0x0a | 0x0d) {
            cleaned.push(' ');
        } else if !is_control_or_bidi(code) {
            cleaned.push(ch);
        }
    }
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let char_count = collapsed.chars().count();
    if char_count > max_chars {
        let sliced: String = collapsed.chars().take(max_chars).collect();
        let trimmed = sliced.trim_end().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    } else {
        Some(collapsed)
    }
}

fn normalize_plan_key(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

pub(crate) fn format_cursor_plan_label(meta: &ParsedCursorPlanMetadata) -> Option<String> {
    let primary = meta.plan_name.as_deref();
    let mut seen = BTreeSet::new();
    if let Some(p) = primary {
        seen.insert(normalize_plan_key(p));
    }
    let mut legacy_parts = Vec::new();
    for candidate in [
        meta.kept_legacy_plan_name.as_deref(),
        meta.legacy_super_grok_plan.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        let key = normalize_plan_key(candidate);
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        legacy_parts.push(candidate);
    }
    let legacy = legacy_parts.join(", ");
    if let Some(p) = primary
        && !legacy.is_empty()
    {
        let full = format!("{p} ({legacy})");
        if full.chars().count() <= MAX_PLAN_LABEL_CHARS {
            return Some(full);
        }
        let p_len = p.chars().count();
        if MAX_PLAN_LABEL_CHARS >= p_len + 7 {
            let inner_budget = MAX_PLAN_LABEL_CHARS - p_len - 3;
            let clipped: String = legacy.chars().take(inner_budget).collect();
            let clipped = clipped
                .trim_end_matches(|c: char| c.is_whitespace() || c == ',')
                .to_string();
            if !clipped.is_empty() {
                return Some(format!("{p} ({clipped})"));
            }
        }
        let fallback: String = p.chars().take(MAX_PLAN_LABEL_CHARS).collect();
        return Some(fallback.trim_end().to_string());
    }
    let single = primary.or_else(|| (!legacy.is_empty()).then_some(legacy.as_str()))?;
    if single.chars().count() > MAX_PLAN_LABEL_CHARS {
        let clipped: String = single.chars().take(MAX_PLAN_LABEL_CHARS).collect();
        Some(clipped.trim_end().to_string())
    } else {
        Some(single.to_string())
    }
}

fn parse_included_usage_period(value: Option<&Value>) -> Option<String> {
    match value?.as_str()? {
        "INCLUDED_USAGE_PERIOD_WEEKLY" => Some("weekly".to_string()),
        "INCLUDED_USAGE_PERIOD_MONTHLY" => Some("monthly".to_string()),
        _ => None,
    }
}

fn parse_plan_info(raw: Option<&Value>) -> Option<ParsedCursorPlanMetadata> {
    let body = as_object(raw?)?;
    let info = body.get("planInfo").and_then(as_object).unwrap_or(body);
    let plan_name = sanitize_plan_text(info.get("planName"), MAX_PLAN_FIELD_CHARS);
    let price = sanitize_plan_text(info.get("price"), MAX_PLAN_FIELD_CHARS);
    let included_usage_period = parse_included_usage_period(info.get("includedUsagePeriod"));
    let included_usage_resets_at_ms = info
        .get("includedUsageResetsAt")
        .and_then(normalize_reset_at);
    let billing_cycle_end_ms = info
        .get("billingCycleEnd")
        .filter(|v| !v.is_null())
        .or_else(|| body.get("billingCycleEnd"))
        .and_then(normalize_reset_at);
    let kept_legacy_plan_name =
        sanitize_plan_text(info.get("keptLegacyPlanName"), MAX_PLAN_FIELD_CHARS);
    let is_merged = body
        .get("isMerged")
        .and_then(Value::as_bool)
        .or_else(|| info.get("isMerged").and_then(Value::as_bool));

    let meta = ParsedCursorPlanMetadata {
        plan_name,
        price,
        included_usage_period,
        included_usage_resets_at_ms,
        billing_cycle_end_ms,
        kept_legacy_plan_name,
        is_merged,
        legacy_super_grok_plan: None,
        legacy_team_seat: None,
    };
    (!meta.is_empty()).then_some(meta)
}

fn parse_legacy_super_grok(raw: Option<&Value>) -> Option<(Option<String>, Option<bool>)> {
    let body = as_object(raw?)?;
    let plan = sanitize_plan_text(body.get("plan"), MAX_PLAN_FIELD_CHARS);
    let seat = body.get("legacyTeamSeat").and_then(Value::as_bool);
    if plan.is_none() && seat.is_none() {
        None
    } else {
        Some((plan, seat))
    }
}

struct PeriodMetrics {
    total_percent: Option<f64>,
    auto_percent: Option<f64>,
    api_percent: Option<f64>,
    billing_cycle_end: Option<u64>,
    period_end: Option<u64>,
}

fn first_non_null<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    keys.iter()
        .find_map(|k| obj.get(*k).filter(|v| !v.is_null()))
}

fn extract_period_metrics(body: &Map<String, Value>) -> Option<PeriodMetrics> {
    let plan_usage = body.get("planUsage").and_then(as_object)?;
    let billing_cycle_end = body
        .get("billingCycleEnd")
        .filter(|v| !v.is_null())
        .or_else(|| plan_usage.get("billingCycleEnd"))
        .and_then(normalize_reset_at);
    let period_end = body.get("periodEnd").and_then(normalize_reset_at);
    let limit = first_non_null(plan_usage, &["limit", "limitCents", "totalLimitCents"])
        .and_then(to_finite_number);
    let remaining =
        first_non_null(plan_usage, &["remaining", "remainingCents"]).and_then(to_finite_number);
    let included_spend = first_non_null(plan_usage, &["includedSpend", "usedCents", "used"])
        .and_then(to_finite_number);
    let total_spend = plan_usage.get("totalSpend").and_then(to_finite_number);
    let used = if let Some(v) = included_spend {
        Some(v)
    } else if let (Some(l), Some(r)) = (limit, remaining) {
        Some((l - r).max(0.0))
    } else {
        total_spend
    };
    let direct_total = first_non_null(plan_usage, &["totalPercentUsed", "percentUsed"])
        .and_then(normalize_percent);
    let total_percent = direct_total.or_else(|| {
        let l = limit?;
        let u = used?;
        if l > 0.0 {
            normalize_percent(&Value::from((u / l) * 100.0))
        } else {
            None
        }
    });
    let auto_percent = plan_usage
        .get("autoPercentUsed")
        .and_then(normalize_percent);
    let api_percent = plan_usage.get("apiPercentUsed").and_then(normalize_percent);
    if total_percent.is_none() && auto_percent.is_none() && api_percent.is_none() {
        return None;
    }
    Some(PeriodMetrics {
        total_percent,
        auto_percent,
        api_percent,
        billing_cycle_end,
        period_end,
    })
}

/// Parse Cursor `GetCurrentPeriodUsage` with optional `planInfo` and `legacySuperGrok` bodies.
pub fn parse_cursor_period_usage(
    payload: &Value,
    secondary: Option<&Value>,
    tertiary: Option<&Value>,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let metrics =
        extract_period_metrics(body).ok_or(VendorQuotaParseError::UnrecognizedResponse)?;

    let plan_info = parse_plan_info(secondary);
    let legacy = parse_legacy_super_grok(tertiary);
    let merged_plan = match (plan_info, legacy) {
        (Some(mut info), Some((legacy_plan, legacy_seat))) => {
            info.legacy_super_grok_plan = legacy_plan;
            info.legacy_team_seat = legacy_seat;
            Some(info)
        }
        (Some(info), None) => Some(info),
        (None, Some((legacy_plan, legacy_seat))) => Some(ParsedCursorPlanMetadata {
            legacy_super_grok_plan: legacy_plan,
            legacy_team_seat: legacy_seat,
            ..ParsedCursorPlanMetadata::default()
        }),
        (None, None) => None,
    };
    let plan_label = merged_plan.as_ref().and_then(format_cursor_plan_label);
    let is_weekly = merged_plan
        .as_ref()
        .and_then(|m| m.included_usage_period.as_deref())
        == Some("weekly");
    let reset_at = if is_weekly {
        merged_plan
            .as_ref()
            .and_then(|m| m.included_usage_resets_at_ms)
            .or(metrics.period_end)
    } else {
        metrics
            .billing_cycle_end
            .or(metrics.period_end)
            .or_else(|| {
                merged_plan
                    .as_ref()
                    .and_then(|m| m.included_usage_resets_at_ms)
            })
            .or_else(|| merged_plan.as_ref().and_then(|m| m.billing_cycle_end_ms))
    };

    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some(total) = metrics.total_percent {
        if is_weekly {
            quota.set_weekly(total, reset_at);
        } else {
            quota.set_monthly(total, reset_at);
        }
    }
    if let Some(auto) = metrics.auto_percent {
        quota.push_custom(ParsedQuotaWindow::new("First-party models", auto, reset_at));
    }
    if let Some(api) = metrics.api_percent {
        quota.push_custom(ParsedQuotaWindow::new("API usage", api, reset_at));
    }
    quota.plan_label = plan_label;
    quota.cursor_plan = merged_plan;
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("cursor:period-usage", quota, true))
}

/// Parse Cursor `GET /api/usage/summary`.
pub fn parse_cursor_usage_summary(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let plan = body
        .get("individualUsage")
        .and_then(as_object)
        .and_then(|u| u.get("plan"))
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let used = plan.get("used").and_then(to_finite_number);
    let limit = plan.get("limit").and_then(to_finite_number);
    let percent = plan
        .get("totalPercentUsed")
        .and_then(normalize_percent)
        .or_else(|| {
            let u = used?;
            let l = limit?;
            if l > 0.0 {
                normalize_percent(&Value::from((u / l) * 100.0))
            } else {
                None
            }
        })
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let reset_at = body.get("billingCycleEnd").and_then(normalize_reset_at);
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.set_monthly(percent, reset_at);
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("cursor:usage-summary", quota, true))
}

/// Parse Cursor `GET /auth/usage`.
pub fn parse_cursor_auth_usage(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let read_bucket = |bucket: &Map<String, Value>| -> Option<(f64, f64)> {
        let used = first_non_null(bucket, &["numRequests", "used"]).and_then(to_finite_number)?;
        let limit = first_non_null(bucket, &["maxRequestUsage", "limit", "maxRequests"])
            .and_then(to_finite_number)?;
        (limit > 0.0).then_some((used, limit))
    };

    let pair = body
        .get("gpt-4")
        .and_then(as_object)
        .and_then(read_bucket)
        .or_else(|| {
            body.iter().find_map(|(k, v)| {
                if k == "startOfMonth" || k == "billingCycleStart" {
                    return None;
                }
                as_object(v).and_then(read_bucket)
            })
        })
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let (used, limit) = pair;
    let percent = normalize_percent(&Value::from((used / limit) * 100.0))
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let start_of_month =
        first_non_null(body, &["startOfMonth", "billingCycleStart"]).and_then(normalize_reset_at);
    let monthly_reset_at = start_of_month.and_then(utc_add_one_month_midnight);

    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.set_monthly(percent, monthly_reset_at);
    quota.finalize_windows();
    Ok(VendorQuotaResponse {
        outcome: VendorQuotaOutcomeKind::Ok,
        source: Some("cursor:auth-usage".to_string()),
        quota: Some(quota),
        inference_quota: None,
        reverse_engineered: true,
        display_only: false,
        family_enumeration: None,
        inactive_session_percent: None,
        retire_monthly_fallback: false,
    })
}
