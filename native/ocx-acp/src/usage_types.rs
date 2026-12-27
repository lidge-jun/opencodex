//! Provider-neutral account quota types and their JSON wire format.
//!
//! Field names are camelCase, enum values are snake_case strings, timestamps are Unix
//! epoch milliseconds, and absent optional fields are omitted. The equivalent TypeScript:
//!
//! ```ts
//! interface UnifiedAccountQuota {
//!   provider: string;                 // "antigravity"
//!   status: "ok" | "needs_login" | "not_eligible" | "unavailable" | "error";
//!   source?: "agy_usage_json" | "agy_print_usage"; // the command that answered
//!   checkedAtMs: number;
//!   groups: QuotaGroup[];             // empty unless status is "ok"
//!   detail?: string;                  // fixed text, never provider output
//! }
//! interface QuotaGroup {
//!   family: "gemini" | "claude_gpt" | "other";
//!   name: string;
//!   buckets: QuotaBucket[];
//! }
//! interface QuotaBucket {
//!   id: string;
//!   window: "five_hour" | "weekly" | "other";
//!   remainingFraction: number;        // 0 (exhausted) to 1 (untouched)
//!   resetAtMs?: number;
//! }
//! ```

use serde::{Deserialize, Serialize};

/// Outcome of a quota check for one account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaStatus {
    /// The provider answered and `groups` holds its limits.
    Ok,
    /// The account has no usable sign-in.
    NeedsLogin,
    /// The account is signed in but may not use the provider.
    NotEligible,
    /// The check could not run or finish: no CLI, an old CLI, or a timeout.
    Unavailable,
    /// The CLI ran but failed or printed something other than a usage answer.
    Error,
}

/// The official command whose answer the quota came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaSource {
    /// `agy usage --json`
    AgyUsageJson,
    /// `agy -p /usage --output-format json`
    AgyPrintUsage,
}

/// Models that share one set of limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelFamily {
    Gemini,
    ClaudeGpt,
    Other,
}

impl ModelFamily {
    /// Classify a model id, group name, or bucket id.
    pub fn classify(text: &str) -> Self {
        let text = text.to_ascii_lowercase();
        if text.contains("gemini") {
            Self::Gemini
        } else if ["claude", "gpt", "opus", "sonnet"]
            .iter()
            .any(|name| text.contains(name))
            || text
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|word| word == "3p")
        {
            Self::ClaudeGpt
        } else {
            Self::Other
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

/// One limit of a group.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBucket {
    pub id: String,
    pub window: QuotaWindow,
    /// 0 (exhausted) to 1 (untouched).
    pub remaining_fraction: f64,
    /// Absent for an untouched window, which has no reset yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at_ms: Option<u64>,
}

impl QuotaBucket {
    /// The remaining fraction at `now_ms`. A window whose reset has passed since the check
    /// counts as full.
    pub fn remaining_at(&self, now_ms: u64) -> f64 {
        if self.reset_at_ms.is_some_and(|reset| reset <= now_ms) {
            1.0
        } else {
            self.remaining_fraction.clamp(0.0, 1.0)
        }
    }
}

/// The limits one model family shares.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaGroup {
    pub family: ModelFamily,
    pub name: String,
    pub buckets: Vec<QuotaBucket>,
}

/// The quota of one provider account at `checked_at_ms`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedAccountQuota {
    pub provider: String,
    pub status: QuotaStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<QuotaSource>,
    pub checked_at_ms: u64,
    pub groups: Vec<QuotaGroup>,
    /// Why the status is not `ok`, as fixed text safe to show and log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl UnifiedAccountQuota {
    /// The buckets that limit `family`, optionally narrowed to one window.
    pub fn buckets_for(
        &self,
        family: ModelFamily,
        window: Option<QuotaWindow>,
    ) -> impl Iterator<Item = &QuotaBucket> {
        self.groups
            .iter()
            .filter(move |group| group.family == family)
            .flat_map(|group| &group.buckets)
            .filter(move |bucket| window.is_none_or(|wanted| bucket.window == wanted))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bucket(remaining_fraction: f64, reset_at_ms: Option<u64>) -> QuotaBucket {
        QuotaBucket {
            id: "gemini-5h".to_string(),
            window: QuotaWindow::FiveHour,
            remaining_fraction,
            reset_at_ms,
        }
    }

    #[test]
    fn wire_format_is_stable_and_round_trips() {
        let quota = UnifiedAccountQuota {
            provider: "antigravity".to_string(),
            status: QuotaStatus::Ok,
            source: Some(QuotaSource::AgyUsageJson),
            checked_at_ms: 1_796_000_000_000,
            groups: vec![QuotaGroup {
                family: ModelFamily::ClaudeGpt,
                name: "Claude and GPT models".to_string(),
                buckets: vec![bucket(0.25, Some(1_796_000_100_000)), bucket(1.0, None)],
            }],
            detail: None,
        };
        let wire = json!({
            "provider": "antigravity",
            "status": "ok",
            "source": "agy_usage_json",
            "checkedAtMs": 1_796_000_000_000_u64,
            "groups": [{
                "family": "claude_gpt",
                "name": "Claude and GPT models",
                "buckets": [
                    { "id": "gemini-5h", "window": "five_hour", "remainingFraction": 0.25,
                      "resetAtMs": 1_796_000_100_000_u64 },
                    { "id": "gemini-5h", "window": "five_hour", "remainingFraction": 1.0 }
                ]
            }]
        });
        assert_eq!(serde_json::to_value(&quota).unwrap(), wire);
        assert_eq!(
            serde_json::from_value::<UnifiedAccountQuota>(wire).unwrap(),
            quota
        );
    }

    #[test]
    fn enum_values_match_the_documented_strings() {
        for (status, text) in [
            (QuotaStatus::Ok, "ok"),
            (QuotaStatus::NeedsLogin, "needs_login"),
            (QuotaStatus::NotEligible, "not_eligible"),
            (QuotaStatus::Unavailable, "unavailable"),
            (QuotaStatus::Error, "error"),
        ] {
            assert_eq!(serde_json::to_value(status).unwrap(), json!(text));
        }
        assert_eq!(
            serde_json::to_value(QuotaSource::AgyPrintUsage).unwrap(),
            json!("agy_print_usage")
        );
        assert_eq!(
            serde_json::to_value(QuotaWindow::Weekly).unwrap(),
            json!("weekly")
        );
    }

    #[test]
    fn families_are_classified_from_names_and_ids() {
        for (text, family) in [
            ("Gemini Models", ModelFamily::Gemini),
            ("gemini-4-argon", ModelFamily::Gemini),
            ("Claude and GPT models", ModelFamily::ClaudeGpt),
            ("3p-weekly", ModelFamily::ClaudeGpt),
            ("claude-sonnet-4", ModelFamily::ClaudeGpt),
            ("x3px", ModelFamily::Other),
            ("Image generation", ModelFamily::Other),
        ] {
            assert_eq!(ModelFamily::classify(text), family, "{text}");
        }
    }

    #[test]
    fn a_passed_reset_refills_the_bucket() {
        let used = bucket(0.0, Some(1_000));
        assert_eq!(used.remaining_at(999), 0.0);
        assert_eq!(used.remaining_at(1_000), 1.0);
        assert_eq!(bucket(0.0, None).remaining_at(u64::MAX), 0.0);
        assert_eq!(bucket(7.0, None).remaining_at(0), 1.0);
    }
}
