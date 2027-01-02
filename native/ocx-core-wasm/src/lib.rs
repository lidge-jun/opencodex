//! Pure zero-I/O Rust core brain for OpenCodex (`ocx-core-wasm`).
//!
//! Enforces `#![forbid(unsafe_code)]` with zero OS I/O, zero network, zero wall-clock,
//! and zero randomness in the library crate. Exposes typed Rust modules alongside a
//! deterministic JSON-in / JSON-out ABI (`abi::dispatch_json`) suitable for WASI WASM
//! execution and TypeScript bridge parity.
#![forbid(unsafe_code)]

pub mod abi;
pub mod catalog;
pub mod circuit_breaker;
pub mod client_patch;
pub mod credential;
mod input;
pub mod pool;
pub mod protocol;
pub mod quota;

pub use ocx_protocol;

pub use abi::{
    ABI_VERSION, AbiError, AbiResponse, catalog_build_entries_json, catalog_derive_entry_json,
    catalog_filter_visibility_json, catalog_merge_entries_json, catalog_native_metadata_json,
    catalog_order_priority_json, catalog_resolve_effort_json, circuit_breaker_admit_json,
    circuit_breaker_record_json, classify_usage_failure_json, client_patch_dotenv_json,
    client_patch_jsonc_json, client_patch_toml_json, dispatch_json, fail_over_after_429_json,
    parse_quota_json, protocol_decode_sse_json, protocol_evaluate_turn_json, select_account_json,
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
