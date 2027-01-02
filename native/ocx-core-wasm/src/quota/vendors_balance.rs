//! Pure balance & credit vendor quota parsers: OpenRouter, DeepSeek, Moonshot, Venice,
//! DeepInfra, Neuralwatt, Abliteration, bf16, Vercel AI Gateway, Mistral, and A6API.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::quota::agy::MAX_SAFE_JS_INTEGER;
use crate::quota::wire::{
    as_object, clamp_percent, first_finite, format_js_fixed_2, norm_zero, normalize_reset_at,
    percent_to_ratio, strict_decimal_number, to_finite_number,
};
use crate::quota::{
    ParsedCreditsUsd, ParsedQuotaWindow, ParsedUnknownBudgetWindow, ParsedVendorQuota,
    VendorQuotaParseError, VendorQuotaResponse,
};

const FIVE_HOURS_MS: u64 = 5 * 60 * 60 * 1000;
const WINDOW_SHARE_OF_GRANT: f64 = 0.2;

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
        (limit - rem).max(0.0)
    } else if let Some(u) = usage.filter(|&u| u >= 0.0) {
        u
    } else {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    };
    let pct = clamp_percent((used / limit) * 100.0);
    let remaining = (limit - used).max(0.0);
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
        (Some(u), Some(a)) if a > 0.0 => clamp_percent((u / a) * 100.0),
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
        let pct = clamp_percent((spent / limit) * 100.0);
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
        {
            let pct = clamp_percent((u / inc) * 100.0);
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
            let pct = clamp_percent((used / t) * 100.0);
            quota.push_custom(ParsedQuotaWindow::new("Prepaid credits", pct, None));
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
    let pct = clamp_percent((used / total) * 100.0);
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.credits_usd = Some(ParsedCreditsUsd {
        used: norm_zero(used),
        limit: norm_zero(total),
        remaining: norm_zero((total - used).max(0.0)),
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
            if safe_u && safe_l {
                let pct = clamp_percent((u / l) * 100.0);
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

/// Parse Vercel AI Gateway `GET /v1/credits`.
pub fn parse_vercel_ai_gateway_credits(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let balance = body.get("balance").and_then(strict_decimal_number);
    if matches!(body.get("token_pass"), Some(Value::Null)) && balance.is_some_and(|b| b <= 0.0) {
        return Ok(VendorQuotaResponse::authoritative_empty());
    }
    let mut quota = ParsedVendorQuota::new(now_ms);
    let pass = body.get("token_pass").and_then(as_object);
    let pass_window = pass.and_then(|p| {
        let win = p.get("window").and_then(as_object)?;
        let limit = win.get("limit").and_then(strict_decimal_number)?;
        let used = win.get("used").and_then(strict_decimal_number)?;
        if limit <= 0.0 {
            return None;
        }
        let pct = clamp_percent((used / limit) * 100.0);
        let reset = win.get("resets_at").and_then(normalize_reset_at);
        let start = win.get("started_at").and_then(normalize_reset_at);
        let idle = matches!(win.get("started_at"), Some(Value::Null))
            && matches!(win.get("resets_at"), Some(Value::Null));
        let five_hour = idle
            || match (reset, start) {
                (Some(r), Some(s)) => r.checked_sub(s) == Some(FIVE_HOURS_MS),
                _ => false,
            };
        Some((pct, limit, five_hour, reset))
    });

    if let Some(p) = pass {
        let granted = if !p.contains_key("granted") && pass_window.is_some_and(|w| w.2) {
            pass_window.map(|w| w.1 / WINDOW_SHARE_OF_GRANT)
        } else {
            p.get("granted").and_then(strict_decimal_number)
        };
        if let Some(remaining) = p.get("remaining").and_then(strict_decimal_number) {
            let reset = p.get("resets_at").and_then(normalize_reset_at);
            let pct = granted
                .filter(|&g| g > 0.0)
                .map(|g| clamp_percent(((g - remaining) / g) * 100.0));
            if let Some(pct) = pct {
                quota.set_monthly(pct, reset);
            } else if matches!(p.get("window"), Some(Value::Null)) {
                quota
                    .unknown_budget_windows
                    .push(ParsedUnknownBudgetWindow {
                        label: format!(
                            "Monthly Token Pass (${} left)",
                            format_js_fixed_2(remaining)
                        ),
                        reset_at_ms: reset,
                    });
            }
        }
    }

    if let Some((pct, limit, five_hour, reset)) = pass_window {
        if five_hour {
            quota.set_five_hour(pct, reset);
        } else {
            quota.push_custom(ParsedQuotaWindow::new(
                format!("Token pass window (${})", format_js_fixed_2(limit)),
                pct,
                reset,
            ));
        }
    }

    if let Some(b) = balance.filter(|&b| b > 0.0) {
        quota
            .unknown_budget_windows
            .push(ParsedUnknownBudgetWindow {
                label: format!("Credit balance (${})", format_js_fixed_2(b)),
                reset_at_ms: None,
            });
    }

    if !quota.has_rows() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    quota.finalize_windows();
    let mut res = VendorQuotaResponse::ok("vercel-ai-gateway:credits", quota, false);
    res.display_only = true;
    Ok(res)
}

/// Parse Mistral `/v1/billing/budget` (`payload`) + `/v1/billing/subscription` (`secondary`).
pub fn parse_mistral_budget(
    payload: &Value,
    secondary: Option<&Value>,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let budget = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let subscription = as_object(secondary.ok_or(VendorQuotaParseError::MalformedResponse)?)
        .ok_or(VendorQuotaParseError::MalformedResponse)?;
    let plan = subscription
        .get("plan_name")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "FREE" | "INDIVIDUAL" | "EDU" | "TEAM"));
    if budget.get("api_budget").is_none() && budget.get("vibe_budget").is_none() {
        return Err(VendorQuotaParseError::UnrecognizedResponse);
    }

    let mut quota = ParsedVendorQuota::new(now_ms);
    for (key, label) in [("api_budget", "API budget"), ("vibe_budget", "Vibe budget")] {
        let row = budget.get(key).and_then(as_object);
        let reset = row
            .and_then(|r| r.get("reset_at"))
            .and_then(normalize_reset_at);
        let suffix = plan.map(|p| format!(" ({p})")).unwrap_or_default();
        let initial = row
            .and_then(|r| r.get("initial_budget"))
            .and_then(to_finite_number);
        let pct = row
            .and_then(|r| r.get("usage_percentage"))
            .and_then(to_finite_number);
        let currency = row
            .and_then(|r| r.get("currency"))
            .and_then(Value::as_str)
            .filter(|c| c.len() == 3 && c.bytes().all(|b| b.is_ascii_alphabetic()))
            .map(str::to_ascii_uppercase);

        match (initial, pct, currency) {
            (Some(init), Some(p), Some(curr)) if init > 0.0 && (0.0..=100.0).contains(&p) => {
                let used = init * (p / 100.0);
                let mut win = ParsedQuotaWindow::new(label, p, reset);
                let plan_tail = plan.map(|pl| format!("; {pl}")).unwrap_or_default();
                win.display_label = Some(format!(
                    "{label} ({curr} {} of {curr} {} used{plan_tail})",
                    format_js_fixed_2(used),
                    format_js_fixed_2(init)
                ));
                quota.push_custom(win);
            }
            _ => {
                quota
                    .unknown_budget_windows
                    .push(ParsedUnknownBudgetWindow {
                        label: format!("{label}{suffix}"),
                        reset_at_ms: reset,
                    });
            }
        }
    }
    quota.finalize_windows();
    let mut res = VendorQuotaResponse::ok("mistral:budget", quota, false);
    res.display_only = true;
    Ok(res)
}

/// Parse A6API `/dashboard/billing/subscription` (`payload`) + `/api/usage/token/` (`secondary`).
pub fn parse_a6api_billing(
    payload: &Value,
    secondary: Option<&Value>,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let sub_root = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let tok_root = as_object(secondary.ok_or(VendorQuotaParseError::MalformedResponse)?)
        .ok_or(VendorQuotaParseError::MalformedResponse)?;
    let sub = sub_root.get("data").and_then(as_object).unwrap_or(sub_root);
    let tok = tok_root.get("data").and_then(as_object).unwrap_or(tok_root);

    let unlimited = match tok.get("unlimited_quota") {
        Some(Value::Bool(true)) => true,
        Some(Value::Number(n)) if n.as_f64() == Some(1.0) => true,
        Some(Value::String(s)) if s == "true" => true,
        _ => false,
    };
    let expires_at_ms = tok.get("expires_at").and_then(normalize_reset_at);

    if unlimited {
        let mut quota = ParsedVendorQuota::new(now_ms);
        quota.credits_usd = Some(ParsedCreditsUsd {
            used: 0.0,
            limit: 0.0,
            remaining: 0.0,
            percent: 0.0,
            utilization_ratio: 0.0,
            expires_at_ms,
            unlimited: Some(true),
        });
        quota.push_custom(ParsedQuotaWindow::new("Unlimited API credits", 0.0, None));
        quota.finalize_windows();
        return Ok(VendorQuotaResponse::ok("a6api:billing", quota, false));
    }

    let limit_usd = first_finite(sub, &["hard_limit_usd"]);
    let granted_units = first_finite(tok, &["total_granted"]);
    let used_units = first_finite(tok, &["total_used"]);
    let available_units = first_finite(tok, &["total_available"]);

    let (Some(limit), Some(granted), Some(used), Some(available)) =
        (limit_usd, granted_units, used_units, available_units)
    else {
        return Ok(VendorQuotaResponse::terminal_failure());
    };
    let tol = granted.abs() * 1e-9;
    if limit <= 0.0
        || granted <= 0.0
        || used < 0.0
        || available < 0.0
        || ((used + available) - granted).abs() > tol
    {
        return Ok(VendorQuotaResponse::terminal_failure());
    }

    let usd_per_unit = limit / granted;
    let used_usd = norm_zero(used * usd_per_unit);
    let remaining_usd = norm_zero((available * usd_per_unit).max(0.0));
    let pct = clamp_percent((used_usd / limit) * 100.0);
    let label = format!(
        "API credits (${} of ${} remaining)",
        format_js_fixed_2(remaining_usd),
        format_js_fixed_2(limit)
    );
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.credits_usd = Some(ParsedCreditsUsd {
        used: used_usd,
        limit: norm_zero(limit),
        remaining: remaining_usd,
        percent: pct,
        utilization_ratio: percent_to_ratio(pct),
        expires_at_ms,
        unlimited: None,
    });
    quota.push_custom(ParsedQuotaWindow::new(label, pct, None));
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("a6api:billing", quota, false))
}
