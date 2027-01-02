//! Pure zero-I/O wire normalization helpers shared by all vendor quota parsers.

use goat2_usage::time::{parse_rfc3339_ms, rfc3339_ms};
use serde_json::{Map, Value};

use crate::quota::agy::{MAX_SAFE_JS_INTEGER, normalize_fraction};

/// Maximum valid JavaScript Date epoch millisecond (`8.64e15`).
pub const MAX_JS_DATE_MS: f64 = 8_640_000_000_000_000.0;
const MAX_JS_DATE_MS_I64: i64 = 8_640_000_000_000_000;

/// Threshold separating Unix seconds (`<= 1e10`) from Unix milliseconds (`> 1e10`).
const EPOCH_MS_THRESHOLD: f64 = 10_000_000_000.0;

const QUOTA_EXHAUSTED_USED_PERCENT: f64 = 99.5;
const MAX_BELOW_EXHAUSTED_USED_PERCENT: f64 = 99.499_999_999_999_99;

pub(crate) fn as_object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

pub(crate) fn norm_zero(v: f64) -> f64 {
    if v == 0.0 { 0.0 } else { v }
}

/// Normalize a utilization ratio strictly into `[0.0, 1.0]` with `-0.0 -> 0.0`.
pub fn normalize_utilization_ratio(value: f64) -> Option<f64> {
    if !value.is_finite() {
        return None;
    }
    Some(normalize_fraction(value))
}

/// Convert a `[0.0, 100.0]` percentage into a `[0.0, 1.0]` utilization ratio.
pub fn percent_to_ratio(percent: f64) -> f64 {
    normalize_fraction(percent / 100.0)
}

/// Coerce JSON number or numeric string into a finite `f64`, matching JS `toFiniteNumber`.
pub fn to_finite_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64().filter(|v| v.is_finite()).map(norm_zero),
        Value::String(s) => parse_js_number(s),
        _ => None,
    }
}

/// Parse a string using JavaScript `Number(trimmed)` rules for finite numbers.
pub(crate) fn parse_js_number(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0] == b'0' {
        match bytes[1] {
            b'x' | b'X' => return parse_radix_u64(&trimmed[2..], 16),
            b'b' | b'B' => return parse_radix_u64(&trimmed[2..], 2),
            b'o' | b'O' => return parse_radix_u64(&trimmed[2..], 8),
            _ => {}
        }
    }
    if trimmed.eq_ignore_ascii_case("nan")
        || trimmed.eq_ignore_ascii_case("inf")
        || trimmed.eq_ignore_ascii_case("+inf")
        || trimmed.eq_ignore_ascii_case("-inf")
        || trimmed.eq_ignore_ascii_case("infinity")
        || trimmed.eq_ignore_ascii_case("+infinity")
        || trimmed.eq_ignore_ascii_case("-infinity")
    {
        return None;
    }
    trimmed
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .map(norm_zero)
}

fn parse_radix_u64(digits: &str, radix: u32) -> Option<f64> {
    if digits.is_empty() {
        return None;
    }
    let mut acc = 0.0_f64;
    let base = f64::from(radix);
    for ch in digits.chars() {
        let d = ch.to_digit(radix)?;
        acc = acc * base + f64::from(d);
    }
    acc.is_finite().then_some(norm_zero(acc))
}

/// Strict plain-decimal check matching Vercel AI Gateway `usdAmount`.
pub(crate) fn strict_decimal_number(value: &Value) -> Option<f64> {
    if let Value::String(s) = value
        && !is_plain_decimal(s.trim())
    {
        return None;
    }
    to_finite_number(value)
}

pub(crate) fn is_plain_decimal(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let rest = s
        .strip_prefix('+')
        .or_else(|| s.strip_prefix('-'))
        .unwrap_or(s);
    if rest.is_empty() {
        return false;
    }
    match rest.split_once('.') {
        Some((int_part, frac_part)) => {
            !int_part.is_empty()
                && !frac_part.is_empty()
                && int_part.bytes().all(|b| b.is_ascii_digit())
                && frac_part.bytes().all(|b| b.is_ascii_digit())
        }
        None => rest.bytes().all(|b| b.is_ascii_digit()),
    }
}

