//! Pure balance & credit vendor quota parsers: OpenRouter, DeepSeek, Moonshot, Venice,
//! DeepInfra, Neuralwatt, Abliteration, and bf16.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::quota::agy::MAX_SAFE_JS_INTEGER;
use crate::quota::wire::{
    as_object, checked_percent, format_js_fixed_2, norm_zero, normalize_reset_at, percent_to_ratio,
    to_finite_number,
};
use crate::quota::{
    ParsedCreditsUsd, ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaParseError,
    VendorQuotaResponse,
};

/// Parse OpenRouter `GET /api/v1/key`. Returns `TerminalFailure` when `limit` is missing or `<= 0`.
pub fn parse_openrouter_key_info(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let limit = data.get("limit").and_then(to_finite_number);
    let Some(limit) = limit.filter(|&l| l > 0.0) else {
        return Ok(VendorQuotaResponse::terminal_failure());
    };
    let limit_remaining = data.get("limit_remaining").and_then(to_finite_number);
    let usage = data.get("usage").and_then(to_finite_number);
    let used = if let Some(rem) = limit_remaining {
        let diff = (limit - rem).max(0.0);
        if !diff.is_finite() {
            return Err(VendorQuotaParseError::NoQuotaWindows);
        }
        diff
    } else if let Some(u) = usage.filter(|&u| u >= 0.0) {
        u
    } else {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    };
    let pct =
        checked_percent((used / limit) * 100.0).ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let remaining = (limit - used).max(0.0);
    if !remaining.is_finite() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    let label = format!(
        "API credits (${} of ${} remaining)",
        format_js_fixed_2(remaining),
        format_js_fixed_2(limit)
    );
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.push_custom(ParsedQuotaWindow::new(label, pct, None));
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("openrouter:key-info", quota, false))
}

/// Parse DeepSeek `GET /user/balance`.
pub fn parse_deepseek_balance(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let infos = body
        .get("balance_infos")
        .and_then(Value::as_array)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;

    struct Wallet {
        currency: String,
        balance: f64,
        granted: Option<f64>,
    }

    let mut wallets = Vec::new();
    let mut seen = BTreeSet::new();
    for raw in infos {
        let Some(row) = as_object(raw) else {
            continue;
        };
        let total = row.get("total_balance").and_then(to_finite_number);
        let granted = row.get("granted_balance").and_then(to_finite_number);
        let topped = row.get("topped_up_balance").and_then(to_finite_number);
        let Some(balance) = total.or(granted).or(topped).filter(|&b| b >= 0.0) else {
            continue;
        };
        let currency = row
            .get("currency")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_uppercase())
            .unwrap_or_default();
        if !seen.insert(currency.clone()) {
            continue;
        }
        wallets.push(Wallet {
            currency,
            balance,
            granted,
        });
    }
    if wallets.is_empty() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }

    let rank = |c: &str| match c {
        "USD" => 0u8,
        "CNY" => 1,
        _ => 2,
    };
    wallets.sort_by_key(|w| rank(&w.currency));
    let non_zero: Vec<&Wallet> = wallets.iter().filter(|w| w.balance > 0.0).collect();
    let selected: Vec<&Wallet> = if non_zero.is_empty() {
        wallets.iter().take(1).collect()
    } else {
        non_zero
    };

    let mut quota = ParsedVendorQuota::new(now_ms);
    for w in selected {
        let sign = match w.currency.as_str() {
            "CNY" => "¥".to_string(),
            "" | "USD" => "$".to_string(),
            other => format!("{other} "),
        };
        let label = match w.granted {
            Some(g) if g > 0.0 => format!(
                "API balance ({sign}{} total, {sign}{} granted)",
                format_js_fixed_2(w.balance),
                format_js_fixed_2(g)
            ),
            _ => format!("API balance ({sign}{})", format_js_fixed_2(w.balance)),
        };
        quota.push_custom(ParsedQuotaWindow::new(label, 0.0, None));
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("deepseek:balance", quota, false))
}

