//! Provider-neutral account quota types and their JSON wire format.
//!
//! Field names are camelCase, enum values are snake_case strings, timestamps are Unix
//! epoch milliseconds, and absent optional fields are omitted. The equivalent TypeScript:
//!
//! ```ts
//! interface UnifiedAccountQuota {
//!   provider: string;                 // "antigravity", "claude", "codex", "grok" or "muse"
//!   status: "ok" | "needs_login" | "not_eligible" | "unavailable" | "error";
//!   source?: "agy_usage_json" | "agy_print_usage" | "claude_get_usage"
//!     | "codex_rate_limits" | "grok_billing_credits" | "muse_usage_read"; // what answered
//!   checkedAtMs: number;
//!   groups: QuotaGroup[];             // empty unless status is "ok"
//!   refused?: { untilMs?: number }; // the provider refuses the whole account
//!   detail?: string;                  // fixed text, never provider output
//! }
//! interface QuotaGroup {
//!   family: "gemini" | "claude_gpt" | "grok" | "muse" | "other";
//!   name: string;
//!   informational?: true;             // shown to people, never blocks an account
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

/// The official command or endpoint whose answer the quota came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaSource {
    /// `agy usage --json`
    AgyUsageJson,
    /// `agy -p /usage --output-format json`
    AgyPrintUsage,
    /// `get_usage` control request to the Claude Code CLI
    ClaudeGetUsage,
    /// `account/rateLimits/read` of `codex app-server`
    CodexRateLimits,
    /// `GET /v1/billing?format=credits` of the Grok CLI's own service
    GrokBillingCredits,
    /// `usage/read` of `muse serve`
    MuseUsageRead,
}

/// Models that share one set of limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelFamily {
    Gemini,
    /// Claude and GPT models, also when a Claude or ChatGPT account serves them itself.
    ClaudeGpt,
    Grok,
    Muse,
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
        {
            Self::ClaudeGpt
        } else {
            text.split(|c: char| !c.is_ascii_alphanumeric())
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
            remaining_fraction: (100.0 - used_percent.clamp(0.0, 100.0)) / 100.0,
            reset_at_ms,
        })
    }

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
    /// Limits worth showing that do not decide whether the account can be used, such as the
    /// weekly limit of a single model or a spending cap beside the plan. Account selection
    /// ignores them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub informational: bool,
    pub buckets: Vec<QuotaBucket>,
}

/// The provider refuses the account, whatever its single windows say. The word is not "closed",
/// because a closed circuit means a healthy account elsewhere in the pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRefusal {
    /// Absent when the provider does not say when.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_ms: Option<u64>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused: Option<AccountRefusal>,
    /// Why the status is not `ok`, as fixed text safe to show and log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl UnifiedAccountQuota {
    /// The refusal that still applies at `now_ms`.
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
                informational: false,
                buckets: vec![bucket(0.25, Some(1_796_000_100_000)), bucket(1.0, None)],
            }],
            refused: None,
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
        for (source, text) in [
            (QuotaSource::AgyUsageJson, "agy_usage_json"),
            (QuotaSource::AgyPrintUsage, "agy_print_usage"),
            (QuotaSource::ClaudeGetUsage, "claude_get_usage"),
            (QuotaSource::CodexRateLimits, "codex_rate_limits"),
            (QuotaSource::GrokBillingCredits, "grok_billing_credits"),
            (QuotaSource::MuseUsageRead, "muse_usage_read"),
        ] {
            assert_eq!(serde_json::to_value(source).unwrap(), json!(text));
        }
        for (family, text) in [
            (ModelFamily::Gemini, "gemini"),
            (ModelFamily::ClaudeGpt, "claude_gpt"),
            (ModelFamily::Grok, "grok"),
            (ModelFamily::Muse, "muse"),
            (ModelFamily::Other, "other"),
        ] {
            assert_eq!(serde_json::to_value(family).unwrap(), json!(text));
        }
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
            ("xai/grok-4.7", ModelFamily::Grok),
            ("muse-ember-1.1", ModelFamily::Muse),
            ("museum guide", ModelFamily::Other),
            ("Image generation", ModelFamily::Other),
        ] {
            assert_eq!(ModelFamily::classify(text), family, "{text}");
        }
    }

    #[test]
    fn informational_groups_are_marked_on_the_wire_and_never_limit_a_family() {
        let group = |informational| QuotaGroup {
            family: ModelFamily::ClaudeGpt,
            name: "Claude".to_string(),
            informational,
            buckets: vec![bucket(0.0, None)],
        };
        let wire = serde_json::to_value([group(true), group(false)]).unwrap();
        assert_eq!(wire[0]["informational"], json!(true));
        assert!(wire[1].get("informational").is_none());
        let mut quota = UnifiedAccountQuota {
            provider: "claude".to_string(),
            status: QuotaStatus::Ok,
            source: None,
            checked_at_ms: 0,
            groups: vec![group(true)],
            refused: None,
            detail: None,
        };
        assert_eq!(quota.buckets_for(ModelFamily::ClaudeGpt, None).count(), 0);
        quota.groups.push(group(false));
        assert_eq!(quota.buckets_for(ModelFamily::ClaudeGpt, None).count(), 1);
    }

    #[test]
    fn used_percent_becomes_a_remaining_fraction() {
        let left = |used| {
            QuotaBucket::from_used_percent("x", QuotaWindow::Weekly, used, None)
                .map(|bucket| bucket.remaining_fraction)
        };
        assert_eq!(left(25.0), Some(0.75));
        assert_eq!(left(118.5), Some(0.0));
        assert_eq!(left(-3.0), Some(1.0));
        assert_eq!(left(f64::NAN), None);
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
