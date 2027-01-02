//! Pure zero-I/O quota types, official usage output parser, and failure classifier.
//!
//! The imported crate goat2-usage reads the buckets and their times. This module keeps what is
//! OpenCodex's own: the groups, the wire format and the error codes.
//!
//! Wire format matches `native/ocx-acp` (`camelCase` struct fields, `snake_case` enums,
//! Unix epoch millisecond timestamps, absent optional fields omitted) while adding
//! finite-float normalization (`-0.0 -> 0.0`) and JS safe-integer checks for exact
//! Rust <-> TypeScript parity.

use std::collections::BTreeSet;

use goat2_usage::time::parse_rfc3339_ms;
use goat2_usage::usage::UsageWindowKind;
use goat2_usage::usage_antigravity::usage_windows;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// JavaScript `Number.MAX_SAFE_INTEGER` (`2^53 - 1`).
pub const MAX_SAFE_JS_INTEGER: u64 = 9_007_199_254_740_991;

/// Longest group name or bucket id accepted from usage output.
const MAX_LABEL_CHARS: usize = 100;

const NOT_ELIGIBLE_MARKERS: &[&str] = &["eligibility check failed"];
const NEEDS_LOGIN_MARKERS: &[&str] = &[
    "please sign in",
    "authentication required",
    "authentication failed",
    "not logged into antigravity",
];

/// Outcome of a quota check for one account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaStatus {
    Ok,
    NeedsLogin,
    NotEligible,
    Unavailable,
    Error,
}

/// Official command or endpoint whose output produced the quota snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaSource {
    AgyUsageJson,
    AgyPrintUsage,
    ClaudeGetUsage,
    CodexRateLimits,
    GrokBillingCredits,
    MuseUsageRead,
}

/// Models sharing a quota limit group.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelFamily {
    Gemini,
    ClaudeGpt,
    Grok,
    Muse,
    Other,
}

impl ModelFamily {
    /// Classify a model id, group name, or bucket id.
    pub fn classify(text: &str) -> Self {
        let lower = text.to_ascii_lowercase();
        if lower.contains("gemini") {
            Self::Gemini
        } else if ["claude", "gpt", "opus", "sonnet"]
            .iter()
            .any(|name| lower.contains(name))
        {
            Self::ClaudeGpt
        } else {
            lower
                .split(|c: char| !c.is_ascii_alphanumeric())
                .find_map(|word| match word {
                    "3p" => Some(Self::ClaudeGpt),
                    "grok" => Some(Self::Grok),
                    "muse" => Some(Self::Muse),
                    _ => None,
                })
                .unwrap_or(Self::Other)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaWindow {
    FiveHour,
    Weekly,
    Other,
}

/// One limit bucket of a quota group.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBucket {
    pub id: String,
    pub window: QuotaWindow,
    /// Remaining fraction from `0.0` (exhausted) to `1.0` (untouched).
    pub remaining_fraction: f64,
    /// Absent for an untouched window, which has no reset yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at_ms: Option<u64>,
}

impl QuotaBucket {
    /// A bucket from a provider that reports how many percent are used. `None` when the
    /// number is not finite. Values outside 0 to 100 are clamped.
    pub fn from_used_percent(
        id: impl Into<String>,
        window: QuotaWindow,
        used_percent: f64,
        reset_at_ms: Option<u64>,
    ) -> Option<Self> {
        used_percent.is_finite().then(|| Self {
            id: id.into(),
            window,
            remaining_fraction: normalize_fraction(
                (100.0 - used_percent.clamp(0.0, 100.0)) / 100.0,
            ),
            reset_at_ms,
        })
    }

    /// The remaining fraction at `now_ms`. A window whose reset has passed since the check
    /// counts as full.
    pub fn remaining_at(&self, now_ms: u64) -> f64 {
        if self.reset_at_ms.is_some_and(|reset| reset <= now_ms) {
            1.0
        } else {
            normalize_fraction(self.remaining_fraction)
        }
    }
}

/// Normalize a fraction into `[0.0, 1.0]` with `-0.0 -> 0.0` and non-finite -> `0.0`.
pub(crate) fn normalize_fraction(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    let clamped = value.clamp(0.0, 1.0);
    if clamped == 0.0 { 0.0 } else { clamped }
}

/// The limits one model family shares.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaGroup {
    pub family: ModelFamily,
    pub name: String,
    /// Limits worth showing that do not decide whether the account can be used, such as the
    /// weekly limit of a single model or a spending cap beside the plan. Account selection
    /// ignores them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub informational: bool,
    pub buckets: Vec<QuotaBucket>,
}

/// Account-level refusal from the provider regardless of individual bucket readings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRefusal {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_ms: Option<u64>,
}

