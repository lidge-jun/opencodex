pub mod aliases;
pub mod combo;
pub mod compaction;
pub mod destination;
pub mod redirects;
pub mod registry;
pub mod resolve;
pub mod scope;

use std::fmt;
use std::marker::PhantomData;

use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};

pub use compaction::{
    route_compaction_model, route_compaction_model_with_context,
    supports_native_responses_compact_endpoint,
};
pub use registry::{
    RegistryCatalog, RegistryKeyAuthServiceTier, RegistryProvider,
    anthropic_instance_row_shape_matches, exact_registry_transport_match, has_brace_template,
    normalized_provider_endpoint, provider_codex_account_mode,
    provider_matches_registry_transport_with_static_guards, registry_catalog,
    registry_owns_transport, split_http_scheme,
};
pub use resolve::{
    RouteContext, is_bare_openai_family_model, is_denied_model, is_model_hidden,
    matching_denied_model, preview_route_model, route_model, route_model_with_context,
};
pub use scope::{
    AdmissionModelScope, ApiKeyAdmission, BudgetExclusion, CallerPolicy, KEY_BUDGET_EXCEEDED,
    KEY_BUDGET_USAGE_UNAVAILABLE, MODEL_NOT_ALLOWED_FOR_KEY, UNNAMED_DESTINATION_MODEL,
    admission_model_scope_of, destination_allowed_by_scope, enforce_admission_scope,
    intersect_admission_model_scopes, resolve_admission_model_scope,
    resolve_scoped_compaction_model, resolve_scoped_model, route_allowed_by_scope,
};

pub const OPENAI_CODEX_PROVIDER_ID: &str = "openai";
pub const OPENAI_API_PROVIDER_ID: &str = "openai-apikey";
pub const LEGACY_CHATGPT_PROVIDER_ID: &str = "chatgpt";
pub const LEGACY_OPENAI_MULTI_PROVIDER_ID: &str = "openai-multi";
pub const CODEX_FORWARD_BASE_URL: &str = "https://chatgpt.com/backend-api/codex";
pub const OPENAI_API_BASE_URL: &str = "https://api.openai.com/v1";
pub const POLICY_NAMESPACE: &str = "policy";
pub const COMBO_NAMESPACE: &str = "combo";
pub const MAIN_CODEX_ACCOUNT_ID: &str = "__main__";
pub const MAIN_CODEX_ACCOUNT_NAMESPACE_TARGET: &str = "@main";
pub const MODEL_DENIED_WIRE_TYPE: &str = "model_denied";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderedMap<V>(pub Vec<(String, V)>);

impl<V> Default for OrderedMap<V> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<V> OrderedMap<V> {
    pub fn from_entries(entries: Vec<(String, V)>) -> Self {
        let mut out = Vec::with_capacity(entries.len());
        for (key, value) in entries {
            match out.iter_mut().find(|(k, _): &&mut (String, V)| *k == key) {
                Some(existing) => existing.1 = value,
                None => out.push((key, value)),
            }
        }
        Self(out)
    }

    pub fn insert(&mut self, key: impl Into<String>, value: V) {
        let key = key.into();
        match self.0.iter_mut().find(|(k, _)| *k == key) {
            Some(existing) => existing.1 = value,
            None => self.0.push((key, value)),
        }
    }

    pub fn get(&self, key: &str) -> Option<&V> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.0.iter().any(|(k, _)| k == key)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &V)> {
        self.0.iter().map(|(k, v)| (k.as_str(), v))
    }

    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|(k, _)| k.as_str())
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl<'de, V: Deserialize<'de>> Deserialize<'de> for OrderedMap<V> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MapVisitor<V>(PhantomData<V>);
        impl<'de, V: Deserialize<'de>> Visitor<'de> for MapVisitor<V> {
            type Value = OrderedMap<V>;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entries: Vec<(String, V)> = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, V>()? {
                    match entries.iter_mut().find(|(k, _)| *k == key) {
                        Some(existing) => existing.1 = value,
                        None => entries.push((key, value)),
                    }
                }
                Ok(OrderedMap(entries))
            }
        }
        deserializer.deserialize_map(MapVisitor(PhantomData))
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum RouteModelSpec {
    Id(String),
    Entry { id: String },
}

