//! Pure parser and failure classifier for the official `agy` usage commands. No I/O.
//!
//! Both commands print one JSON object whose `command.data.groups[]` lists each model
//! family with its five-hour and weekly buckets. Anything else, above all an answer that
//! came from a model turn, is rejected.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::usage_types::{
    ModelFamily, QuotaBucket, QuotaGroup, QuotaSource, QuotaStatus, QuotaWindow,
};

/// Longest group name or bucket id taken from the CLI.
const MAX_LABEL_CHARS: usize = 100;

const NOT_ELIGIBLE_MARKERS: &[&str] = &["eligibility check failed"];
const NEEDS_LOGIN_MARKERS: &[&str] = &[
    "please sign in",
    "authentication required",
    "authentication failed",
    "not logged into antigravity",
];

/// Why CLI output holds no usage answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageParseError {
    /// Not a JSON object, or not a successful usage command.
    NotUsage,
    /// The CLI took the command for a prompt and ran a model turn.
    ModelTurn,
    /// A usage answer without a single readable bucket.
    NoBuckets,
}

/// Parse the stdout of the command named by `source`.
///
/// `-p /usage` must state `num_turns: 0`, because a CLI that does not know the command
/// sends it to a model. The `usage` subcommand cannot reach a model, so there the field
/// may be absent, but a present value must still be zero.
pub fn parse_usage_output(
    stdout: &str,
    source: QuotaSource,
) -> Result<Vec<QuotaGroup>, UsageParseError> {
    let output: Value =
        serde_json::from_str(stdout.trim()).map_err(|_| UsageParseError::NotUsage)?;
    match output.get("num_turns") {
        Some(turns) if turns.as_u64() == Some(0) => {}
        Some(turns) if turns.as_u64().is_some() => return Err(UsageParseError::ModelTurn),
        None if source == QuotaSource::AgyUsageJson => {}
        _ => return Err(UsageParseError::NotUsage),
    }
    if output.get("status").and_then(Value::as_str) != Some("SUCCESS")
        || output.pointer("/command/name").and_then(Value::as_str) != Some("usage")
    {
        return Err(UsageParseError::NotUsage);
    }
    let groups = output
        .pointer("/command/data/groups")
        .and_then(Value::as_array)
        .ok_or(UsageParseError::NotUsage)?;
    let groups: Vec<QuotaGroup> = groups.iter().filter_map(parse_group).collect();
    if groups.is_empty() {
        return Err(UsageParseError::NoBuckets);
    }
    Ok(groups)
}

fn parse_group(group: &Value) -> Option<QuotaGroup> {
    let mut seen = BTreeSet::new();
    let buckets: Vec<QuotaBucket> = group
        .get("buckets")?
        .as_array()?
        .iter()
        .filter_map(parse_bucket)
        .filter(|bucket| seen.insert(bucket.id.clone()))
        .collect();
    if buckets.is_empty() {
        return None;
    }
    let name = label(group, "name").unwrap_or_else(|| "Other".to_string());
    // A group whose name says nothing takes the family of its kept buckets.
    let family = std::iter::once(name.as_str())
        .chain(buckets.iter().map(|bucket| bucket.id.as_str()))
        .map(ModelFamily::classify)
        .find(|family| *family != ModelFamily::Other)
        .unwrap_or(ModelFamily::Other);
    Some(QuotaGroup {
        family,
        name,
        buckets,
    })
}

fn parse_bucket(bucket: &Value) -> Option<QuotaBucket> {
    let remaining = bucket.get("remaining_fraction")?.as_f64()?;
    let raw_window = label(bucket, "window");
    let window = match raw_window.as_deref() {
        Some("5h") => QuotaWindow::FiveHour,
        Some("weekly") => QuotaWindow::Weekly,
        _ => QuotaWindow::Other,
    };
    Some(QuotaBucket {
        id: label(bucket, "id").or(raw_window)?,
        window,
        remaining_fraction: remaining.clamp(0.0, 1.0),
        // An untouched window reports the epoch, which is not a reset.
        reset_at_ms: bucket
            .get("reset_time")
            .and_then(Value::as_str)
            .and_then(parse_utc_ms)
            .filter(|ms| *ms > 0),
    })
}

fn label(value: &Value, key: &str) -> Option<String> {
    let text = value.get(key)?.as_str()?.trim();
    (!text.is_empty()).then(|| text.chars().take(MAX_LABEL_CHARS).collect())
}

/// Parse `YYYY-MM-DDTHH:MM:SS[.fraction]Z` into epoch milliseconds. Other offsets and
/// times before 1970 are not produced by the CLI and read as absent.
fn parse_utc_ms(text: &str) -> Option<u64> {
    let (date, time) = text.trim().strip_suffix('Z')?.split_once('T')?;
    let (clock, fraction) = match time.split_once('.') {
        Some((clock, fraction)) => (clock, Some(fraction)),
        None => (time, None),
    };
    let [year, month, day] = fields(date, '-', [4, 2, 2])?;
    let [hour, minute, second] = fields(clock, ':', [2, 2, 2])?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let month_days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    if year < 1970 || day == 0 || day > month_days || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let millis = match fraction {
        None => 0,
        Some(digits) if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) => {
            format!("{digits:0<3}")[..3].parse::<u64>().ok()?
        }
        Some(_) => return None,
    };
    // Gregorian days since the epoch, counting years from March so a leap day comes last.
    let shifted_year = if month > 2 { year } else { year - 1 };
    let shifted_month = (month + 9) % 12;
    let days = 365 * shifted_year + shifted_year / 4 - shifted_year / 100
        + shifted_year / 400
        + (153 * shifted_month + 2) / 5
        + day
        - 1
        - 719_468;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis)
}

fn fields(text: &str, separator: char, widths: [usize; 3]) -> Option<[u64; 3]> {
    let mut parts = text.split(separator);
    let mut out = [0; 3];
    for (slot, width) in out.iter_mut().zip(widths) {
        let part = parts.next()?;
        if part.len() != width || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *slot = part.parse().ok()?;
    }
    parts.next().is_none().then_some(out)
}

/// Classify the output of a failed usage command. The result carries only a status, so
/// account details in the CLI's message never leave this function.
pub fn classify_usage_failure(stdout: &str, stderr: &str) -> QuotaStatus {
    // An HTTP 407 from a proxy says nothing about the account.
    let text = format!("{stderr}\n{stdout}")
        .to_ascii_lowercase()
        .replace("proxy authentication", "");
    let mentions = |markers: &[&str]| markers.iter().any(|marker| text.contains(marker));
    // An eligibility message can also ask for another sign-in, so it is checked first.
    if mentions(NOT_ELIGIBLE_MARKERS) {
        QuotaStatus::NotEligible
    } else if mentions(NEEDS_LOGIN_MARKERS) {
        QuotaStatus::NeedsLogin
    } else {
        QuotaStatus::Error
    }
}
