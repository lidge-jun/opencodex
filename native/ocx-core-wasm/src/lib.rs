//! Pure zero-I/O Rust core brain for OpenCodex (`ocx-core-wasm`).
//!
//! Enforces `#![forbid(unsafe_code)]` with zero OS I/O, zero network, zero wall-clock,
//! and zero randomness in the library crate. Exposes typed Rust modules alongside a
//! deterministic JSON-in / JSON-out ABI (`abi::dispatch_json`) suitable for WASI WASM
//! execution and TypeScript bridge parity.
#![forbid(unsafe_code)]

pub mod abi;
pub mod circuit_breaker;
pub mod client_patch;
pub mod cost;
pub mod credential;
mod input;
pub mod pool;
pub mod protocol;
pub mod quota;

pub use ocx_protocol;

pub use abi::{
    ABI_VERSION, AbiError, AbiResponse, calculate_usage_cost_json, circuit_breaker_admit_json,
    circuit_breaker_record_json, classify_usage_failure_json, client_patch_dotenv_json,
    client_patch_jsonc_json, client_patch_toml_json, dispatch_json, fail_over_after_429_json,
    normalize_pooled_quota_json, parse_quota_json, parse_vendor_quota_json,
    protocol_decode_sse_json, protocol_evaluate_turn_json, select_account_json,
    sum_provider_costs_json,
};
pub use circuit_breaker::{
    CircuitAdmissionDecision, CircuitAvailability, CircuitBreakerConfig, CircuitBreakerError,
    CircuitBreakerSnapshot, CircuitOutcome, CircuitState, CircuitTransitionResult,
    DEFAULT_FAILURE_THRESHOLD, DEFAULT_HALF_OPEN_MAX_PROBES, DEFAULT_OPEN_TIMEOUT_MS,
    DEFAULT_SUCCESS_THRESHOLD, PersistedCircuitBreakerSnapshot, evaluate_admission,
    peek_availability, record_outcome,
};
pub use client_patch::{
    DotenvPatchRequest, DotenvUpsert, JsonPatchRequest, JsonUpsert, PatchError, PatchErrorCode,
    PatchResult, TomlKeyPath, TomlKeyUpsert, TomlPatchRequest, TomlTableUpsert,
    missing_line_end_fingerprint, parse_dotenv, patch_dotenv, patch_dotenv_request, patch_jsonc,
    patch_jsonc_request, patch_toml, patch_toml_request,
};
pub use cost::{
    CACHE_WRITE_1H_OVER_5M, ConfirmedPriorityRelation, ContextTierName, ContextTierRule, Cost4,
    CostBreakdown, CostError, CostTokens, CostTokensU64, CreditBilling, ExtraTokenRates,
    MAX_COST_TOKENS, MAX_COST4_RATE, MAX_CREDIT_PRICE_USD, MAX_PROVIDER_CREDITS, MICRO_USD_SCALE,
    PriceEntrySource, PriceTableEntry, PromptLengthComparison, PromptLengthPricing, ProviderCost,
    SumProviderCostsRequest, SumProviderCostsResponse, UnpricedReason, UsageCostRequest,
    UsageCostResponse, UsageStatus, UsageTokenCounts, calculate_cache_hit_rate, calculate_cost,
    calculate_cost_u64, cost_tokens_within_bound, evaluate_usage_cost, finite_non_negative,
    has_non_zero_cost, is_long_context, is_measured_status, normalize_cost_tokens,
    provider_cost_total, scale_cost4, sum_provider_costs, usd_to_micro_usd, valid_cost4,
    valid_extra_rates, valid_provider_cost,
};
pub use credential::{Credential, InvalidCredential, credential_generation};
pub use pool::{
    DEFAULT_MAX_FAILOVERS, PoolAccount, PoolRequestError, PoolSelectionDecision,
    PoolSelectionRequest, SelectionReason, SelectionStrategy, SkipReason, SkippedAccount,
    fail_over_after_429, select_account,
};
pub use protocol::{
    ProtocolCommitDecisionWire, ProtocolDecodeSseRequest, ProtocolDecodeSseResponse, ProtocolError,
    ProtocolEvaluateTurnRequest, ProtocolEvaluateTurnResponse, ProtocolSealReasonWire,
    ProtocolSseRecordWire, ProtocolTurnEventInput, decode_sse_chunks, evaluate_turn_sequence,
    inspect_body_replay_veto,
};
pub use quota::{
    CODEX_CAPACITY_MAX_QUOTA_AGE_MS, MAX_JS_DATE_MS, MAX_SAFE_JS_INTEGER, ModelFamily,
    ParsedCreditsUsd, ParsedCursorPlanMetadata, ParsedQuotaWindow, ParsedUnknownBudgetWindow,
    ParsedVendorQuota, PooledAccountInput, PooledQuotaError, PooledQuotaRequest,
    PooledQuotaResponse, PooledWindowInput, PooledWindowOutput, QuotaBucket, QuotaGroup,
    QuotaPoolSource, QuotaPoolUnit, QuotaPoolWindowKind, QuotaSource, QuotaStatus, QuotaWindow,
    UnifiedAccountQuota, UsageParseError, VendorQuotaOutcomeKind, VendorQuotaParseError,
    VendorQuotaRequest, VendorQuotaResponse, VendorQuotaVendor, classify_usage_failure,
    epoch_millis, normalize_percent, normalize_pooled_quota, normalize_reset_at,
    normalize_utilization_ratio, parse_usage_output, parse_vendor_quota, percent_to_ratio,
    to_finite_number,
};
