#![forbid(unsafe_code)]

pub mod emit;
pub mod engine;
pub mod error;
pub mod health;
pub mod spec;

pub const CONTRACT_SCHEMA_VERSION: u32 = 1;

pub(crate) fn deserialize_nullable_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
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