/// Validate a finite computed percentage and clamp into `[0.0, 100.0]`, returning `None` on NaN/Inf.
pub(crate) fn checked_percent(value: f64) -> Option<f64> {
    value.is_finite().then(|| clamp_percent(value))
}

/// Clamp a finite numeric value into `[0.0, 100.0]`, matching `normalizePercent`.
pub fn normalize_percent(value: &Value) -> Option<f64> {
    to_finite_number(value).and_then(checked_percent)
}

pub(crate) fn clamp_percent(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    norm_zero(value.clamp(0.0, 100.0))
}

/// JavaScript `Math.round`: rounds half toward `+Infinity`, normalizing `-0.0 -> 0.0`.
pub(crate) fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    if (-0.5..0.0).contains(&x) {
        return 0.0;
    }
    norm_zero((x + 0.5).floor())
}

/// Format a finite `f64` matching ECMA-262 `Number.prototype.toString()` for scientific range (`|x| >= 1e21`).
pub(crate) fn format_js_scientific(x: f64) -> String {
    let raw = format!("{x:e}");
    let Some((mantissa, exp_str)) = raw.split_once('e') else {
        return raw;
    };
    let Ok(exp) = exp_str.parse::<i32>() else {
        return raw;
    };
    if exp >= 0 {
        format!("{mantissa}e+{exp}")
    } else {
        format!("{mantissa}e{exp}")
    }
}

/// Exact ECMA-262 `Number.prototype.toFixed(2)` formatting (half away from zero on exact binary64 value).
pub(crate) fn format_js_fixed_2(x: f64) -> String {
    if !x.is_finite() {
        return "0.00".to_string();
    }
    if x.abs() >= 1e21 {
        return format_js_scientific(x);
    }
    let negative = x < 0.0;
    let abs = x.abs();
    let bits = abs.to_bits();
    let exp_bits = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    let (m, e): (u64, i32) = if exp_bits == 0 {
        (frac, -1074)
    } else {
        ((1u64 << 52) | frac, exp_bits - 1075)
    };
    let cents: u128 = if m == 0 {
        0
    } else if e >= 0 {
        (u128::from(m) * 100) << (e as u32)
    } else {
        let shift = (-e) as u32;
        if shift >= 128 {
            0
        } else {
            let num = u128::from(m) * 100;
            let half = 1u128 << (shift - 1);
            (num + half) >> shift
        }
    };
    let whole = cents / 100;
    let rem = cents % 100;
    if negative {
        format!("-{whole}.{rem:02}")
    } else {
        format!("{whole}.{rem:02}")
    }
}

/// Match `formatAfpAmount` in `src/providers/quota/volcengine.ts`.
pub(crate) fn format_afp_amount(value: f64) -> String {
    let v = norm_zero(value);
    if !v.is_finite() {
        return "0".to_string();
    }
    if v.abs() >= 1e21 {
        return format_js_scientific(v);
    }
    if v.fract() == 0.0 {
        return format!("{v:.0}");
    }
    let scaled = v * 100.0;
    if scaled.is_finite() {
        let rounded = js_round(scaled) / 100.0;
        format!("{rounded}")
    } else {
        format_js_scientific(v)
    }
}

/// Match `usedPercentFromFraction` in `src/providers/quota-unified/types.ts`.
pub(crate) fn used_percent_from_fraction(fraction: f64) -> f64 {
    let clamped = fraction.clamp(0.0, 1.0);
    let raw = (1.0 - clamped) * 100.0;
    let cleaned = (js_round(raw * 1e12) / 1e12).clamp(0.0, 100.0);
    if clamped > 0.005 && cleaned >= QUOTA_EXHAUSTED_USED_PERCENT {
        return raw.min(MAX_BELOW_EXHAUSTED_USED_PERCENT);
    }
    if clamped <= 0.005 && cleaned < QUOTA_EXHAUSTED_USED_PERCENT {
        return QUOTA_EXHAUSTED_USED_PERCENT;
    }
    norm_zero(cleaned)
}

/// Convert positive seconds or milliseconds into epoch milliseconds, matching `epochMillis`.
pub fn epoch_millis(value: f64) -> Option<u64> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    let ms = if value > EPOCH_MS_THRESHOLD {
        value
    } else {
        value * 1000.0
    };
    if !ms.is_finite() || ms <= 0.0 || ms > MAX_JS_DATE_MS {
        return None;
    }
    let truncated = ms.trunc();
    if truncated <= 0.0 || truncated > MAX_SAFE_JS_INTEGER as f64 {
        return None;
    }
    Some(truncated as u64)
}

