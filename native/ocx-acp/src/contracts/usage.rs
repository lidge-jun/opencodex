// The types of https://github.com/goat-si/goat, MIT license, commit 9f94716d7c13f57d13e60858cac709c9449e944a,
// crates/goat2-contracts/src/usage.rs, that the engine modules use.
// Left out: every other type, and the attributes that generate TypeScript and JSON schemas.
// The whole file replaces this one once goat2 has a small usage crate. Do not edit it here.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageCost {
    pub amount: serde_json::Number,
    pub currency: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTokenUsageSnapshot {
    pub used_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_processed_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cached_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reasoning_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_uses: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_threshold: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compacts_automatically: Option<bool>,
    /// Provider-reported diagnostic for this request only. Never includes free-form text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_miss_cause: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<TokenUsageCost>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageWindowKind {
    Session,
    Weekly,
    Monthly,
    Other,
}

/// One rate-limit window of an account, e.g. "Weekly".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageWindow {
    /// Stable per provider, so a sparse update merges with a full probe.
    pub id: String,
    pub kind: UsageWindowKind,
    pub label: String,
    /// When present, this limit applies only to these provider model ids.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_ids: Option<Vec<String>>,
    /// 0 to 100.
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_duration_mins: Option<u64>,
    /// The engine's own verdict; `false` wins over a full percentage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exhausted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<String>,
}

/// How far to trust a usage snapshot (absent = the last observation succeeded).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderUsageStatus {
    /// The driver's latest read failed; `windows` are the last ones the driver still holds, or
    /// empty when it holds none.
    Unavailable,
    /// The session that produced the snapshot ended without a newer report.
    Stale,
}

/// Paid credits an account can go on with once its plan limits are used up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCreditsSnapshot {
    /// The account has credits it can spend now: false once they are used up or a spend limit is reached.
    pub has_credits: bool,
    pub unlimited: bool,
    /// The provider's own decimal text, absent when it names none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<String>,
}

impl ProviderCreditsSnapshot {
    /// Whether the account can go on with credits: unlimited ones or a balance above zero.
    pub fn spendable(&self) -> bool {
        self.has_credits
            && (self.unlimited
                || self
                    .balance
                    .as_deref()
                    .and_then(|b| {
                        b.trim()
                            .trim_start_matches('$')
                            .replace(',', "")
                            .parse::<f64>()
                            .ok()
                    })
                    .is_some_and(|b| b.is_finite() && b > 0.0))
    }
}

/// Earned resets of an account's plan limits that were not redeemed yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderResetCredits {
    pub available_count: u32,
    /// When the next one expires; absent when none does or the provider gave no details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_expires_at: Option<String>,
    /// The provider's opaque id of the reset that expires next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_credit_id: Option<String>,
}

/// The latest rate limits seen for one provider instance (and account).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageSnapshot {
    pub provider_instance_id: super::ids::ProviderInstanceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub checked_at: String,
    pub windows: Vec<ProviderUsageWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<ProviderUsageStatus>,
    /// Concise, secret-free diagnostic detail (for example why `status` is `unavailable`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_detail: Option<String>,
    /// Paid credits of the account, when the provider reports them (Codex).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits: Option<Box<ProviderCreditsSnapshot>>,
    /// Earned resets of the plan limits the account can still redeem (Codex).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_credits: Option<Box<ProviderResetCredits>>,
}
