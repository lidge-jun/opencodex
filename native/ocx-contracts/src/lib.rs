#![forbid(unsafe_code)]

pub mod emit;
pub mod engine;
pub mod error;
pub mod health;
pub mod management;
pub mod quota;
pub mod spec;
mod spec_management;
mod spec_quota;

pub const CONTRACT_SCHEMA_VERSION: u32 = 1;

pub(crate) fn deserialize_nullable_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    serde::Deserialize::deserialize(deserializer)
}

pub(crate) fn deserialize_nullable_f64<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<f64>, D::Error> {
    serde::Deserialize::deserialize(deserializer)
}

pub use emit::{GeneratedBundle, assert_no_bigint, emit_bundle};
pub use engine::{
    EngineBlocker, EngineBlockerKind, EngineIdentity, EngineKind, EngineSelection,
    EngineSelectionResponse,
};
pub use error::{
    ApiErrorDetail, ApiErrorEnvelope, ENGINE_ROUTE_UNPORTED_CODE, ENGINE_ROUTE_UNPORTED_STATUS,
    EngineRouteUnportedDetail, EngineRouteUnportedEnvelope, ManagementErrorEnvelope,
};
pub use health::{
    HealthStatus, HealthzResponse, ReadyzResponse, ReadyzStatus, SystemHealthResponse,
};
pub use management::{ComboEffort, ComboStrategy};
pub use quota::{
    AccountQuotaMode, AntigravityModelFamilyId, ClaudeExtraUsageStatus, CodexCredits,
    PassiveKeyLimitDimension, PassiveKeyLimitWindow, QuotaBucket, QuotaCreditPair, QuotaDetail,
    QuotaGroup, QuotaSource, QuotaStatus, QuotaWindowKind, QuotaWindowScope, UNIFIED_QUOTA_SCHEMA,
    UnifiedAccountQuota, UnifiedAntigravityGroup, UnifiedPassiveKeyLimit, UnifiedPassiveKeyWindow,
    UnifiedProjectionAccountQuota, UnifiedProviderQuota, UnifiedQuotaCreditsUsd,
    UnifiedQuotaSnapshot, UnifiedQuotaWindow, UnifiedQuotaWindowKind,
};
