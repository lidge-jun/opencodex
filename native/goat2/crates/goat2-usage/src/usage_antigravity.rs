//! Antigravity quota usage: the answer of the `agy` CLI's own `/usage` command. Running the CLI stays in
//! goat2-engine-acp.
//!
//! agy 1.5.20 (verified 2026-12-01): `num_turns` 0 and 0 tokens; `command.data.groups[]`
//! holds `buckets[]` with `window` (`weekly` / `5h`), `remaining_fraction` and a UTC `reset_time`
//! (`1970-01-01T00:00:00Z` for an untouched window). Any answer that is not the usage command with
//! zero turns is unavailable.

use serde_json::Value;

use crate::time::{normalize_rfc3339, parse_rfc3339_ms};
use crate::usage::{
    ProviderCreditsSnapshot, ProviderResetCredits, ProviderUsageWindow, UsageWindowKind,
};

const SESSION_WINDOW_MINS: u64 = 5 * 60;
const WEEKLY_WINDOW_MINS: u64 = 7 * 24 * 60;

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// A count in a bucket: a whole number, or its digits in a string (how 64-bit numbers are written).
fn count(bucket: &Value, key: &str) -> Option<u64> {
    let value = bucket.get(key)?;
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
}

/// The used percentage of a bucket, with its counts for the label when it has no fraction. The window
/// contract has no count fields, so the label is where they stay readable.
fn bucket_use(bucket: &Value) -> Option<(f64, String)> {
    if let Some(fraction) = bucket
        .get("remaining_fraction")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
    {
        return Some(((1.0 - fraction.clamp(0.0, 1.0)) * 100.0, String::new()));
    }
    let remaining = count(bucket, "remaining")?;
    match count(bucket, "limit") {
        // The plan has none of this quota, which is not the same as having used it up.
        Some(0) => None,
        Some(limit) => {
            let used = limit.saturating_sub(remaining) as f64 / limit as f64 * 100.0;
            Some((used, format!(" ({remaining} of {limit} left)")))
        }
        // How much was used is not known; only an empty bucket says it.
        None => {
            let used = if remaining == 0 { 100.0 } else { 0.0 };
            Some((used, format!(" ({remaining} left)")))
        }
    }
}

/// The usage windows in the JSON `agy -p /usage --output-format json` printed. None when the
/// answer is not the usage command (a model turn ran, or the CLI failed) or names no window.
pub fn usage_windows(output: &Value) -> Option<Vec<ProviderUsageWindow>> {
    let groups = usage_data(output)?.get("groups")?.as_array()?;
    let mut windows: Vec<ProviderUsageWindow> = Vec::new();
    for group in groups {
        let family = text(group, "name").unwrap_or("Antigravity");
        for bucket in group
            .get("buckets")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(id) = text(bucket, "id") else {
                continue;
            };
            let Some((used_percent, count)) = bucket_use(bucket) else {
                continue;
            };
            let (kind, mins, window_label) = match text(bucket, "window") {
                Some("weekly") => (UsageWindowKind::Weekly, Some(WEEKLY_WINDOW_MINS), "Weekly"),
                Some("5h") => (
                    UsageWindowKind::Session,
                    Some(SESSION_WINDOW_MINS),
                    "5-hour",
                ),
                _ => (
                    UsageWindowKind::Other,
                    None,
                    text(bucket, "name").unwrap_or("Quota"),
                ),
            };
            // An untouched window reports the epoch: no reset to show.
            let resets_at = text(bucket, "reset_time")
                .filter(|t| parse_rfc3339_ms(t).is_some_and(|ms| ms > 0))
                .and_then(normalize_rfc3339);
            let window = ProviderUsageWindow {
                id: id.to_owned(),
                label: format!("{family} · {window_label}{count}"),
                kind,
                model_ids: None,
                used_percent,
                resets_at,
                window_duration_mins: mins,
                exhausted: None,
                observed_at: None,
            };
            match windows.iter_mut().find(|w| w.id == window.id) {
                Some(existing) => *existing = window,
                None => windows.push(window),
            }
        }
    }
    (!windows.is_empty()).then_some(windows)
}

/// The data of an answer that is the usage command's own (no model turn ran, the CLI did not fail).
fn usage_data(output: &Value) -> Option<&Value> {
    (text(output, "status") == Some("SUCCESS")
        && output.get("num_turns").and_then(Value::as_u64) == Some(0)
        && output.pointer("/command/name").and_then(Value::as_str) == Some("usage"))
    .then(|| output.pointer("/command/data"))
    .flatten()
}

