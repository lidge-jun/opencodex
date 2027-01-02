use serde::{Deserialize, Serialize};

use crate::deserialize_nullable_f64;

pub const UNIFIED_QUOTA_SCHEMA: &str = "ocx.unified-quotas/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QuotaSource {
    AgyCli,
    ClaudeAgentSdk,
    CodexAppServer,
    GrokAcp,
    Muse,
    Oauth,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaStatus {
    Ok,
    NeedsLogin,
    NotEligible,
    Unavailable,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaDetail {
    CliMissing,
    CliOutdated,
    PollingOff,
    Checking,
    ProbeFailed,
    InvalidOutput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum QuotaWindowKind {
    #[serde(rename = "5h")]
    FiveHour,
    #[serde(rename = "daily")]
    Daily,
    #[serde(rename = "weekly")]
    Weekly,
    #[serde(rename = "monthly")]
    Monthly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnifiedQuotaWindowKind {
    FiveHour,
    Weekly,
    Monthly,
    Credits,
    ModelFamily,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AntigravityModelFamilyId {
    Gemini,
    ClaudeGpt,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountQuotaMode {
    Probe,
    Passive,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeExtraUsageStatus {
    Enabled,
    Disabled,
    Exhausted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaWindowScope {
    Model,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PassiveKeyLimitDimension {
    Requests,
    Tokens,
    InputTokens,
    OutputTokens,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PassiveKeyLimitWindow {
    Minute,
    Day,
    Month,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuotaBucket {
    pub id: String,
    pub window: QuotaWindowKind,
    pub remaining_fraction: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuotaGroup {
    pub id: String,
    pub name: String,
    pub buckets: Vec<QuotaBucket>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnifiedAccountQuota {
    pub provider: String,
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_label: Option<String>,
    pub source: QuotaSource,
    pub status: QuotaStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<QuotaDetail>,
    pub groups: Vec<QuotaGroup>,
    #[serde(deserialize_with = "deserialize_nullable_f64")]
    pub updated_at: Option<f64>,
    #[serde(deserialize_with = "deserialize_nullable_f64")]
    pub checked_at: Option<f64>,
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodexCredits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_credits: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlimited: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overage_limit_reached: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approx_local_messages: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approx_cloud_messages: Option<[f64; 2]>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuotaCreditPair {
    pub used: f64,
    pub limit: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnifiedQuotaCreditsUsd {
    pub used: f64,
    pub limit: f64,
    pub remaining: f64,
    pub percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlimited: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnifiedQuotaWindow {
    pub id: String,
    pub kind: UnifiedQuotaWindowKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<QuotaWindowScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_allowance_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_in_effect: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unknown_budget: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<AntigravityModelFamilyId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit_pair: Option<QuotaCreditPair>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnifiedAntigravityGroup {
    pub id: AntigravityModelFamilyId,
    pub label: String,
    pub windows: Vec<UnifiedQuotaWindow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnifiedPassiveKeyWindow {
    pub dimension: PassiveKeyLimitDimension,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<PassiveKeyLimitWindow>,
    pub observed_at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<f64>,
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnifiedPassiveKeyLimit {
    pub provider: String,
    pub key_id: String,
    pub model: String,
    pub windows: Vec<UnifiedPassiveKeyWindow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedProjectionAccountQuota {
    pub account_id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    pub active: bool,
    pub paused: bool,
    pub needs_reauth: bool,
    pub quota_mode: AccountQuotaMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_unavailable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_failure: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_unknown_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_read_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<f64>,
    pub windows: Vec<UnifiedQuotaWindow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedProviderQuota {
    pub provider: String,
    pub label: String,
    pub adapter: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub observed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<f64>,
    pub windows: Vec<UnifiedQuotaWindow>,
    pub accounts: Vec<UnifiedProjectionAccountQuota>,
    pub passive_key_limits: Vec<UnifiedPassiveKeyLimit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits_usd: Option<UnifiedQuotaCreditsUsd>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_extra_usage: Option<ClaudeExtraUsageStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedQuotaSnapshot {
    pub schema: String,
    pub generated_at: f64,
    pub providers: Vec<UnifiedProviderQuota>,
    pub passive_key_limits: Vec<UnifiedPassiveKeyLimit>,
}