impl RouteModelSpec {
    pub fn id(&self) -> &str {
        match self {
            Self::Id(id) => id,
            Self::Entry { id } => id,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteApiKeyPoolEntry {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub disabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteProviderConfig {
    #[serde(default)]
    pub adapter: String,
    #[serde(default, alias = "base_url")]
    pub base_url: String,
    #[serde(default, alias = "auth_mode")]
    pub auth_mode: Option<String>,
    #[serde(default, alias = "api_key")]
    pub api_key: Option<String>,
    #[serde(default)]
    pub api_key_pool: Option<Vec<RouteApiKeyPoolEntry>>,
    #[serde(default)]
    pub api_key_paused: Option<bool>,
    #[serde(default)]
    pub key_optional: Option<bool>,
    #[serde(default)]
    pub disabled: Option<bool>,
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub models: Option<Vec<RouteModelSpec>>,
    #[serde(default)]
    pub default_aliases: Option<bool>,
    #[serde(default)]
    pub model_aliases: Option<OrderedMap<String>>,
    #[serde(default)]
    pub alias_template: Option<String>,
    #[serde(default)]
    pub retain_models: Option<Vec<String>>,
    #[serde(default)]
    pub model_display_names: Option<OrderedMap<String>>,
    #[serde(default)]
    pub live_models: Option<bool>,
    #[serde(default)]
    pub allow_private_network: Option<bool>,
    #[serde(default)]
    pub codex_account_mode: Option<String>,
    #[serde(default)]
    pub google_mode: Option<String>,
    #[serde(
        default,
        rename = "anthropicOAuthInstance",
        alias = "anthropicOauthInstance"
    )]
    pub anthropic_oauth_instance: Option<String>,
    #[serde(default)]
    pub supports_native_compact_endpoint: Option<bool>,
    #[serde(default)]
    pub responses_path: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteComboTarget {
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteComboConfig {
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub native_alias: Option<bool>,
    #[serde(default)]
    pub strategy: Option<String>,
    #[serde(default)]
    pub allow_metered_targets: Option<bool>,
    #[serde(default)]
    pub targets: Vec<RouteComboTarget>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteRoutingProfileConfig {
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub candidates: Vec<RouteComboTarget>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteCustomModel {
    pub provider: String,
    pub model_id: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteApiKeyEntry {
    pub id: String,
    #[serde(default)]
    pub allowed_providers: Option<Vec<String>>,
    #[serde(default)]
    pub allowed_models: Option<Vec<String>>,
    #[serde(default)]
    pub allow_metered_combo_targets: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteConfig {
    #[serde(default, alias = "default_provider")]
    pub default_provider: String,
    #[serde(default)]
    pub default_model_aliases: Option<bool>,
    #[serde(default)]
    pub providers: OrderedMap<RouteProviderConfig>,
    #[serde(default)]
    pub combos: OrderedMap<RouteComboConfig>,
    #[serde(default)]
    pub routing_profiles: OrderedMap<RouteRoutingProfileConfig>,
    #[serde(default)]
    pub codex_account_namespaces: OrderedMap<String>,
    #[serde(default)]
    pub custom_models: Vec<RouteCustomModel>,
    #[serde(default)]
    pub blocked_model_redirects: OrderedMap<String>,
    #[serde(default)]
    pub denied_models: Vec<String>,
    #[serde(default)]
    pub disabled_models: Vec<String>,
    #[serde(default)]
    pub api_keys: Vec<RouteApiKeyEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum RouteKind {
    #[serde(rename = "explicit-account")]
    ExplicitAccount,
    #[serde(rename = "explicit-provider")]
    ExplicitProvider,
    #[serde(rename = "native")]
    Native,
    #[serde(rename = "combo")]
    Combo,
    #[serde(rename = "policy")]
    Policy,
    #[serde(rename = "default-provider")]
    DefaultProvider,
}

impl RouteKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ExplicitAccount => "explicit-account",
            Self::ExplicitProvider => "explicit-provider",
            Self::Native => "native",
            Self::Combo => "combo",
            Self::Policy => "policy",
            Self::DefaultProvider => "default-provider",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum RefusalReason {
    #[serde(rename = "lab-routing-profile")]
    LabRoutingProfile,
    #[serde(rename = "unknown-routing-policy")]
    UnknownRoutingPolicy,
    #[serde(rename = "model-denied")]
    ModelDenied,
    #[serde(rename = "model-not-allowed-for-key")]
    ModelNotAllowedForKey,
    #[serde(rename = "key-budget-exceeded")]
    KeyBudgetExceeded,
    #[serde(rename = "key-budget-usage-unavailable")]
    KeyBudgetUsageUnavailable,
    #[serde(rename = "anthropic-secondary-instance-unavailable")]
    AnthropicSecondaryInstanceUnavailable,
    #[serde(rename = "no-enabled-openai-provider")]
    NoEnabledOpenAiProvider,
    #[serde(rename = "invalid-account-namespace-model")]
    InvalidAccountNamespaceModel,
    #[serde(rename = "provider-disabled")]
    ProviderDisabled,
    #[serde(rename = "default-provider-disabled")]
    DefaultProviderDisabled,
    #[serde(rename = "no-provider-configured")]
    NoProviderConfigured,
    #[serde(rename = "ambiguous-provider-alias")]
    AmbiguousProviderAlias,
    #[serde(rename = "ambiguous-model-alias")]
    AmbiguousModelAlias,
    #[serde(rename = "ambiguous-model-id")]
    AmbiguousModelId,
    #[serde(rename = "unknown-combo")]
    UnknownCombo,
    #[serde(rename = "no-available-combo-targets")]
    NoAvailableComboTargets,
    #[serde(rename = "combo-target-provider-missing")]
    ComboTargetProviderMissing,
    #[serde(rename = "blocked-model-redirect-cycle")]
    RedirectCycle,
    #[serde(rename = "blocked-model-redirect-max-depth")]
    RedirectMaxDepth,
    #[serde(rename = "blocked-model-redirect-pinned-account")]
    RedirectPinnedAccountEscape,
    #[serde(rename = "vertex-forward-unsupported")]
    VertexForwardUnsupported,
    #[serde(rename = "invalid-base-url")]
    InvalidBaseUrl,
    #[serde(rename = "destination-blocked")]
    DestinationBlocked,
}

impl RefusalReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LabRoutingProfile => "lab-routing-profile",
            Self::UnknownRoutingPolicy => "unknown-routing-policy",
            Self::ModelDenied => "model-denied",
            Self::ModelNotAllowedForKey => "model-not-allowed-for-key",
            Self::KeyBudgetExceeded => "key-budget-exceeded",
            Self::KeyBudgetUsageUnavailable => "key-budget-usage-unavailable",
            Self::AnthropicSecondaryInstanceUnavailable => {
                "anthropic-secondary-instance-unavailable"
            }
            Self::NoEnabledOpenAiProvider => "no-enabled-openai-provider",
            Self::InvalidAccountNamespaceModel => "invalid-account-namespace-model",
            Self::ProviderDisabled => "provider-disabled",
            Self::DefaultProviderDisabled => "default-provider-disabled",
            Self::NoProviderConfigured => "no-provider-configured",
            Self::AmbiguousProviderAlias => "ambiguous-provider-alias",
            Self::AmbiguousModelAlias => "ambiguous-model-alias",
            Self::AmbiguousModelId => "ambiguous-model-id",
            Self::UnknownCombo => "unknown-combo",
            Self::NoAvailableComboTargets => "no-available-combo-targets",
            Self::ComboTargetProviderMissing => "combo-target-provider-missing",
            Self::RedirectCycle => "blocked-model-redirect-cycle",
            Self::RedirectMaxDepth => "blocked-model-redirect-max-depth",
            Self::RedirectPinnedAccountEscape => "blocked-model-redirect-pinned-account",
            Self::VertexForwardUnsupported => "vertex-forward-unsupported",
            Self::InvalidBaseUrl => "invalid-base-url",
            Self::DestinationBlocked => "destination-blocked",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RouteRefusalDetails {
    pub resets_at_secs: Option<i64>,
    pub denied_provider: Option<String>,
    pub denied_model: Option<String>,
    pub policy_entry: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteRefusal {
    pub reason: RefusalReason,
    pub status_code: u16,
    pub wire_type: &'static str,
    pub wire_code: Option<&'static str>,
    pub requested_model: String,
    pub message: String,
    pub details: Option<Box<RouteRefusalDetails>>,
}

impl RouteRefusal {
    pub fn simple(
        reason: RefusalReason,
        status_code: u16,
        wire_type: &'static str,
        requested_model: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            reason,
            status_code,
            wire_type,
            wire_code: None,
            requested_model: requested_model.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: RouteRefusalDetails) -> Self {
        self.details = Some(Box::new(details));
        self
    }

    pub fn with_wire_code(mut self, wire_code: Option<&'static str>) -> Self {
        self.wire_code = wire_code;
        self
    }

    pub fn resets_at_secs(&self) -> Option<i64> {
        self.details.as_ref().and_then(|d| d.resets_at_secs)
    }

    pub fn denied_provider(&self) -> Option<&str> {
        self.details
            .as_ref()
            .and_then(|d| d.denied_provider.as_deref())
    }

    pub fn denied_model(&self) -> Option<&str> {
        self.details
            .as_ref()
            .and_then(|d| d.denied_model.as_deref())
    }

    pub fn policy_entry(&self) -> Option<&str> {
        self.details
            .as_ref()
            .and_then(|d| d.policy_entry.as_deref())
    }

    pub fn is_blocked_policy(&self) -> bool {
        matches!(
            self.reason,
            RefusalReason::LabRoutingProfile | RefusalReason::UnknownRoutingPolicy
        )
    }

    pub fn wire_error_body(&self) -> serde_json::Value {
        let mut err = serde_json::Map::new();
        err.insert("type".to_owned(), serde_json::json!(self.wire_type));
        err.insert("message".to_owned(), serde_json::json!(self.message));
        if matches!(
            self.reason,
            RefusalReason::ModelDenied
                | RefusalReason::ModelNotAllowedForKey
                | RefusalReason::KeyBudgetExceeded
                | RefusalReason::KeyBudgetUsageUnavailable
        ) {
            err.insert("model".to_owned(), serde_json::json!(self.requested_model));
        }
        if let Some(code) = self.wire_code {
            err.insert("code".to_owned(), serde_json::json!(code));
        }
        if let Some(resets_at) = self.resets_at_secs() {
            err.insert("resets_at".to_owned(), serde_json::json!(resets_at));
        }
        serde_json::json!({ "error": err })
    }
}

impl fmt::Display for RouteRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for RouteRefusal {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteDecision {
    pub provider_id: String,
    pub actual_model: String,
    pub route_kind: RouteKind,
    pub route_reason: String,
    pub effective_adapter: String,
    pub effective_base_url: String,
    pub effective_auth_mode: Option<String>,
    pub effective_google_mode: Option<String>,
    pub codex_account_mode: Option<String>,
    pub codex_account_id: Option<String>,
    pub codex_account_namespace: Option<String>,
    pub combo_id: Option<String>,
    pub credential_domain_rewrite: bool,
    pub hidden_in_catalog: bool,
}
