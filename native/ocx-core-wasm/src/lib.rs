//! Pure zero-I/O Rust core brain for OpenCodex (`ocx-core-wasm`).
//!
//! Enforces `#![forbid(unsafe_code)]` with zero OS I/O, zero network, zero wall-clock,
//! and zero randomness in the library crate. Exposes typed Rust modules alongside a
//! deterministic JSON-in / JSON-out ABI (`abi::dispatch_json`) suitable for WASI WASM
//! execution and TypeScript bridge parity.
#![forbid(unsafe_code)]

pub mod abi;
pub mod circuit_breaker;
pub mod client_link;
mod client_link_codec;
mod client_link_items;
pub mod client_patch;
pub mod client_project;
pub mod cost;
pub mod credential;
mod input;
pub mod pool;
pub mod protocol;
pub mod quota;

pub use ocx_protocol;

pub use abi::{
    ABI_VERSION, AbiError, AbiResponse, calculate_usage_cost_json, circuit_breaker_admit_json,
    circuit_breaker_record_json, classify_usage_failure_json, client_fence_prompt_json,
    client_parse_frontmatter_json, client_parse_link_json, client_parse_mcp_json,
    client_patch_dotenv_json, client_patch_jsonc_json, client_patch_toml_json,
    client_project_mcp_json, client_validate_skill_paths_json, dispatch_json,
    fail_over_after_429_json, parse_quota_json, protocol_decode_sse_json,
    protocol_evaluate_turn_json, select_account_json, sum_provider_costs_json,
};
pub use circuit_breaker::{
    CircuitAdmissionDecision, CircuitAvailability, CircuitBreakerConfig, CircuitBreakerError,
    CircuitBreakerSnapshot, CircuitOutcome, CircuitState, CircuitTransitionResult,
    DEFAULT_FAILURE_THRESHOLD, DEFAULT_HALF_OPEN_MAX_PROBES, DEFAULT_OPEN_TIMEOUT_MS,
    DEFAULT_SUCCESS_THRESHOLD, PersistedCircuitBreakerSnapshot, evaluate_admission,
    peek_availability, record_outcome,
};
pub use client_link::{
    DEEP_LINK_PREFIX, ImportEnvelope, ImportItem, LinkError, LinkErrorCode, MAX_DECODED_BYTES,
    MAX_IMPORT_ITEMS, SkillImportSource, contains_env_expansion, parse_import_link,
};
pub use client_patch::{
    DotenvPatchRequest, DotenvUpsert, JsonPatchRequest, JsonUpsert, PatchError, PatchErrorCode,
    PatchResult, TomlKeyPath, TomlKeyUpsert, TomlPatchRequest, TomlTableUpsert,
    missing_line_end_fingerprint, parse_dotenv, patch_dotenv, patch_dotenv_request, patch_jsonc,
    patch_jsonc_request, patch_toml, patch_toml_request,
};
pub use client_project::{
    CanonicalMcpServer, FenceOperation, FenceRequest, FenceResult, McpClientId, McpConfigFormat,
    McpProjection, McpTransport, ProjectError, ProjectErrorCode, PromptFence, SkillEntryKind,
    SkillFrontmatter, SkillPathEntry, apply_prompt_fence, find_prompt_fences,
    parse_canonical_mcp_server, parse_client_mcp_entry, parse_skill_frontmatter,
    project_mcp_server, remove_prompt_fence, upsert_prompt_fence, validate_relative_path,
    validate_skill_paths,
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
    MAX_SAFE_JS_INTEGER, ModelFamily, QuotaBucket, QuotaGroup, QuotaSource, QuotaStatus,
    QuotaWindow, UnifiedAccountQuota, UsageParseError, classify_usage_failure, parse_usage_output,
};
