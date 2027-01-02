//! Pure multi-endpoint & gateway vendor quota parsers: Vercel AI Gateway, Mistral, and A6API.

use serde_json::Value;

use crate::quota::wire::{
    as_object, checked_percent, first_finite, format_js_fixed_2, norm_zero, normalize_reset_at,
    percent_to_ratio, strict_decimal_number, to_finite_number,
};
use crate::quota::{
    ParsedCreditsUsd, ParsedQuotaWindow, ParsedUnknownBudgetWindow, ParsedVendorQuota,
    VendorQuotaParseError, VendorQuotaResponse,
};

const FIVE_HOURS_MS: u64 = 5 * 60 * 60 * 1000;
const WINDOW_SHARE_OF_GRANT: f64 = 0.2;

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
        let pct = checked_percent((used / limit) * 100.0)?;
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
            pass_window.and_then(|w| {
                let g = w.1 / WINDOW_SHARE_OF_GRANT;
                g.is_finite().then_some(g)
            })
        } else {
            p.get("granted").and_then(strict_decimal_number)
        };
        if let Some(remaining) = p.get("remaining").and_then(strict_decimal_number) {
            let reset = p.get("resets_at").and_then(normalize_reset_at);
            let pct = granted
                .filter(|&g| g > 0.0)
                .and_then(|g| checked_percent(((g - remaining) / g) * 100.0));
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
    if !usd_per_unit.is_finite() || !used_usd.is_finite() || !remaining_usd.is_finite() {
        return Ok(VendorQuotaResponse::terminal_failure());
    }
    let Some(pct) = checked_percent((used_usd / limit) * 100.0) else {
        return Ok(VendorQuotaResponse::terminal_failure());
    };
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