/// Provider-neutral quota snapshot of one account at `checked_at_ms`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedAccountQuota {
    pub provider: String,
    pub status: QuotaStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<QuotaSource>,
    pub checked_at_ms: u64,
    pub groups: Vec<QuotaGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused: Option<AccountRefusal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// The reading is old or a newer attempt failed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stale: bool,
}

impl UnifiedAccountQuota {
    /// The account-level refusal that still applies at `now_ms`.
    pub fn refusal_at(&self, now_ms: u64) -> Option<AccountRefusal> {
        self.refused
            .filter(|refused| refused.until_ms.is_none_or(|until| until > now_ms))
    }

    /// The buckets that limit `family`, optionally narrowed to one window. Informational groups
    /// are left out.
    pub fn buckets_for(
        &self,
        family: ModelFamily,
        window: Option<QuotaWindow>,
    ) -> impl Iterator<Item = &QuotaBucket> {
        self.groups
            .iter()
            .filter(move |group| group.family == family && !group.informational)
            .flat_map(|group| &group.buckets)
            .filter(move |bucket| window.is_none_or(|wanted| bucket.window == wanted))
    }

    /// The buckets limiting `family`, optionally narrowed to one `window`, that still say something at
    /// `now_ms`. When several groups share the family, a later one adds only the windows that no earlier one
    /// has, because the live parser merges them that way. A window past its reset has refilled since the
    /// reading, and an old reading without a reset time proves nothing.
    pub fn current_buckets(
        &self,
        family: ModelFamily,
        window: Option<QuotaWindow>,
        now_ms: u64,
    ) -> impl Iterator<Item = &QuotaBucket> {
        let mut seen = (false, false);
        self.groups
            .iter()
            .filter(move |group| group.family == family && !group.informational)
            .flat_map(move |group| {
                let earlier = seen;
                let has = |wanted| group.buckets.iter().any(|bucket| bucket.window == wanted);
                seen.0 |= has(QuotaWindow::FiveHour);
                seen.1 |= has(QuotaWindow::Weekly);
                group
                    .buckets
                    .iter()
                    .filter(move |bucket| match bucket.window {
                        QuotaWindow::FiveHour => !earlier.0,
                        QuotaWindow::Weekly => !earlier.1,
                        QuotaWindow::Other => true,
                    })
            })
            .filter(move |bucket| window.is_none_or(|wanted| bucket.window == wanted))
            .filter(move |bucket| match bucket.reset_at_ms {
                Some(reset) => reset > now_ms,
                None => !self.stale,
            })
    }
}

/// Why CLI usage output holds no valid quota groups.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageParseError {
    NotUsage,
    ModelTurn,
    NoBuckets,
}

impl std::fmt::Display for UsageParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::NotUsage => "output is not a valid usage JSON response",
            Self::ModelTurn => "output came from a model turn rather than a usage command",
            Self::NoBuckets => "usage response contained no readable quota buckets",
        })
    }
}

impl std::error::Error for UsageParseError {}