/// Parse a reset timestamp (number, numeric string, RFC3339/ISO-8601, date-only) into epoch ms.
pub fn normalize_reset_at(value: &Value) -> Option<u64> {
    match value {
        Value::Number(n) => n.as_f64().and_then(epoch_millis),
        Value::String(raw) => normalize_reset_at_str(raw),
        _ => None,
    }
}

pub(crate) fn normalize_reset_at_str(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if is_plain_decimal(trimmed) {
        return trimmed.parse::<f64>().ok().and_then(epoch_millis);
    }
    parse_iso_timestamp_i64(trimmed)
        .filter(|&ms| ms > 0 && ms <= MAX_JS_DATE_MS_I64)
        .and_then(|ms| u64::try_from(ms).ok())
}

fn has_leap_second_or_hour_24(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() >= 19 && b[16] == b':' && &b[17..19] == b"60" {
        return true;
    }
    if b.len() >= 13 && &b[11..13] == b"24" {
        return true;
    }
    false
}

/// Deterministic ISO-8601 / date-only parser returning signed epoch ms (no numeric-string coercion,
/// no local-TZ ambiguity, rejects leap second `:60` and hour `24`, preserves epoch `<= 0`).
pub(crate) fn parse_iso_timestamp_i64(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.is_ascii() {
        return None;
    }
    let ms =
        if trimmed.len() == 10 && trimmed.as_bytes()[4] == b'-' && trimmed.as_bytes()[7] == b'-' {
            let with_time = format!("{trimmed}T00:00:00Z");
            parse_rfc3339_ms(&with_time)?
        } else {
            let mut normalized = trimmed.to_string();
            let bytes = normalized.as_bytes();
            if bytes.len() < 16 || bytes[4] != b'-' || bytes[7] != b'-' {
                return None;
            }
            if bytes[10] == b' ' {
                normalized.replace_range(10..11, "T");
            }
            let nb = normalized.as_bytes();
            if nb.len() >= 21 {
                let tail_start = nb.len() - 5;
                if matches!(nb[tail_start], b'+' | b'-')
                    && nb[tail_start + 1..].iter().all(|b| b.is_ascii_digit())
                {
                    let colon_pos = nb.len() - 2;
                    normalized.insert(colon_pos, ':');
                }
            }
            if has_leap_second_or_hour_24(&normalized) {
                return None;
            }
            parse_rfc3339_ms(&normalized)?
        };
    (-MAX_JS_DATE_MS_I64..=MAX_JS_DATE_MS_I64)
        .contains(&ms)
        .then_some(ms)
}

pub(crate) fn format_iso_ms(ms: u64) -> String {
    let text = rfc3339_ms(ms as i64);
    if let Some(dash) = text.find('-')
        && dash > 4
    {
        return format!("+{:0>6}{}", &text[..dash], &text[dash..]);
    }
    text
}

/// Exact parity with `Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, start.getUTCDate())`.
pub(crate) fn utc_add_one_month_midnight(ms: u64) -> Option<u64> {
    let days = (ms as i64).div_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let next_days = days_from_civil(next_year, next_month, 1) + (day - 1);
    let next_ms = next_days.checked_mul(86_400_000)?;
    if next_ms <= 0 || next_ms > MAX_JS_DATE_MS_I64 {
        return None;
    }
    u64::try_from(next_ms).ok()
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// First finite numeric field among `names` on a JSON object.
pub(crate) fn first_finite(obj: &Map<String, Value>, names: &[&str]) -> Option<f64> {
    for name in names {
        if let Some(val) = obj.get(*name).and_then(to_finite_number) {
            return Some(val);
        }
    }
    None
}

/// Common reset field lookup across `resetTime`, `resetAt`, `reset_time`, `reset_at`.
pub(crate) fn quota_reset_at(obj: &Map<String, Value>) -> Option<u64> {
    for key in ["resetTime", "resetAt", "reset_time", "reset_at"] {
        if let Some(v) = obj.get(key)
            && !v.is_null()
        {
            return normalize_reset_at(v);
        }
    }
    None
}
