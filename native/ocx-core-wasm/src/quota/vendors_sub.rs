//! Pure subscription-window vendor quota parsers: Volcengine, Ollama Cloud, Z.AI, and Kimi.

use serde_json::{Map, Value};

use crate::quota::wire::{
    as_object, checked_percent, format_afp_amount, js_round, norm_zero, normalize_percent,
    normalize_reset_at, percent_to_ratio, quota_reset_at, to_finite_number,
};
use crate::quota::{
    ParsedCreditsUsd, ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaParseError,
    VendorQuotaResponse,
};

const KIMI_BELOW_EXHAUSTED_PERCENT: f64 = 99.999;

/// Parse Volcengine `GetAFPUsage`.
pub fn parse_volcengine_afp(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let root = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let result = root.get("Result").and_then(as_object).unwrap_or(root);
    let mut quota = ParsedVendorQuota::new(now_ms);
    let mut count = 0usize;

    let read_window = |key: &str| -> Option<(f64, Option<u64>, f64, f64)> {
        let win = result.get(key).and_then(as_object)?;
        let limit = win.get("Quota").and_then(to_finite_number)?;
        if limit <= 0.0 {
            return None;
        }
        let used = match win.get("Used") {
            None => 0.0,
            Some(v) => to_finite_number(v)?,
        };
        if used < 0.0 {
            return None;
        }
        let pct = checked_percent((used / limit) * 100.0)?;
        let remaining = (limit - used).max(0.0);
        if !remaining.is_finite() {
            return None;
        }
        let reset = win
            .get("ResetTime")
            .filter(|v| !v.is_null())
            .or_else(|| win.get("ResetTimestamp"))
            .and_then(normalize_reset_at);
        Some((pct, reset, remaining, limit))
    };

    if let Some((pct, reset, _, _)) = read_window("AFPFiveHour") {
        quota.set_five_hour(pct, reset);
        count += 1;
    }
    if let Some((pct, reset, remaining, limit)) = read_window("AFPDaily") {
        let mut win = ParsedQuotaWindow::new("Daily", pct, reset);
        win.display_label = Some(format!(
            "Daily ({} / {} AFP remaining)",
            format_afp_amount(remaining),
            format_afp_amount(limit)
        ));
        quota.push_custom(win);
        count += 1;
    }
    if let Some((pct, reset, _, _)) = read_window("AFPWeekly") {
        quota.set_weekly(pct, reset);
        count += 1;
    }
    if let Some((pct, reset, _, _)) = read_window("AFPMonthly") {
        quota.set_monthly(pct, reset);
        count += 1;
    }
    if count == 0 {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    let mut res = VendorQuotaResponse::ok("volcengine:afp", quota, false);
    res.display_only = true;
    Ok(res)
}

/// Parse Volcengine `GetCodingPlanUsage`.
pub fn parse_volcengine_coding_plan(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let root = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let result = root.get("Result").and_then(as_object).unwrap_or(root);
    let raw_list = result
        .get("QuotaUsage")
        .or_else(|| result.get("Usages"))
        .or_else(|| result.get("Details"))
        .and_then(Value::as_array)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;

    let mut quota = ParsedVendorQuota::new(now_ms);
    let mut count = 0usize;
    for item in raw_list {
        let Some(row) = as_object(item) else {
            continue;
        };
        let label = ["Level", "Type", "Period", "Label", "Window"]
            .iter()
            .find_map(|k| row.get(*k).filter(|v| !v.is_null()))
            .and_then(Value::as_str);
        let Some(label) = label.map(|s| s.trim().to_ascii_lowercase()) else {
            continue;
        };
        let pct = ["Percent", "UsedPercent", "UsagePercent"]
            .iter()
            .find_map(|k| row.get(*k).filter(|v| !v.is_null()))
            .and_then(normalize_percent);
        let Some(pct) = pct else {
            continue;
        };
        let reset = row
            .get("ResetTime")
            .filter(|v| !v.is_null())
            .or_else(|| row.get("ResetTimestamp"))
            .and_then(normalize_reset_at);
        match label.as_str() {
            "session" | "5h" | "fivehour" | "five_hour" | "rolling_5h" => {
                quota.set_five_hour(pct, reset);
                count += 1;
            }
            "weekly" | "week" | "7d" => {
                quota.set_weekly(pct, reset);
                count += 1;
            }
            "monthly" | "month" => {
                quota.set_monthly(pct, reset);
                count += 1;
            }
            _ => {}
        }
    }
    if count == 0 {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    let mut res = VendorQuotaResponse::ok("volcengine:coding-plan", quota, false);
    res.display_only = true;
    Ok(res)
}

fn ollama_usage_percent(val: Option<&Value>) -> Option<f64> {
    let usage = to_finite_number(val?)?;
    if usage < 0.0 {
        return None;
    }
    checked_percent(js_round(usage * 10_000.0) / 100.0)
}

fn ollama_used_percent(row: &Map<String, Value>) -> Option<f64> {
    if let Some(rem_val) = row.get("remaining_percent") {
        let rem = to_finite_number(rem_val)?;
        return checked_percent(js_round((100.0 - rem) * 100.0) / 100.0);
    }
    ollama_usage_percent(row.get("usage"))
}

/// Parse Ollama Cloud `GET /api/balance`.
pub fn parse_ollama_cloud_balance(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let included = body
        .get("included")
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let mut quota = ParsedVendorQuota::new(now_ms);
    let mut count = 0usize;

    for (key, kind) in [("session", 0u8), ("weekly", 1), ("monthly", 2)] {
        let Some(row) = included.get(key).and_then(as_object) else {
            continue;
        };
        let Some(pct) = ollama_used_percent(row) else {
            continue;
        };
        let reset = row.get("resets_at").and_then(normalize_reset_at);
        match kind {
            0 => quota.set_five_hour(pct, reset),
            1 => quota.set_weekly(pct, reset),
            _ => quota.set_monthly(pct, reset),
        }
        count += 1;
    }

    let allowance = included.get("allowance_usd").and_then(to_finite_number);
    let balance = included.get("balance_usd").and_then(to_finite_number);
    if let (Some(a), Some(b)) = (allowance, balance)
        && a > 0.0
    {
        let used = norm_zero((a - b).max(0.0));
        if used.is_finite()
            && let Some(pct) = checked_percent(js_round((used / a) * 10_000.0) / 100.0)
        {
            let expires_at_ms = included
                .get("period")
                .and_then(as_object)
                .and_then(|p| p.get("until"))
                .and_then(normalize_reset_at);
            quota.credits_usd = Some(ParsedCreditsUsd {
                used,
                limit: a,
                remaining: b,
                percent: pct,
                utilization_ratio: percent_to_ratio(pct),
                expires_at_ms,
                unlimited: None,
            });
            count += 1;
        }
    }

    if count == 0 {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    let inference_quota = if quota.credits_usd.is_some() {
        let purchased = body
            .get("purchased")
            .and_then(as_object)
            .and_then(|p| p.get("balance_usd"))
            .and_then(to_finite_number);
        if purchased.is_some_and(|p| p <= 0.0) {
            Some(quota.clone())
        } else {
            let mut inf = quota.clone();
            inf.credits_usd = None;
            Some(inf)
        }
    } else {
        Some(quota.clone())
    };
    let mut res = VendorQuotaResponse::ok("ollama-cloud:balance", quota, false);
    res.inference_quota = inference_quota;
    Ok(res)
}

/// Parse Ollama Cloud `GET /api/usage`.
pub fn parse_ollama_cloud_usage(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let limits = body
        .get("limits")
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let mut quota = ParsedVendorQuota::new(now_ms);
    let mut count = 0usize;
    if let Some(pct) = limits
        .get("session")
        .and_then(as_object)
        .and_then(|s| ollama_usage_percent(s.get("usage")))
    {
        quota.set_five_hour(pct, None);
        count += 1;
    }
    if let Some(pct) = limits
        .get("weekly")
        .and_then(as_object)
        .and_then(|s| ollama_usage_percent(s.get("usage")))
    {
        quota.set_weekly(pct, None);
        count += 1;
    }
    if let Some(pct) = limits
        .get("monthly")
        .and_then(as_object)
        .and_then(|s| ollama_usage_percent(s.get("usage")))
    {
        quota.set_monthly(pct, None);
        count += 1;
    }
    if count == 0 {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("ollama-cloud:usage", quota, false))
}

/// Parse Z.AI modern `limits[]` payload. Returns `AuthoritativeEmpty` when `limits[]` has no model windows.
pub fn parse_zai_quota_limits(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    if body.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(VendorQuotaParseError::MalformedResponse);
    }
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let limits = data
        .get("limits")
        .and_then(Value::as_array)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;

    let mut quota = ParsedVendorQuota::new(now_ms);
    let mut count = 0usize;
    for raw in limits {
        let Some(row) = as_object(raw) else {
            continue;
        };
        let kind = row.get("type").and_then(Value::as_str);
        if kind != Some("TOKENS_LIMIT") && kind != Some("CREDIT_LIMIT") {
            continue;
        }
        let reset = row.get("nextResetTime").and_then(normalize_reset_at);
        let pct = row
            .get("percentage")
            .and_then(normalize_percent)
            .or_else(|| {
                let used = row.get("currentValue").and_then(to_finite_number)?;
                let total = row.get("usage").and_then(to_finite_number)?;
                (total > 0.0)
                    .then(|| checked_percent((used / total) * 100.0))
                    .flatten()
            });
        let Some(pct) = pct else {
            continue;
        };
        let unit = row.get("unit").and_then(to_finite_number);
        let number = row.get("number").and_then(to_finite_number);
        if unit == Some(3.0) && number == Some(5.0) {
            quota.set_five_hour(pct, reset);
            count += 1;
        } else if unit == Some(6.0) && number == Some(1.0) {
            quota.set_weekly(pct, reset);
            count += 1;
        }
    }
    if count == 0 {
        return Ok(VendorQuotaResponse::authoritative_empty());
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("zai:quota-limit", quota, false))
}

/// Parse Z.AI legacy flat/nested quota payload.
pub fn parse_zai_quota_legacy(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    if body.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(VendorQuotaParseError::MalformedResponse);
    }
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let percent_at = |key: &str| -> Option<f64> {
        data.get(key).and_then(normalize_percent).or_else(|| {
            data.get("quota")
                .and_then(as_object)?
                .get(key)
                .and_then(normalize_percent)
        })
    };
    let mut quota = ParsedVendorQuota::new(now_ms);
    let mut count = 0usize;
    if let Some(p) = percent_at("fiveHourPercent")
        .or_else(|| percent_at("fiveHourUsage"))
        .or_else(|| percent_at("fiveHourUsed"))
    {
        quota.set_five_hour(p, None);
        count += 1;
    }
    if let Some(p) = percent_at("weeklyPercent")
        .or_else(|| percent_at("weeklyUsage"))
        .or_else(|| percent_at("weeklyUsed"))
    {
        quota.set_weekly(p, None);
        count += 1;
    }
    if let Some(p) = percent_at("monthlyPercent")
        .or_else(|| percent_at("mcpPercent"))
        .or_else(|| percent_at("monthlyMCPUsage"))
    {
        quota.set_monthly(p, None);
        count += 1;
    }
    if count == 0 {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    let mut inf = quota.clone();
    inf.monthly_percent = None;
    inf.monthly_utilization_ratio = None;
    inf.monthly_reset_at_ms = None;
    inf.finalize_windows();
    let mut res = VendorQuotaResponse::ok("zai:quota-limit", quota, false);
    res.inference_quota = Some(inf);
    Ok(res)
}

fn kimi_counter_percent(row: &Map<String, Value>) -> Option<f64> {
    let limit = row.get("limit").and_then(to_finite_number)?;
    if limit <= 0.0 {
        return None;
    }
    let used = row.get("used").and_then(to_finite_number);
    let remaining = row.get("remaining").and_then(to_finite_number);
    if used.is_some_and(|u| u >= limit) || remaining.is_some_and(|r| r <= 0.0) {
        return Some(100.0);
    }
    if used.is_some_and(|u| u < 0.0) || remaining.is_some_and(|r| r > limit) {
        return None;
    }
    if let Some(u) = used {
        return Some((u / limit) * 100.0);
    }
    let rem = remaining?;
    Some((((limit - rem) / limit) * 100.0).min(KIMI_BELOW_EXHAUSTED_PERCENT))
}

fn parse_kimi_row(
    val: Option<&Value>,
    reset_fallback: Option<&Map<String, Value>>,
) -> Option<(f64, Option<u64>)> {
    let row = as_object(val?)?;
    let reset = quota_reset_at(row).or_else(|| reset_fallback.and_then(quota_reset_at));
    if let Some(cp) = kimi_counter_percent(row)
        && let Some(pct) = checked_percent(cp)
    {
        return Some((pct, reset));
    }
    let ratio = row
        .get("used_ratio")
        .filter(|v| !v.is_null())
        .or_else(|| row.get("usedRatio"))
        .and_then(to_finite_number);
    if let Some(r) = ratio
        && (0.0..=1.0).contains(&r)
        && let Some(pct) = checked_percent(r * 100.0)
    {
        return Some((pct, reset));
    }
    let direct = ["utilization", "percent", "usedPercent", "used_percent"]
        .iter()
        .find_map(|k| row.get(*k).filter(|v| !v.is_null()))
        .and_then(normalize_percent)?;
    Some((direct, reset))
}

fn kimi_limit_label(item: &Map<String, Value>, detail: &Map<String, Value>) -> String {
    [
        item.get("name"),
        item.get("title"),
        item.get("scope"),
        detail.get("name"),
        detail.get("title"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .collect::<Vec<_>>()
    .join(" ")
    .to_ascii_lowercase()
}

fn kimi_first_non_null<'a>(
    win: &'a Map<String, Value>,
    item: &'a Map<String, Value>,
    detail: &'a Map<String, Value>,
    key: &str,
) -> Option<&'a Value> {
    [win, item, detail]
        .into_iter()
        .find_map(|m| m.get(key).filter(|v| !v.is_null()))
}

fn kimi_is_5h(
    item: &Map<String, Value>,
    detail: &Map<String, Value>,
    win: &Map<String, Value>,
) -> bool {
    let dur = kimi_first_non_null(win, item, detail, "duration").and_then(to_finite_number);
    let unit = kimi_first_non_null(win, item, detail, "timeUnit")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    if (unit.contains("MINUTE") && dur == Some(300.0))
        || (unit.contains("HOUR") && dur == Some(5.0))
    {
        return true;
    }
    matches_number_unit_token(&kimi_limit_label(item, detail), "5", &["h", "hour"], true)
}

fn kimi_is_weekly(
    item: &Map<String, Value>,
    detail: &Map<String, Value>,
    win: &Map<String, Value>,
) -> bool {
    let dur = kimi_first_non_null(win, item, detail, "duration").and_then(to_finite_number);
    let unit = kimi_first_non_null(win, item, detail, "timeUnit")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    if (unit.contains("DAY") && dur == Some(7.0)) || (unit.contains("HOUR") && dur == Some(168.0)) {
        return true;
    }
    let label = kimi_limit_label(item, detail);
    label.contains("weekly") || matches_number_unit_token(&label, "7", &["d", "day"], false)
}

fn matches_number_unit_token(
    text: &str,
    digit: &str,
    suffixes: &[&str],
    require_word_boundary: bool,
) -> bool {
    let bytes = text.as_bytes();
    for (idx, _) in text.match_indices(digit) {
        if require_word_boundary
            && idx > 0
            && (bytes[idx - 1].is_ascii_alphanumeric() || bytes[idx - 1] == b'_')
        {
            continue;
        }
        let rest = text[idx + digit.len()..].trim_start();
        if suffixes.iter().any(|s| rest.starts_with(s)) {
            return true;
        }
    }
    false
}

/// Parse Kimi Code `/usages`.
pub fn parse_kimi_usage(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let root = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let has_legacy = |m: &Map<String, Value>| {
        ["usage", "limits", "totalQuota"]
            .iter()
            .any(|k| m.get(*k).is_some_and(|v| !v.is_null()))
    };
    let nested = root.get("data").and_then(as_object);
    let body = match nested {
        Some(n) if !has_legacy(root) && has_legacy(n) => n,
        _ => root,
    };

    let mut weekly = parse_kimi_row(body.get("usage"), None);
    let total = parse_kimi_row(body.get("totalQuota"), None);
    let mut monthly = None;
    for container in [
        Some(root),
        nested,
        root.get("quota").and_then(as_object),
        nested.and_then(|n| n.get("quota").and_then(as_object)),
    ]
    .into_iter()
    .flatten()
    {
        let Some(usages) = container.get("usages").and_then(as_object) else {
            continue;
        };
        monthly = parse_kimi_row(
            usages
                .get("limit_month_total")
                .filter(|v| !v.is_null())
                .or_else(|| usages.get("monthTotal")),
            None,
        )
        .or_else(|| {
            parse_kimi_row(
                usages
                    .get("limit_month_code")
                    .filter(|v| !v.is_null())
                    .or_else(|| usages.get("monthCode")),
                None,
            )
        });
        if monthly.is_some() {
            break;
        }
    }

    let mut five_hour = None;
    if let Some(limits) = body.get("limits").and_then(Value::as_array) {
        let empty = Map::new();
        for raw_item in limits {
            let Some(item) = as_object(raw_item) else {
                continue;
            };
            let detail = item.get("detail").and_then(as_object).unwrap_or(item);
            let win = item.get("window").and_then(as_object).unwrap_or(&empty);
            if five_hour.is_none() && kimi_is_5h(item, detail, win) {
                five_hour = parse_kimi_row(Some(&Value::Object(detail.clone())), Some(win));
            }
            if weekly.is_none() && kimi_is_weekly(item, detail, win) {
                weekly = parse_kimi_row(Some(&Value::Object(detail.clone())), Some(win));
            }
            if five_hour.is_some() && weekly.is_some() {
                break;
            }
        }
    }

    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some((p, r)) = five_hour {
        quota.set_five_hour(p, r);
    }
    if let Some((p, r)) = weekly {
        quota.set_weekly(p, r);
    }
    if let Some((p, r)) = monthly {
        quota.set_monthly(p, r);
    }
    if let Some((p, r)) = total {
        quota.push_custom(ParsedQuotaWindow::new("Total subscription credits", p, r));
    }
    if !quota.has_rows() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("kimi:usages", quota, false))
}