/// The longest balance text kept.
const MAX_BALANCE_CHARS: usize = 32;

/// A balance as decimal text: a number, or the CLI's own text when it reads as one.
fn balance(value: &Value) -> Option<(f64, String)> {
    let shown = match value {
        Value::Number(number) => number.to_string(),
        Value::String(shown) => shown.trim().to_owned(),
        _ => return None,
    };
    let amount = shown
        .trim_start_matches('$')
        .replace(',', "")
        .parse::<f64>()
        .ok()
        .filter(|amount| amount.is_finite())?;
    (shown.len() <= MAX_BALANCE_CHARS).then_some((amount, shown))
}

/// The AI credits in a usage answer. agy 1.6.4 names the balance `remaining_credits` (its `/credits`
/// answer) and leaves it out of `/usage`; a release that adds it there, or groups it under `credits`, is
/// read. None when the answer names none.
pub fn usage_credits(output: &Value) -> Option<ProviderCreditsSnapshot> {
    const BALANCE_KEYS: [&str; 2] = ["remaining_credits", "balance"];
    let data = usage_data(output)?;
    let (balance, unlimited, has_credits) = match data.get("credits") {
        Some(credits @ Value::Object(_)) => (
            BALANCE_KEYS
                .iter()
                .find_map(|key| credits.get(*key).and_then(balance)),
            credits.get("unlimited").and_then(Value::as_bool),
            credits.get("has_credits").and_then(Value::as_bool),
        ),
        Some(plain) if !plain.is_null() => (balance(plain), None, None),
        _ => (data.get("remaining_credits").and_then(balance), None, None),
    };
    if balance.is_none() && unlimited.is_none() && has_credits.is_none() {
        return None;
    }
    let unlimited = unlimited.unwrap_or(false);
    Some(ProviderCreditsSnapshot {
        has_credits: has_credits
            .unwrap_or(unlimited || balance.as_ref().is_some_and(|(amount, _)| *amount > 0.0)),
        unlimited,
        balance: balance.map(|(_, shown)| shown),
    })
}

/// The earned quota resets in a usage answer: agy's `banked_resets` list, or a `reset_credits` summary with
/// its count. None when there is none to redeem.
pub fn usage_reset_credits(output: &Value) -> Option<ProviderResetCredits> {
    let data = usage_data(output)?;
    let time = |value: &Value, key| {
        text(value, key)
            .filter(|t| parse_rfc3339_ms(t).is_some_and(|ms| ms > 0))
            .and_then(normalize_rfc3339)
    };
    let id = |value: &Value, key| {
        text(value, key)
            .filter(|id| id.len() <= 200 && !id.chars().any(char::is_control))
            .map(str::to_owned)
    };
    if let Some(resets) = data.get("banked_resets").and_then(Value::as_array) {
        let left = |reset: &Value| count(reset, "remaining_count").unwrap_or(1);
        let open = || {
            resets.iter().filter(|reset| {
                reset.is_object()
                    && reset.get("claimable").and_then(Value::as_bool) != Some(false)
                    && left(reset) > 0
            })
        };
        let available = open().fold(0u64, |sum, reset| sum.saturating_add(left(reset)));
        // The one that expires first; one without an expiry comes last.
        let next = open().min_by_key(|reset| {
            time(reset, "expire_time")
                .as_deref()
                .and_then(parse_rfc3339_ms)
                .unwrap_or(i64::MAX)
        })?;
        return Some(ProviderResetCredits {
            available_count: u32::try_from(available).unwrap_or(u32::MAX),
            next_expires_at: time(next, "expire_time"),
            next_credit_id: id(next, "reset_id"),
        });
    }
    let summary = data.get("reset_credits")?;
    Some(ProviderResetCredits {
        available_count: count(summary, "available_count")
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0)?,
        next_expires_at: time(summary, "next_expires_at"),
        next_credit_id: id(summary, "next_credit_id"),
    })
}

/// What the usage command said.
#[derive(Debug, Clone, PartialEq)]
pub struct UsageReading {
    pub windows: Vec<ProviderUsageWindow>,
    pub credits: Option<ProviderCreditsSnapshot>,
    pub reset_credits: Option<ProviderResetCredits>,
}

/// Everything read from one usage answer. None when [usage_windows] finds no window.
pub fn usage_reading(output: &Value) -> Option<UsageReading> {
    Some(UsageReading {
        windows: usage_windows(output)?,
        credits: usage_credits(output),
        reset_credits: usage_reset_credits(output),
    })
}

#[cfg(test)]
mod tests;
