//! Provider registry type definitions (`ProviderRegistryEntry`, `ProviderConfig`, `ModelCapabilities`).
//! Mirrors `src/providers/registry/types.ts` and `src/types/provider.ts`.

use std::collections::BTreeMap;

use ocx_wire::{JsonObject, JsonValue};

use crate::capability::ProviderCapabilityError;
use crate::ordered_map::{OrderedMap, string_vec_to_json};

pub use crate::definition_parse::{load_provider_registry, parse_model_capabilities_map};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderAuthKind {
    Forward,
    Oauth,
    Key,
    Local,
}

impl ProviderAuthKind {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "forward" => Some(Self::Forward),
            "oauth" => Some(Self::Oauth),
            "key" => Some(Self::Key),
            "local" => Some(Self::Local),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Forward => "forward",
            Self::Oauth => "oauth",
            Self::Key => "key",
            Self::Local => "local",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InboundWire {
    Responses,
    Chat,
    Anthropic,
}

impl InboundWire {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "responses" => Some(Self::Responses),
            "chat" => Some(Self::Chat),
            "anthropic" => Some(Self::Anthropic),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::Chat => "chat",
            Self::Anthropic => "anthropic",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelWireDefault {
    Wire(String),
    Scoped {
        wire: String,
        inbound: Vec<InboundWire>,
        auth_modes: Option<Vec<ProviderAuthKind>>,
        forward_caller_service_tier: Option<bool>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponsesTerminalRepairPolicy {
    pub grace_ms: u64,
}

impl ResponsesTerminalRepairPolicy {
    pub fn to_json(&self) -> JsonValue {
        let mut obj = JsonObject::new();
        obj.set("graceMs", JsonValue::from(self.grace_ms));
        JsonValue::Object(obj)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DestinationAlias {
    pub base_url: String,
    pub adapter: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaseUrlChoice {
    pub id: String,
    pub label: String,
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct KeyAuthServiceTier {
    pub supports_service_tier: Option<bool>,
    pub model_supports_service_tier: Option<OrderedMap<bool>>,
    pub chat_service_tier: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ModelCapabilities {
    pub supports_reasoning: Option<bool>,
    pub supports_thinking_toggle: Option<bool>,
    pub supports_reasoning_effort: Option<bool>,
    pub default_thinking_enabled: Option<bool>,
    pub input_modalities: Option<Vec<String>>,
    pub responses_custom_tools: Option<bool>,
    pub responses_output_encrypted_content: Option<bool>,
    pub responses_web_search_content_types: Option<bool>,
    pub max_images_per_request: Option<u64>,
    pub mistral_max_images: Option<u64>,
    pub extra: OrderedMap<JsonValue>,
}

impl ModelCapabilities {
    pub fn from_json_object(obj: &JsonObject) -> Self {
        let mut caps = Self::default();
        for (k, v) in obj.iter() {
            let key = k.to_string_lossy();
            match key.as_ref() {
                "supportsReasoning" => caps.supports_reasoning = v.as_bool(),
                "supportsThinkingToggle" => caps.supports_thinking_toggle = v.as_bool(),
                "supportsReasoningEffort" => caps.supports_reasoning_effort = v.as_bool(),
                "defaultThinkingEnabled" => caps.default_thinking_enabled = v.as_bool(),
                "inputModalities" => {
                    caps.input_modalities = v.as_array().map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(str::to_owned))
                            .collect()
                    });
                }
                "responsesCustomTools" => caps.responses_custom_tools = v.as_bool(),
                "responsesOutputEncryptedContent" => {
                    caps.responses_output_encrypted_content = v.as_bool();
                }
                "responsesWebSearchContentTypes" => {
                    caps.responses_web_search_content_types = v.as_bool();
                }
                "maxImagesPerRequest" => {
                    caps.max_images_per_request = v.as_f64().and_then(nonneg_u64);
                }
                "mistralMaxImages" => {
                    caps.mistral_max_images = v.as_f64().and_then(nonneg_u64);
                }
                other => {
                    caps.extra.insert(other.to_owned(), v.clone());
                }
            }
        }
        caps
    }

    pub fn to_json(&self) -> JsonValue {
        let mut obj = JsonObject::new();
        if let Some(v) = self.supports_reasoning {
            obj.set("supportsReasoning", JsonValue::Bool(v));
        }
        if let Some(v) = self.supports_thinking_toggle {
            obj.set("supportsThinkingToggle", JsonValue::Bool(v));
        }
        if let Some(v) = self.supports_reasoning_effort {
            obj.set("supportsReasoningEffort", JsonValue::Bool(v));
        }
        if let Some(v) = self.default_thinking_enabled {
            obj.set("defaultThinkingEnabled", JsonValue::Bool(v));
        }
        if let Some(ref v) = self.input_modalities {
            obj.set("inputModalities", string_vec_to_json(v));
        }
        if let Some(v) = self.responses_custom_tools {
            obj.set("responsesCustomTools", JsonValue::Bool(v));
        }
        if let Some(v) = self.responses_output_encrypted_content {
            obj.set("responsesOutputEncryptedContent", JsonValue::Bool(v));
        }
        if let Some(v) = self.responses_web_search_content_types {
            obj.set("responsesWebSearchContentTypes", JsonValue::Bool(v));
        }
        if let Some(v) = self.max_images_per_request {
            obj.set("maxImagesPerRequest", JsonValue::from(v));
        }
        if let Some(v) = self.mistral_max_images {
            obj.set("mistralMaxImages", JsonValue::from(v));
        }
        for (k, v) in self.extra.iter() {
            obj.set(k, v.clone());
        }
        JsonValue::Object(obj)
    }

    pub fn has_response_compatibility_field(&self) -> bool {
        self.responses_output_encrypted_content.is_some()
            || self.responses_web_search_content_types.is_some()
    }

    pub fn has_legacy_capability_field(&self) -> bool {
        self.supports_reasoning.is_some()
            || self.supports_thinking_toggle.is_some()
            || self.supports_reasoning_effort.is_some()
            || self.default_thinking_enabled.is_some()
            || self.input_modalities.is_some()
            || self.responses_custom_tools.is_some()
            || self.max_images_per_request.is_some()
            || self.mistral_max_images.is_some()
            || !self.extra.is_empty()
    }

    pub fn is_legacy_row(&self) -> bool {
        !self.has_response_compatibility_field() || self.has_legacy_capability_field()
    }

    pub fn legacy_only(&self) -> Self {
        let mut copy = self.clone();
        copy.responses_output_encrypted_content = None;
        copy.responses_web_search_content_types = None;
        copy
    }

    pub fn merge_legacy_from(&mut self, other: &Self) {
        if other.supports_reasoning.is_some() {
            self.supports_reasoning = other.supports_reasoning;
        }
        if other.supports_thinking_toggle.is_some() {
            self.supports_thinking_toggle = other.supports_thinking_toggle;
        }
        if other.supports_reasoning_effort.is_some() {
            self.supports_reasoning_effort = other.supports_reasoning_effort;
        }
        if other.default_thinking_enabled.is_some() {
            self.default_thinking_enabled = other.default_thinking_enabled;
        }
        if other.input_modalities.is_some() {
            self.input_modalities = other.input_modalities.clone();
        }
        if other.responses_custom_tools.is_some() {
            self.responses_custom_tools = other.responses_custom_tools;
        }
        if other.max_images_per_request.is_some() {
            self.max_images_per_request = other.max_images_per_request;
        }
        if other.mistral_max_images.is_some() {
            self.mistral_max_images = other.mistral_max_images;
        }
        for (k, v) in other.extra.iter() {
            self.extra.insert(k.to_owned(), v.clone());
        }
    }
}

pub(crate) fn nonneg_u64(n: f64) -> Option<u64> {
    if n.is_finite() && n >= 0.0 && n.fract() == 0.0 && n <= 9_007_199_254_740_991.0 {
        Some(n as u64)
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProviderRegistryEntry {
    pub id: String,
    pub label: String,
    pub adapter: String,
    pub base_url: String,
    pub api_key_transport: Option<String>,
    pub alias: Option<String>,
    pub auth_kind: ProviderAuthKind,
    pub credential_only: Option<bool>,
    pub codex_account_mode: Option<String>,
    pub allow_key_auth_override: Option<bool>,
    pub key_optional: Option<bool>,
    pub free_tier: Option<bool>,
    pub allow_base_url_override: Option<bool>,
    pub preserve_custom_destination: Option<bool>,
    pub base_url_choices: Option<Vec<BaseUrlChoice>>,
    pub static_headers: Option<OrderedMap<String>>,
    pub model_suffix_bracket_strip: Option<bool>,
    pub default_model: Option<String>,
    pub models: Option<Vec<String>>,
    pub live_models: Option<bool>,
    pub model_wire_defaults: Option<OrderedMap<ModelWireDefault>>,
    pub fast_wire: Option<JsonValue>,
    pub model_responses_upstream_streaming: Option<OrderedMap<bool>>,
    pub model_responses_terminal_repair: Option<OrderedMap<ResponsesTerminalRepairPolicy>>,
    pub responses_item_id_repair: Option<JsonValue>,
    pub responses_path: Option<String>,
    pub chat_completions_path: Option<String>,
    pub destination_aliases: Option<Vec<DestinationAlias>>,
    pub stateless_responses: Option<bool>,
    pub requires_adjacent_responses_tool_results: Option<bool>,
    pub requires_paired_responses_tool_results: Option<bool>,
    pub annotate_empty_tool_outputs: Option<bool>,
    pub supports_service_tier: Option<bool>,
    pub supports_openai_web_search_tool_fields: Option<bool>,
    pub min_image_edge: Option<u64>,
    pub supports_responses_custom_tools: Option<bool>,
    pub model_supports_service_tier: Option<OrderedMap<bool>>,
    pub key_auth_service_tier: Option<KeyAuthServiceTier>,
    pub fast_tier_description: Option<String>,
    pub fast_opt_in: Option<bool>,
    pub has_openrouter_canonical_guard: bool,
    pub preserve_responses_reasoning_content: Option<bool>,
    pub drop_responses_reasoning_items: Option<bool>,
    pub model_supports_reasoning_summaries: Option<OrderedMap<bool>>,
    pub model_supports_verbosity: Option<OrderedMap<bool>>,
    pub supports_verbosity: Option<bool>,
    pub context_window: Option<f64>,
    pub model_context_windows: Option<OrderedMap<f64>>,
    pub model_display_names: Option<OrderedMap<String>>,
    pub model_input_modalities: Option<OrderedMap<Vec<String>>>,
    pub input_modalities: Option<Vec<String>>,
    pub model_capabilities: Option<OrderedMap<ModelCapabilities>>,
    pub default_max_output_tokens: Option<f64>,
    pub model_max_output_tokens: Option<OrderedMap<f64>>,
    pub reasoning_efforts: Option<Vec<String>>,
    pub model_reasoning_efforts: Option<OrderedMap<Vec<String>>>,
    pub model_default_reasoning_efforts: Option<OrderedMap<String>>,
    pub reasoning_effort_map: Option<OrderedMap<String>>,
    pub model_reasoning_effort_map: Option<OrderedMap<OrderedMap<String>>>,
    pub direct_reasoning_effort_models: Option<Vec<String>>,
    pub reasoning_wire_format: Option<String>,
    pub no_vision_models: Option<Vec<String>>,
    pub no_reasoning_models: Option<Vec<String>>,
    pub no_temperature_models: Option<Vec<String>>,
    pub no_top_p_models: Option<Vec<String>>,
    pub no_stop_models: Option<Vec<String>>,
    pub no_penalty_models: Option<Vec<String>>,
    pub no_json_schema_models: Option<Vec<String>>,
    pub no_structured_output_models: Option<Vec<String>>,
    pub parallel_tool_calls: Option<bool>,
    pub prompt_cache_key: Option<bool>,
    pub chat_service_tier: Option<bool>,
    pub openai_chat_eof_tolerance: Option<bool>,
    pub fold_developer_role_to_system: Option<bool>,
    pub single_leading_system_message: Option<bool>,
    pub auto_tool_choice_only_models: Option<Vec<String>>,
    pub preserve_reasoning_content_models: Option<Vec<String>>,
    pub requires_reasoning_placeholder_models: Option<Vec<String>>,
    pub show_thinking_summary: Option<bool>,
    pub reasoning_split_models: Option<Vec<String>>,
    pub inline_think_tag_models: Option<Vec<String>>,
    pub reasoning_details_models: Option<Vec<String>>,
    pub thinking_toggle_models: Option<Vec<String>>,
    pub thinking_budget_models: Option<Vec<String>>,
    pub escape_builtin_tool_names: Option<bool>,
    pub oauth_id: Option<String>,
    pub oauth_family: Option<String>,
    pub model_max_input_tokens: Option<OrderedMap<f64>>,
    pub google_mode: Option<String>,
    pub project: Option<String>,
    pub location: Option<String>,
}

/// Operator-configured provider row (`OcxProviderConfig` subset used for static policy & quirks).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ProviderConfig {
    pub adapter: String,
    pub base_url: String,
    pub api_key_transport: Option<String>,
    pub headers: Option<OrderedMap<String>>,
    pub auth_mode: Option<ProviderAuthKind>,
    pub anthropic_oauth_instance: Option<String>,
    pub alias: Option<String>,
    pub codex_account_mode: Option<String>,
    pub responses_path: Option<String>,
    pub chat_completions_path: Option<String>,
    pub key_optional: Option<bool>,
    pub free_tier: Option<bool>,
    pub model_suffix_bracket_strip: Option<bool>,
    pub default_model: Option<String>,
    pub models: Option<Vec<String>>,
    pub live_models: Option<bool>,
    pub context_window: Option<f64>,
    pub model_context_windows: Option<OrderedMap<f64>>,
    pub model_display_names: Option<OrderedMap<String>>,
    pub input_modalities: Option<Vec<String>>,
    pub model_input_modalities: Option<OrderedMap<Vec<String>>>,
    pub model_max_input_tokens: Option<OrderedMap<f64>>,
    pub default_max_output_tokens: Option<f64>,
    pub model_max_output_tokens: Option<OrderedMap<f64>>,
    pub reasoning_efforts: Option<Vec<String>>,
    pub model_reasoning_efforts: Option<OrderedMap<Vec<String>>>,
    pub model_reasoning_efforts_authoritative: Option<bool>,
    pub model_default_reasoning_efforts: Option<OrderedMap<String>>,
    pub reasoning_effort_map: Option<OrderedMap<String>>,
    pub model_reasoning_effort_map: Option<OrderedMap<OrderedMap<String>>>,
    pub reasoning_wire_format: Option<String>,
    pub no_vision_models: Option<Vec<String>>,
    pub no_reasoning_models: Option<Vec<String>>,
    pub no_temperature_models: Option<Vec<String>>,
    pub no_top_p_models: Option<Vec<String>>,
    pub no_stop_models: Option<Vec<String>>,
    pub no_penalty_models: Option<Vec<String>>,
    pub no_json_schema_models: Option<Vec<String>>,
    pub no_structured_output_models: Option<Vec<String>>,
    pub parallel_tool_calls: Option<bool>,
    pub pin_parallel_tool_calls_false: Option<bool>,
    pub prompt_cache_key: Option<bool>,
    pub chat_service_tier: Option<bool>,
    pub openai_chat_eof_tolerance: Option<bool>,
    pub fold_developer_role_to_system: Option<bool>,
    pub single_leading_system_message: Option<bool>,
    pub stateless_responses: Option<bool>,
    pub requires_adjacent_responses_tool_results: Option<bool>,
    pub requires_paired_responses_tool_results: Option<bool>,
    pub annotate_empty_tool_outputs: Option<bool>,
    pub fast_wire: Option<JsonValue>,
    pub fast_enabled: Option<bool>,
    pub supports_service_tier: Option<bool>,
    pub model_supports_service_tier: Option<OrderedMap<bool>>,
    pub supports_openai_web_search_tool_fields: Option<bool>,
    pub supports_responses_custom_tools: Option<bool>,
    pub preserve_responses_reasoning_content: Option<bool>,
    pub drop_responses_reasoning_items: Option<bool>,
    pub model_supports_reasoning_summaries: Option<OrderedMap<bool>>,
    pub supports_verbosity: Option<bool>,
    pub model_supports_verbosity: Option<OrderedMap<bool>>,
    pub responses_item_id_repair: Option<JsonValue>,
    pub auto_tool_choice_only_models: Option<Vec<String>>,
    pub preserve_reasoning_content_models: Option<Vec<String>>,
    pub requires_reasoning_placeholder_models: Option<Vec<String>>,
    pub omit_reasoning_effort_with_tools_models: Option<Vec<String>>,
    pub reasoning_split_models: Option<Vec<String>>,
    pub inline_think_tag_models: Option<Vec<String>>,
    pub reasoning_details_models: Option<Vec<String>>,
    pub thinking_toggle_models: Option<Vec<String>>,
    pub thinking_budget_models: Option<Vec<String>>,
    pub show_thinking_summary: Option<bool>,
    pub escape_builtin_tool_names: Option<bool>,
    pub google_mode: Option<String>,
    pub project: Option<String>,
    pub location: Option<String>,
    pub model_capabilities: Option<OrderedMap<ModelCapabilities>>,
    pub model_auto_compact_token_limits: Option<JsonValue>,
    pub model_suppress_synthetic_max: Option<JsonValue>,
    pub model_reasoning_summary_delivery: Option<OrderedMap<String>>,
    pub thinking_display: Option<String>,
    pub model_thinking_display: Option<OrderedMap<String>>,
    pub codex_tool_mode: Option<JsonValue>,
    pub model_adapters: Option<OrderedMap<String>>,
    pub omit_image_detail: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct LoadedRegistry {
    pub entries: Vec<ProviderRegistryEntry>,
    pub ordered: Vec<ProviderRegistryEntry>,
    pub unavailable: BTreeMap<String, ProviderCapabilityError>,
}
