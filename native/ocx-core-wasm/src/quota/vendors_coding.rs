//! Pure coding-plan vendor quota parsers: Command Code, OpenCode Go, Cline, MiniMax, Synthetic.

use serde_json::Value;

use crate::quota::wire::{
    as_object, checked_percent, norm_zero, normalize_percent, normalize_reset_at, percent_to_ratio,
    quota_reset_at, to_finite_number,
};
use crate::quota::{
    ParsedCreditsUsd, ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaParseError,
    VendorQuotaResponse,
};

fn parse_command_code_window(val: Option<&Value>) -> Option<(f64, Option<u64>)> {
    let row = as_object(val?)?;
    let cap = row.get("cap").and_then(to_finite_number)?;
    let used = row.get("used").and_then(to_finite_number)?;
    if cap <= 0.0 || used < 0.0 {
        return None;
    }
    let pct = checked_percent((used / cap) * 100.0)?;
    Some((pct, quota_reset_at(row)))
}

/// Parse Command Code `/v1/billing/credits` with optional subscription (`secondary`) and summary (`tertiary`).
pub fn parse_command_code_credits(
    payload: &Value,
    secondary: Option<&Value>,
    tertiary: Option<&Value>,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let raw = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let body = raw.get("data").and_then(as_object).unwrap_or(raw);
    let credits = body.get("credits").and_then(as_object);
    let limits = body.get("windowLimits").and_then(as_object);
    if credits.is_none() && limits.is_none() {
        return Err(VendorQuotaParseError::UnrecognizedResponse);
    }

    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some((p, r)) = limits.and_then(|l| parse_command_code_window(l.get("fiveHour"))) {
        quota.set_five_hour(p, r);
    }
    if let Some((p, r)) = limits.and_then(|l| parse_command_code_window(l.get("weekly"))) {
        quota.set_weekly(p, r);
    }
    if let (Some(c), Some(sub_val), Some(sum_val)) = (credits, secondary, tertiary)
        && let (Some(sub_raw), Some(sum_raw)) = (as_object(sub_val), as_object(sum_val))
    {
        let sub = sub_raw.get("data").and_then(as_object).unwrap_or(sub_raw);
        let sum = sum_raw.get("data").and_then(as_object).unwrap_or(sum_raw);
        let has_period = sub
            .get("currentPeriodStart")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        let used = sum
            .get("totalCost")
            .and_then(to_finite_number)
            .or_else(|| sum.get("totalMonthlyCredits").and_then(to_finite_number));
        let pools: Vec<f64> = ["monthlyCredits", "purchasedCredits", "freeCredits"]
            .iter()
            .filter_map(|k| c.get(*k).and_then(to_finite_number))
            .collect();
        if has_period
            && !pools.is_empty()
            && let Some(u) = used.filter(|&u| u >= 0.0)
        {
            let remaining: f64 = pools.iter().map(|v| v.max(0.0)).sum();
            let limit = u + remaining;
            if remaining.is_finite()
                && limit.is_finite()
                && let Some(pct) = checked_percent(if limit > 0.0 {
                    (u / limit) * 100.0
                } else {
                    0.0
                })
            {
                let purchased = c
                    .get("purchasedCredits")
                    .and_then(to_finite_number)
                    .unwrap_or(0.0);
                let expires = if purchased <= 0.0 {
                    sub.get("currentPeriodEnd").and_then(normalize_reset_at)
                } else {
                    None
                };
                quota.credits_usd = Some(ParsedCreditsUsd {
                    used: norm_zero(u),
                    limit: norm_zero(limit),
                    remaining: norm_zero(remaining),
                    percent: pct,
                    utilization_ratio: percent_to_ratio(pct),
                    expires_at_ms: expires,
                    unlimited: None,
                });
            }
        }
    }
    if !quota.has_rows() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "command-code:credits",
        quota,
        false,
    ))
}

/// Parse OpenCode Go `GET /usage`.
pub fn parse_opencode_go_usage(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let usage = body
        .get("usage")
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let read = |k: &str| -> Option<(f64, Option<u64>)> {
        let row = usage.get(k).and_then(as_object)?;
        let pct = row.get("percent").and_then(normalize_percent)?;
        let reset = row.get("resetsAt").and_then(normalize_reset_at);
        Some((pct, reset))
    };
    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some((p, r)) = read("rolling") {
        quota.set_five_hour(p, r);
    }
    if let Some((p, r)) = read("weekly") {
        quota.set_weekly(p, r);
    }
    if let Some((p, r)) = read("monthly") {
        quota.set_monthly(p, r);
    }
    if !quota.has_rows() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("opencode-go:usage", quota, false))
}