/// Parse stdout of an official usage command named by `source`.
pub fn parse_usage_output(
    stdout: &str,
    source: QuotaSource,
) -> Result<Vec<QuotaGroup>, UsageParseError> {
    if !matches!(
        source,
        QuotaSource::AgyUsageJson | QuotaSource::AgyPrintUsage
    ) {
        return Err(UsageParseError::NotUsage);
    }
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
    let parsed: Vec<QuotaGroup> = groups.iter().filter_map(parse_group).collect();
    if parsed.is_empty() {
        return Err(UsageParseError::NoBuckets);
    }
    Ok(parsed)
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

/// Read one bucket with goat2-usage.
///
/// Each bucket goes in as an answer of its own. goat2-usage returns one list for all groups, in which a
/// later bucket replaces an earlier one with the same id, while here the first one of a group stays.
fn parse_bucket(bucket: &Value) -> Option<QuotaBucket> {
    // goat2-usage falls back to counts when there is no fraction. Such a bucket is not readable here.
    let remaining = bucket.get("remaining_fraction")?;
    let remaining_fraction = normalize_fraction(remaining.as_f64()?);
    let id = label(bucket, "id").or_else(|| label(bucket, "window"))?;
    let reset_time = bucket
        .get("reset_time")
        .and_then(Value::as_str)
        .filter(|text| is_utc_to_the_second(text));
    let answer = json!({
        "status": "SUCCESS",
        "num_turns": 0,
        "command": { "name": "usage", "data": { "groups": [{ "buckets": [{
            "id": id,
            // The whole text, because cutting it could leave a known window and spaces to trim.
            "window": bucket.get("window"),
            "remaining_fraction": remaining,
            "reset_time": reset_time,
        }] }] } },
    });
    let window = usage_windows(&answer)?.pop()?;
    Some(QuotaBucket {
        // Not the id of the window, which goat2-usage trims again after the cut to MAX_LABEL_CHARS.
        id,
        window: match window.kind {
            UsageWindowKind::Session => QuotaWindow::FiveHour,
            UsageWindowKind::Weekly => QuotaWindow::Weekly,
            _ => QuotaWindow::Other,
        },
        // Not taken from the used percentage, because the way back does not give the same double.
        remaining_fraction,
        // An untouched window reports the epoch, which goat2-usage reads as no reset. A four-digit
        // year stays far below MAX_SAFE_JS_INTEGER.
        reset_at_ms: window
            .resets_at
            .as_deref()
            .and_then(parse_rfc3339_ms)
            .and_then(|ms| u64::try_from(ms).ok()),
    })
}

/// Whether a time has the shape of `YYYY-MM-DDTHH:MM:SS[.fraction]Z`.
///
/// goat2-usage checks the digits and the calendar, but it also reads offsets, lowercase letters, a missing
/// second, hour 24 and second 60. The wire contract and its TypeScript copy take those as no reset.
fn is_utc_to_the_second(text: &str) -> bool {
    let time = text.trim().as_bytes();
    time.len() >= "YYYY-MM-DDTHH:MM:SSZ".len()
        && time[10] == b'T'
        && time[16] == b':'
        && time.ends_with(b"Z")
        && &time[11..13] != b"24"
        && &time[17..19] != b"60"
}

fn label(value: &Value, key: &str) -> Option<String> {
    let text = value.get(key)?.as_str()?.trim();
    (!text.is_empty()).then(|| text.chars().take(MAX_LABEL_CHARS).collect())
}

/// Classify failed usage command output into a privacy-safe [`QuotaStatus`].
pub fn classify_usage_failure(stdout: &str, stderr: &str) -> QuotaStatus {
    let text = format!("{stderr}\n{stdout}")
        .to_ascii_lowercase()
        .replace("proxy authentication", "");
    let mentions = |markers: &[&str]| markers.iter().any(|marker| text.contains(marker));
    if mentions(NOT_ELIGIBLE_MARKERS) {
        QuotaStatus::NotEligible
    } else if mentions(NEEDS_LOGIN_MARKERS) {
        QuotaStatus::NeedsLogin
    } else {
        QuotaStatus::Error
    }
}
