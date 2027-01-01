//! Pure parser and failure classifier for the official `agy` usage commands. No I/O.
//!
//! Both commands print one JSON object whose `command.data.groups[]` lists each model
//! family with its five-hour and weekly buckets. Anything else, above all an answer that
//! came from a model turn, is rejected.

use serde_json::Value;
use serde_json::json;

use crate::usage_types::{ModelFamily, QuotaBucket, QuotaGroup, QuotaSource, QuotaStatus};
use crate::usage_wire::quota_groups;
use goat2_usage::time::parse_rfc3339_ms;
use goat2_usage::usage_antigravity::usage_windows;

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
    let mut normalized = output;
    if source == QuotaSource::AgyUsageJson && normalized.get("num_turns").is_none() {
        normalized["num_turns"] = json!(0);
    }
    let groups = normalized
        .pointer("/command/data/groups")
        .and_then(Value::as_array)
        .ok_or(UsageParseError::NotUsage)?;
    let groups: Vec<QuotaGroup> = groups
        .iter()
        .filter_map(|group| parse_group(group, &normalized))
        .collect();
    if groups.is_empty() {
        return Err(UsageParseError::NoBuckets);
    }
    Ok(groups)
}

fn parse_group(group: &Value, output: &Value) -> Option<QuotaGroup> {
    let name = label(group, "name").unwrap_or_else(|| "Other".to_string());
    let mut seen = std::collections::BTreeSet::new();
    let buckets: Vec<QuotaBucket> = group
        .get("buckets")?
        .as_array()?
        .iter()
        .filter_map(|bucket| parse_bucket(bucket, output, &name))
        .filter(|bucket| seen.insert(bucket.id.clone()))
        .collect();
    if buckets.is_empty() {
        return None;
    }
    // A group whose name says nothing takes the family of its kept buckets.
    let family = std::iter::once(name.as_str())
        .chain(buckets.iter().map(|bucket| bucket.id.as_str()))
        .map(ModelFamily::classify)
        .find(|family| *family != ModelFamily::Other)
        .unwrap_or(ModelFamily::Other);
    Some(QuotaGroup {
        family,
        name,
        informational: false,
        buckets,
    })
}

fn parse_bucket(bucket: &Value, output: &Value, group_name: &str) -> Option<QuotaBucket> {
    let remaining_fraction = bucket.get("remaining_fraction")?.as_f64()?.clamp(0.0, 1.0);
    let raw_window = label(bucket, "window");
    let id = label(bucket, "id").or_else(|| raw_window.clone())?;
    let mut bucket = bucket.clone();
    bucket["id"] = Value::String(id);
    if let Some(reset) = bucket.get("reset_time").and_then(Value::as_str)
        && strict_reset_ms(reset).is_none()
    {
        bucket["reset_time"] = Value::Null;
    }
    let mut candidate = output.clone();
    candidate["command"]["data"]["groups"] = json!([{
        "name": group_name,
        "buckets": [bucket]
    }]);
    let window = usage_windows(&candidate)?.into_iter().next()?;
    let family = ModelFamily::classify(
        candidate["command"]["data"]["groups"][0]["name"]
            .as_str()
            .unwrap_or("Other"),
    );
    let mut groups = quota_groups(family, &[window], |_| ("usage", false));
    let mut bucket = groups.pop()?.buckets.pop()?;
    bucket.remaining_fraction = remaining_fraction;
    Some(bucket)
}

fn strict_reset_ms(text: &str) -> Option<u64> {
    let text = text.trim();
    (text.ends_with('Z') && !text.contains("T24:"))
        .then(|| parse_rfc3339_ms(text))?
        .and_then(|ms| u64::try_from(ms).ok())
        .filter(|ms| *ms > 0)
}

fn label(value: &Value, key: &str) -> Option<String> {
    let text = value.get(key)?.as_str()?.trim();
    (!text.is_empty()).then(|| text.chars().take(MAX_LABEL_CHARS).collect())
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
