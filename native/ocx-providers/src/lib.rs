//! Layer-2 provider definition, policy resolution, OpenAI-Chat quirks,
//! destination-specific rules, and pure transport policies.
//!
//! Zero network I/O, zero `serde_json`, zero `unsafe` code.
#![forbid(unsafe_code)]

pub mod capability;
pub mod definition;
mod definition_parse;
pub mod destination;
pub mod ordered_map;
pub mod quirks;
pub mod resolve;
mod resolve_json;
pub mod resolve_merge;
mod resolve_model;
pub mod resolve_reasoning;
pub mod state;
pub mod transport;

pub use capability::{
    CapabilityMap, KNOWN_REGISTRY_FIELDS, ProviderCapabilityError, SUPPORTED_ADAPTERS,
    is_implemented_capability, is_supported_adapter,
};
pub use definition::{
    BaseUrlChoice, DestinationAlias, InboundWire, KeyAuthServiceTier, LoadedRegistry,
    ModelCapabilities, ModelWireDefault, ProviderAuthKind, ProviderConfig, ProviderRegistryEntry,
    ResponsesTerminalRepairPolicy, load_provider_registry,
};
pub use destination::{
    CODEX_FORWARD_BASE_URL, OPENCODE_GO_BASE_URL, exact_registry_transport_match,
    is_canonical_openai_forward_provider, is_canonical_openrouter_target,
    is_opencode_go_gemini_destination, normalized_base_url, normalized_provider_endpoint,
    registry_owns_routed_transport, registry_owns_transport,
};
pub use ordered_map::OrderedMap;
pub use resolve::{
    ObservedModelLimits, ResolveModelPolicyInput, ResolvedModelPolicy,
    ResolvedPerModelStaticPolicy, ResolvedPolicyProvenance, clamp_observed_model_limits,
    resolve_model_policy,
};
pub use resolve_merge::StaticPolicySource;
pub use resolve_reasoning::ReasoningCapabilities;
pub use state::{EngineKind, EngineState, ProviderCatalog};