/// Parse Cline `GET /api/v1/users/me/plan/usage-limits`.
pub fn parse_cline_usage_limits(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let limits = data
        .get("limits")
        .and_then(Value::as_array)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let mut quota = ParsedVendorQuota::new(now_ms);
    for raw in limits {
        let Some(row) = as_object(raw) else {
            continue;
        };
        let Some(pct) = row.get("percentUsed").and_then(normalize_percent) else {
            continue;
        };
        let reset = row.get("resetsAt").and_then(normalize_reset_at);
        match row.get("type").and_then(Value::as_str) {
            Some("five_hour") => quota.set_five_hour(pct, reset),
            Some("weekly") => quota.set_weekly(pct, reset),
            Some("monthly") => quota.set_monthly(pct, reset),
            _ => {}
        }
    }
    if !quota.has_rows() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "cline:plan-usage-limits",
        quota,
        false,
    ))
}

/// Parse MiniMax Coding Plan `/v1/api/openplatform/coding_plan/remains`.
pub fn parse_minimax_remains(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let status_code = body
        .get("base_resp")
        .and_then(as_object)
        .and_then(|r| r.get("status_code"))
        .and_then(Value::as_f64);
    if status_code != Some(0.0) {
        return Err(VendorQuotaParseError::UnrecognizedResponse);
    }
    let rows = body
        .get("model_remains")
        .and_then(Value::as_array)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let general = rows
        .iter()
        .filter_map(as_object)
        .find(|r| r.get("model_name").and_then(Value::as_str) == Some("general"))
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;

    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some(rem) = general
        .get("current_interval_remaining_percent")
        .and_then(to_finite_number)
        && let Some(pct) = checked_percent(100.0 - rem)
    {
        let reset = general.get("end_time").and_then(normalize_reset_at);
        quota.push_custom(ParsedQuotaWindow::new("Coding Plan 5-hour", pct, reset));
    }
    if general.get("current_weekly_status").and_then(Value::as_f64) == Some(1.0)
        && let Some(rem) = general
            .get("current_weekly_remaining_percent")
            .and_then(to_finite_number)
        && let Some(pct) = checked_percent(100.0 - rem)
    {
        let reset = general.get("weekly_end_time").and_then(normalize_reset_at);
        quota.push_custom(ParsedQuotaWindow::new("Coding Plan weekly", pct, reset));
    }
    if !quota.has_rows() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "minimax:token-plan-remains",
        quota,
        false,
    ))
}

fn synthetic_counter_window(label: &str, val: Option<&Value>) -> Option<ParsedQuotaWindow> {
    let counter = as_object(val?)?;
    let limit = counter.get("limit").and_then(to_finite_number)?;
    let requests = counter.get("requests").and_then(to_finite_number)?;
    if limit <= 0.0 || requests < 0.0 {
        return None;
    }
    let pct = checked_percent((100.0 * requests) / limit)?;
    let reset = counter.get("renewsAt").and_then(normalize_reset_at);
    Some(ParsedQuotaWindow::new(label, pct, reset))
}

/// Parse Synthetic `GET /v2/quotas`.
pub fn parse_synthetic_quotas(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let percent_at = |key: &str| -> Option<f64> {
        data.get(key).and_then(normalize_percent).or_else(|| {
            data.get("quota")
                .and_then(as_object)
                .or_else(|| data.get("quotas").and_then(as_object))?
                .get(key)
                .and_then(normalize_percent)
        })
    };
    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some(p) = percent_at("rollingFiveHourLimit") {
        quota.set_five_hour(p, None);
    }
    let weekly_rem = data
        .get("planWeeklyLimit")
        .and_then(as_object)
        .and_then(|p| p.get("percentRemaining"))
        .and_then(normalize_percent);
    if let Some(p) = percent_at("weeklyTokenLimit").or_else(|| weekly_rem.map(|r| 100.0 - r)) {
        quota.set_weekly(p, None);
    }
    if let Some(sub) = synthetic_counter_window("Subscription", data.get("subscription")) {
        quota.push_custom(sub);
    }
    let mut inference_quota = quota.clone();
    inference_quota.finalize_windows();

    if let Some(search) = data.get("search").and_then(as_object) {
        if let Some(pct) = search.get("hourly").and_then(normalize_percent) {
            quota.push_custom(ParsedQuotaWindow::new("Search hourly", pct, None));
        } else if let Some(w) = synthetic_counter_window("Search hourly", search.get("hourly")) {
            quota.push_custom(w);
        }
    }
    if !quota.has_rows() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    let mut res = VendorQuotaResponse::ok("synthetic:quotas", quota, false);
    res.inference_quota = Some(inference_quota);
    Ok(res)
}