/// Parse Moonshot/Kimi `GET /v1/users/me/balance`.
pub fn parse_moonshot_balance(
    payload: &Value,
    now_ms: u64,
    is_china_host: bool,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let available = data
        .get("available_balance")
        .and_then(to_finite_number)
        .filter(|&v| v >= 0.0)
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let voucher = data.get("voucher_balance").and_then(to_finite_number);
    let cash = data.get("cash_balance").and_then(to_finite_number);
    let sign = if is_china_host { "¥" } else { "$" };
    let unit = if is_china_host { "CNY" } else { "USD" };
    let label = match (voucher, cash) {
        (Some(v), Some(_)) => format!(
            "Balance ({sign}{} {unit} available, {sign}{} voucher)",
            format_js_fixed_2(available),
            format_js_fixed_2(v)
        ),
        _ => format!(
            "Balance ({sign}{} {unit} available)",
            format_js_fixed_2(available)
        ),
    };
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.push_custom(ParsedQuotaWindow::new(label, 0.0, None));
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("moonshot:balance", quota, false))
}

/// Parse Venice `GET /billing/balance` or `/api_keys/rate_limits`.
pub fn parse_venice_balance(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let balances = data.get("balances").and_then(as_object);
    let diem = data
        .get("balance")
        .and_then(to_finite_number)
        .or_else(|| {
            balances
                .and_then(|b| b.get("DIEM"))
                .and_then(to_finite_number)
        })
        .or_else(|| {
            balances
                .and_then(|b| b.get("diem"))
                .and_then(to_finite_number)
        });
    let usd = data
        .get("balance_usd")
        .and_then(to_finite_number)
        .or_else(|| {
            balances
                .and_then(|b| b.get("USD"))
                .and_then(to_finite_number)
        })
        .or_else(|| {
            balances
                .and_then(|b| b.get("usd"))
                .and_then(to_finite_number)
        });
    if diem.is_none() && usd.is_none() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    let epoch_used = data.get("diem_epoch_used").and_then(to_finite_number);
    let epoch_alloc = data.get("diem_epoch_allocated").and_then(to_finite_number);
    let diem_pct = match (epoch_used, epoch_alloc) {
        (Some(u), Some(a)) if a > 0.0 => {
            checked_percent((u / a) * 100.0).ok_or(VendorQuotaParseError::NoQuotaWindows)?
        }
        _ => 0.0,
    };
    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some(d) = diem {
        quota.push_custom(ParsedQuotaWindow::new(
            format!("DIEM balance ({})", format_js_fixed_2(d)),
            diem_pct,
            None,
        ));
    }
    if let Some(u) = usd {
        quota.push_custom(ParsedQuotaWindow::new(
            format!("USD balance (${})", format_js_fixed_2(u)),
            0.0,
            None,
        ));
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "venice:billing-balance",
        quota,
        false,
    ))
}

/// Parse DeepInfra `GET /payment/checklist?compute_owed=true`.
pub fn parse_deepinfra_checklist(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let stripe_balance = data
        .get("stripe_balance")
        .and_then(to_finite_number)
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let spend_limit = data.get("spending_limit").and_then(to_finite_number);
    let total_due = data.get("total_amount_due").and_then(to_finite_number);
    let available = if stripe_balance < 0.0 {
        -stripe_balance
    } else {
        0.0
    };
    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some(limit) = spend_limit.filter(|&l| l > 0.0) {
        let spent = match total_due {
            Some(t) if t > 0.0 => t,
            _ => (limit - available).max(0.0),
        };
        if !spent.is_finite() {
            return Err(VendorQuotaParseError::NoQuotaWindows);
        }
        let pct = checked_percent((spent / limit) * 100.0)
            .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
        let label = format!(
            "Billing cycle spend (${} of ${})",
            format_js_fixed_2(spent),
            format_js_fixed_2(limit)
        );
        quota.push_custom(ParsedQuotaWindow::new(label, pct, None));
    } else {
        let label = format!("Prepaid balance (${})", format_js_fixed_2(available));
        quota.push_custom(ParsedQuotaWindow::new(label, 0.0, None));
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "deepinfra:billing-checklist",
        quota,
        false,
    ))
}

