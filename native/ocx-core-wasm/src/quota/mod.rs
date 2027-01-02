//! Unified pure zero-I/O quota response parsers and pooled quota normalization.
//!
//! Enforces strict invariants across every parser:
//! - Utilization ratios are strictly normalized to `[0.0, 1.0]` (`-0.0 -> 0.0`, no NaN/Inf).
//! - Reset timestamps are strictly positive epoch milliseconds (`resetAtMs`).
//! - Unrecognized or malformed upstream payloads return explicit `Err(...)` — never `0%`.

mod agy;
pub mod anthropic;
pub mod cursor;
pub mod pooled;
pub mod vendors_balance;
pub mod vendors_coding;
pub mod vendors_oauth;
pub mod vendors_sub;
pub mod wire;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(crate) use agy::normalize_fraction;
pub use agy::{
    MAX_SAFE_JS_INTEGER, ModelFamily, QuotaBucket, QuotaGroup, QuotaSource, QuotaStatus,
    QuotaWindow, UnifiedAccountQuota, UsageParseError, classify_usage_failure, parse_usage_output,
};
pub use pooled::{
    CODEX_CAPACITY_MAX_QUOTA_AGE_MS, PooledAccountInput, PooledQuotaError, PooledQuotaRequest,
    PooledQuotaResponse, PooledWindowInput, PooledWindowOutput, QuotaPoolSource, QuotaPoolUnit,
    QuotaPoolWindowKind, normalize_pooled_quota,
};
pub use wire::{
    MAX_JS_DATE_MS, epoch_millis, normalize_percent, normalize_reset_at,
    normalize_utilization_ratio, percent_to_ratio, to_finite_number,
};