/// Parse Neuralwatt `GET /v1/quota`.
pub fn parse_neuralwatt_quota(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let data = body.get("data").and_then(as_object).unwrap_or(body);
    let mut quota = ParsedVendorQuota::new(now_ms);
    if let Some(sub) = data.get("subscription").and_then(as_object) {
        let used = sub.get("kwh_used").and_then(to_finite_number);
        let included = sub.get("kwh_included").and_then(to_finite_number);
        if let (Some(u), Some(inc)) = (used, included)
            && inc > 0.0
            && let Some(pct) = checked_percent((u / inc) * 100.0)
        {
            let reset = sub.get("current_period_end").and_then(normalize_reset_at);
            quota.set_five_hour(pct, reset);
        }
    }
    if let Some(bal) = data.get("balance").and_then(as_object) {
        let total = bal.get("total_credits_usd").and_then(to_finite_number);
        let rem = bal.get("credits_remaining_usd").and_then(to_finite_number);
        if let (Some(t), Some(r)) = (total, rem)
            && t > 0.0
        {
            let used = (t - r).max(0.0);
            if used.is_finite()
                && let Some(pct) = checked_percent((used / t) * 100.0)
            {
                quota.push_custom(ParsedQuotaWindow::new("Prepaid credits", pct, None));
            }
        }
    }
    if !quota.has_rows() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("neuralwatt:quota", quota, false))
}

/// Parse Abliteration `GET /v1/credits`. Returns `AuthoritativeEmpty` when `total_credits == 0`.
pub fn parse_abliteration_credits(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let data = body
        .get("data")
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let total = data
        .get("total_credits")
        .and_then(to_finite_number)
        .filter(|&v| v >= 0.0)
        .ok_or(VendorQuotaParseError::MalformedResponse)?;
    let used = data
        .get("total_usage")
        .and_then(to_finite_number)
        .filter(|&v| v >= 0.0)
        .ok_or(VendorQuotaParseError::MalformedResponse)?;
    if total == 0.0 {
        return Ok(VendorQuotaResponse::authoritative_empty());
    }
    let pct =
        checked_percent((used / total) * 100.0).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let remaining = norm_zero((total - used).max(0.0));
    if !remaining.is_finite() {
        return Err(VendorQuotaParseError::MalformedResponse);
    }
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.credits_usd = Some(ParsedCreditsUsd {
        used: norm_zero(used),
        limit: norm_zero(total),
        remaining,
        percent: pct,
        utilization_ratio: percent_to_ratio(pct),
        expires_at_ms: None,
        unlimited: None,
    });
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "abliteration:credits",
        quota,
        false,
    ))
}

/// Parse bf16.ai `GET /v1/me`.
pub fn parse_bf16_account_me(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let available = body
        .get("balance")
        .and_then(as_object)
        .and_then(|b| b.get("available_usd"))
        .and_then(to_finite_number)
        .filter(|&v| v >= 0.0)
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.push_custom(ParsedQuotaWindow::new(
        format!("USD balance (${})", format_js_fixed_2(available)),
        0.0,
        None,
    ));
    if let Some(conc) = body.get("concurrency").and_then(as_object) {
        let in_use = conc.get("in_use").and_then(to_finite_number);
        let limit = conc.get("limit").and_then(to_finite_number);
        if let (Some(u), Some(l)) = (in_use, limit) {
            let safe_u = u.fract() == 0.0 && u >= 0.0 && u <= MAX_SAFE_JS_INTEGER as f64;
            let safe_l = l.fract() == 0.0 && l > 0.0 && l <= MAX_SAFE_JS_INTEGER as f64;
            if safe_u
                && safe_l
                && let Some(pct) = checked_percent((u / l) * 100.0)
            {
                quota.push_custom(ParsedQuotaWindow::new(
                    format!("Concurrency ({}/{})", u as u64, l as u64),
                    pct,
                    None,
                ));
            }
        }
    }
    quota.finalize_windows();
    let mut res = VendorQuotaResponse::ok("bf16:account-me", quota, false);
    res.display_only = true;
    Ok(res)
}