/// Supported vendor quota response parsers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VendorQuotaVendor {
    CursorPeriodUsage,
    CursorUsageSummary,
    CursorAuthUsage,
    AnthropicOauthUsage,
    AntigravityQuotaSummary,
    AntigravityAvailableModels,
    XaiWeeklyCredits,
    XaiLegacyBilling,
    VolcengineAfp,
    VolcengineCodingPlan,
    OllamaCloudBalance,
    OllamaCloudUsage,
    ZaiQuotaLimits,
    ZaiQuotaLegacy,
    KimiUsage,
    CommandCodeCredits,
    OpencodeGoUsage,
    ClineUsageLimits,
    MinimaxRemains,
    SyntheticQuotas,
    OpenrouterKeyInfo,
    DeepseekBalance,
    MoonshotBalance,
    VeniceBalance,
    DeepinfraChecklist,
    NeuralwattQuota,
    AbliterationCredits,
    Bf16AccountMe,
    VercelAiGatewayCredits,
    MistralBudget,
    A6apiBilling,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VendorQuotaRequest {
    pub vendor: VendorQuotaVendor,
    pub payload: Value,
    #[serde(default)]
    pub secondary_payload: Option<Value>,
    #[serde(default)]
    pub tertiary_payload: Option<Value>,
    pub now_ms: u64,
    #[serde(default)]
    pub is_china_host: bool,
    #[serde(default)]
    pub known_families_only: bool,
    #[serde(default)]
    pub include_claude_extra_usage: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VendorQuotaOutcomeKind {
    Ok,
    AuthoritativeEmpty,
    TerminalFailure,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedQuotaWindow {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_label: Option<String>,
    /// Consumed percentage in `[0.0, 100.0]`.
    pub percent: f64,
    /// Strictly normalized utilization ratio in `[0.0, 1.0]`.
    pub utilization_ratio: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_allowance_percent: Option<f64>,
}

impl ParsedQuotaWindow {
    pub fn new(label: impl Into<String>, percent: f64, reset_at_ms: Option<u64>) -> Self {
        let clamped = wire::clamp_percent(percent);
        Self {
            label: label.into(),
            display_label: None,
            percent: clamped,
            utilization_ratio: percent_to_ratio(clamped),
            reset_at_ms,
            model_id: None,
            scope: None,
            weekly_allowance_percent: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedUnknownBudgetWindow {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedCreditsUsd {
    pub used: f64,
    pub limit: f64,
    pub remaining: f64,
    pub percent: f64,
    pub utilization_ratio: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlimited: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedCursorPlanMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub included_usage_period: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub included_usage_resets_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_cycle_end_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept_legacy_plan_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_merged: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_super_grok_plan: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_team_seat: Option<bool>,
}

impl ParsedCursorPlanMetadata {
    pub(crate) fn is_empty(&self) -> bool {
        self.plan_name.is_none()
            && self.price.is_none()
            && self.included_usage_period.is_none()
            && self.included_usage_resets_at_ms.is_none()
            && self.billing_cycle_end_ms.is_none()
            && self.kept_legacy_plan_name.is_none()
            && self.is_merged.is_none()
            && self.legacy_super_grok_plan.is_none()
            && self.legacy_team_seat.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedVendorQuota {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub five_hour_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub five_hour_utilization_ratio: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub five_hour_reset_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_utilization_ratio: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_reset_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monthly_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monthly_utilization_ratio: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monthly_reset_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub custom_windows: Vec<ParsedQuotaWindow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub display_windows: Vec<ParsedQuotaWindow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unknown_budget_windows: Vec<ParsedUnknownBudgetWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits_usd: Option<ParsedCreditsUsd>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_plan: Option<ParsedCursorPlanMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_extra_usage: Option<String>,
    /// Unified normalized view of all active windows with `[0.0, 1.0]` ratios.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub windows: Vec<ParsedQuotaWindow>,
    pub updated_at_ms: u64,
}

impl ParsedVendorQuota {
    pub fn new(updated_at_ms: u64) -> Self {
        Self {
            five_hour_percent: None,
            five_hour_utilization_ratio: None,
            five_hour_reset_at_ms: None,
            weekly_percent: None,
            weekly_utilization_ratio: None,
            weekly_reset_at_ms: None,
            monthly_percent: None,
            monthly_utilization_ratio: None,
            monthly_reset_at_ms: None,
            custom_windows: Vec::new(),
            display_windows: Vec::new(),
            unknown_budget_windows: Vec::new(),
            credits_usd: None,
            plan_label: None,
            cursor_plan: None,
            claude_extra_usage: None,
            windows: Vec::new(),
            updated_at_ms,
        }
    }

    pub fn set_five_hour(&mut self, percent: f64, reset_at_ms: Option<u64>) {
        let clamped = wire::clamp_percent(percent);
        self.five_hour_percent = Some(clamped);
        self.five_hour_utilization_ratio = Some(percent_to_ratio(clamped));
        if reset_at_ms.is_some() {
            self.five_hour_reset_at_ms = reset_at_ms;
        }
    }

    pub fn set_weekly(&mut self, percent: f64, reset_at_ms: Option<u64>) {
        let clamped = wire::clamp_percent(percent);
        self.weekly_percent = Some(clamped);
        self.weekly_utilization_ratio = Some(percent_to_ratio(clamped));
        if reset_at_ms.is_some() {
            self.weekly_reset_at_ms = reset_at_ms;
        }
    }

    pub fn set_monthly(&mut self, percent: f64, reset_at_ms: Option<u64>) {
        let clamped = wire::clamp_percent(percent);
        self.monthly_percent = Some(clamped);
        self.monthly_utilization_ratio = Some(percent_to_ratio(clamped));
        if reset_at_ms.is_some() {
            self.monthly_reset_at_ms = reset_at_ms;
        }
    }

    pub fn push_custom(&mut self, window: ParsedQuotaWindow) {
        self.custom_windows.push(window);
    }

    pub fn has_rows(&self) -> bool {
        self.five_hour_percent.is_some()
            || self.weekly_percent.is_some()
            || self.monthly_percent.is_some()
            || !self.custom_windows.is_empty()
            || !self.unknown_budget_windows.is_empty()
            || self.credits_usd.is_some()
    }

    pub fn finalize_windows(&mut self) {
        let mut all = Vec::new();
        if let Some(p) = self.five_hour_percent {
            all.push(ParsedQuotaWindow::new("5h", p, self.five_hour_reset_at_ms));
        }
        if let Some(p) = self.weekly_percent {
            all.push(ParsedQuotaWindow::new("Weekly", p, self.weekly_reset_at_ms));
        }
        if let Some(p) = self.monthly_percent {
            all.push(ParsedQuotaWindow::new(
                "Monthly",
                p,
                self.monthly_reset_at_ms,
            ));
        }
        all.extend(self.custom_windows.iter().cloned());
        self.windows = all;
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorQuotaResponse {
    pub outcome: VendorQuotaOutcomeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<ParsedVendorQuota>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inference_quota: Option<ParsedVendorQuota>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reverse_engineered: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub display_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family_enumeration: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inactive_session_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retire_monthly_fallback: bool,
}

impl VendorQuotaResponse {
    pub(crate) fn ok(
        source: impl Into<String>,
        quota: ParsedVendorQuota,
        reverse_engineered: bool,
    ) -> Self {
        Self {
            outcome: VendorQuotaOutcomeKind::Ok,
            source: Some(source.into()),
            quota: Some(quota),
            inference_quota: None,
            reverse_engineered,
            display_only: false,
            family_enumeration: None,
            inactive_session_percent: None,
            retire_monthly_fallback: false,
        }
    }

    pub(crate) fn authoritative_empty() -> Self {
        Self {
            outcome: VendorQuotaOutcomeKind::AuthoritativeEmpty,
            source: None,
            quota: None,
            inference_quota: None,
            reverse_engineered: false,
            display_only: false,
            family_enumeration: None,
            inactive_session_percent: None,
            retire_monthly_fallback: false,
        }
    }

    pub(crate) fn terminal_failure() -> Self {
        Self {
            outcome: VendorQuotaOutcomeKind::TerminalFailure,
            source: None,
            quota: None,
            inference_quota: None,
            reverse_engineered: false,
            display_only: false,
            family_enumeration: None,
            inactive_session_percent: None,
            retire_monthly_fallback: false,
        }
    }
}

/// Explicit error variants returned for invalid, unknown, or unusable quota payloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VendorQuotaParseError {
    InvalidTimestamp,
    MalformedResponse,
    UnrecognizedResponse,
    NoQuotaWindows,
}

impl std::fmt::Display for VendorQuotaParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidTimestamp => "nowMs must be a safe non-negative integer",
            Self::MalformedResponse => "upstream quota payload is malformed",
            Self::UnrecognizedResponse => "upstream quota payload has an unrecognized schema",
            Self::NoQuotaWindows => "upstream quota payload contained no readable quota windows",
        })
    }
}

impl std::error::Error for VendorQuotaParseError {}

/// Dispatch one vendor quota response parse request into its pure Rust parser.
pub fn parse_vendor_quota(
    req: &VendorQuotaRequest,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    if req.now_ms > MAX_SAFE_JS_INTEGER {
        return Err(VendorQuotaParseError::InvalidTimestamp);
    }
    let secondary = req.secondary_payload.as_ref();
    let tertiary = req.tertiary_payload.as_ref();
    match req.vendor {
        VendorQuotaVendor::CursorPeriodUsage => {
            cursor::parse_cursor_period_usage(&req.payload, secondary, tertiary, req.now_ms)
        }
        VendorQuotaVendor::CursorUsageSummary => {
            cursor::parse_cursor_usage_summary(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::CursorAuthUsage => {
            cursor::parse_cursor_auth_usage(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::AnthropicOauthUsage => anthropic::parse_anthropic_oauth_usage(
            &req.payload,
            req.now_ms,
            req.include_claude_extra_usage,
        ),
        VendorQuotaVendor::AntigravityQuotaSummary => {
            vendors_oauth::parse_antigravity_quota_summary(
                &req.payload,
                req.now_ms,
                req.known_families_only,
            )
        }
        VendorQuotaVendor::AntigravityAvailableModels => {
            vendors_oauth::parse_antigravity_available_models(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::XaiWeeklyCredits => {
            vendors_oauth::parse_xai_weekly_credits(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::XaiLegacyBilling => {
            vendors_oauth::parse_xai_legacy_billing(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::VolcengineAfp => {
            vendors_sub::parse_volcengine_afp(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::VolcengineCodingPlan => {
            vendors_sub::parse_volcengine_coding_plan(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::OllamaCloudBalance => {
            vendors_sub::parse_ollama_cloud_balance(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::OllamaCloudUsage => {
            vendors_sub::parse_ollama_cloud_usage(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::ZaiQuotaLimits => {
            vendors_sub::parse_zai_quota_limits(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::ZaiQuotaLegacy => {
            vendors_sub::parse_zai_quota_legacy(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::KimiUsage => vendors_sub::parse_kimi_usage(&req.payload, req.now_ms),
        VendorQuotaVendor::CommandCodeCredits => vendors_coding::parse_command_code_credits(
            &req.payload,
            secondary,
            tertiary,
            req.now_ms,
        ),
        VendorQuotaVendor::OpencodeGoUsage => {
            vendors_coding::parse_opencode_go_usage(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::ClineUsageLimits => {
            vendors_coding::parse_cline_usage_limits(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::MinimaxRemains => {
            vendors_coding::parse_minimax_remains(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::SyntheticQuotas => {
            vendors_coding::parse_synthetic_quotas(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::OpenrouterKeyInfo => {
            vendors_balance::parse_openrouter_key_info(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::DeepseekBalance => {
            vendors_balance::parse_deepseek_balance(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::MoonshotBalance => {
            vendors_balance::parse_moonshot_balance(&req.payload, req.now_ms, req.is_china_host)
        }
        VendorQuotaVendor::VeniceBalance => {
            vendors_balance::parse_venice_balance(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::DeepinfraChecklist => {
            vendors_balance::parse_deepinfra_checklist(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::NeuralwattQuota => {
            vendors_balance::parse_neuralwatt_quota(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::AbliterationCredits => {
            vendors_balance::parse_abliteration_credits(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::Bf16AccountMe => {
            vendors_balance::parse_bf16_account_me(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::VercelAiGatewayCredits => {
            vendors_balance::parse_vercel_ai_gateway_credits(&req.payload, req.now_ms)
        }
        VendorQuotaVendor::MistralBudget => {
            vendors_balance::parse_mistral_budget(&req.payload, secondary, req.now_ms)
        }
        VendorQuotaVendor::A6apiBilling => {
            vendors_balance::parse_a6api_billing(&req.payload, secondary, req.now_ms)
        }
    }
}
