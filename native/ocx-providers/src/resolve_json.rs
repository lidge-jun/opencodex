//! JSON serialization for `ResolvedModelPolicy` via `ocx_wire::JsonDoc`.

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

use crate::definition::ProviderConfig;
use crate::ordered_map::{
    bool_map_to_json, f64_map_to_json, nested_string_map_to_json, string_map_to_json,
    string_vec_map_to_json, string_vec_to_json,
};
use crate::resolve::{ResolvedModelPolicy, ResolvedPerModelStaticPolicy};

impl ResolvedModelPolicy {
    pub fn to_json_doc(&self) -> JsonDoc {
        let mut root = JsonObject::new();
        root.set("version", JsonValue::from(self.version));
        root.set("providerName", JsonValue::from(self.provider_name.as_str()));
        root.set("modelId", JsonValue::from(self.model_id.as_str()));
        root.set(
            "transportMatchedRegistry",
            JsonValue::Bool(self.transport_matched_registry),
        );
        if let Some(ref alias) = self.effective_alias {
            match alias {
                Some(s) => root.set("effectiveAlias", JsonValue::from(s.as_str())),
                None => root.set("effectiveAlias", JsonValue::Null),
            };
        }
        root.set("provider", provider_policy_to_json(&self.provider));
        root.set("model", model_policy_to_json(&self.model));

        let mut prov_obj = JsonObject::new();
        prov_obj.set("alias", JsonValue::from(self.provenance.alias.as_str()));
        let mut p_src = JsonObject::new();
        for (k, &v) in self.provenance.provider.iter() {
            p_src.set(k, JsonValue::from(v.as_str()));
        }
        prov_obj.set("provider", JsonValue::Object(p_src));
        let mut m_src = JsonObject::new();
        for (k, &v) in self.provenance.model.iter() {
            m_src.set(k, JsonValue::from(v.as_str()));
        }
        prov_obj.set("model", JsonValue::Object(m_src));
        root.set("provenance", JsonValue::Object(prov_obj));

        JsonDoc::from_value(JsonValue::Object(root))
    }
}

fn provider_policy_to_json(p: &ProviderConfig) -> JsonValue {
    let mut o = JsonObject::new();
    o.set("adapter", JsonValue::from(p.adapter.as_str()));
    o.set("baseUrl", JsonValue::from(p.base_url.as_str()));
    if let Some(ref v) = p.api_key_transport {
        o.set("apiKeyTransport", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.headers {
        o.set("headers", string_map_to_json(v));
    }
    if let Some(v) = p.auth_mode {
        o.set("authMode", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.codex_account_mode {
        o.set("codexAccountMode", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.responses_path {
        o.set("responsesPath", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.chat_completions_path {
        o.set("chatCompletionsPath", JsonValue::from(v.as_str()));
    }
    if let Some(v) = p.key_optional {
        o.set("keyOptional", JsonValue::Bool(v));
    }
    if let Some(v) = p.free_tier {
        o.set("freeTier", JsonValue::Bool(v));
    }
    if let Some(v) = p.model_suffix_bracket_strip {
        o.set("modelSuffixBracketStrip", JsonValue::Bool(v));
    }
    if let Some(ref v) = p.default_model {
        o.set("defaultModel", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.models {
        o.set("models", string_vec_to_json(v));
    }
    if let Some(v) = p.live_models {
        o.set("liveModels", JsonValue::Bool(v));
    }
    if let Some(v) = p.context_window {
        o.set("contextWindow", JsonValue::Number(v));
    }
    if let Some(ref v) = p.input_modalities {
        o.set("inputModalities", string_vec_to_json(v));
    }
    if let Some(v) = p.default_max_output_tokens {
        o.set("defaultMaxOutputTokens", JsonValue::Number(v));
    }
    if let Some(ref v) = p.reasoning_wire_format {
        o.set("reasoningWireFormat", JsonValue::from(v.as_str()));
    }
    if let Some(v) = p.parallel_tool_calls {
        o.set("parallelToolCalls", JsonValue::Bool(v));
    }
    if let Some(v) = p.prompt_cache_key {
        o.set("promptCacheKey", JsonValue::Bool(v));
    }
    if let Some(v) = p.openai_chat_eof_tolerance {
        o.set("openaiChatEofTolerance", JsonValue::Bool(v));
    }
    if let Some(v) = p.fold_developer_role_to_system {
        o.set("foldDeveloperRoleToSystem", JsonValue::Bool(v));
    }
    if let Some(v) = p.single_leading_system_message {
        o.set("singleLeadingSystemMessage", JsonValue::Bool(v));
    }
    if let Some(v) = p.stateless_responses {
        o.set("statelessResponses", JsonValue::Bool(v));
    }
    if let Some(v) = p.requires_adjacent_responses_tool_results {
        o.set("requiresAdjacentResponsesToolResults", JsonValue::Bool(v));
    }
    if let Some(v) = p.requires_paired_responses_tool_results {
        o.set("requiresPairedResponsesToolResults", JsonValue::Bool(v));
    }
    if let Some(v) = p.annotate_empty_tool_outputs {
        o.set("annotateEmptyToolOutputs", JsonValue::Bool(v));
    }
    if let Some(ref v) = p.fast_wire {
        o.set("fastWire", v.clone());
    }
    if let Some(v) = p.supports_service_tier {
        o.set("supportsServiceTier", JsonValue::Bool(v));
    }
    if let Some(v) = p.supports_openai_web_search_tool_fields {
        o.set("supportsOpenAiWebSearchToolFields", JsonValue::Bool(v));
    }
    if let Some(v) = p.supports_responses_custom_tools {
        o.set("supportsResponsesCustomTools", JsonValue::Bool(v));
    }
    if let Some(v) = p.preserve_responses_reasoning_content {
        o.set("preserveResponsesReasoningContent", JsonValue::Bool(v));
    }
    if let Some(v) = p.drop_responses_reasoning_items {
        o.set("dropResponsesReasoningItems", JsonValue::Bool(v));
    }
    if let Some(v) = p.supports_verbosity {
        o.set("supportsVerbosity", JsonValue::Bool(v));
    }
    if let Some(ref v) = p.responses_item_id_repair {
        o.set("responsesItemIdRepair", v.clone());
    }
    if let Some(v) = p.show_thinking_summary {
        o.set("showThinkingSummary", JsonValue::Bool(v));
    }
    if let Some(v) = p.escape_builtin_tool_names {
        o.set("escapeBuiltinToolNames", JsonValue::Bool(v));
    }
    if let Some(ref v) = p.google_mode {
        o.set("googleMode", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.project {
        o.set("project", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.location {
        o.set("location", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.thinking_display {
        o.set("thinkingDisplay", JsonValue::from(v.as_str()));
    }
    if let Some(ref v) = p.reasoning_efforts {
        o.set("reasoningEfforts", string_vec_to_json(v));
    }
    if let Some(v) = p.chat_service_tier {
        o.set("chatServiceTier", JsonValue::Bool(v));
    }
    if let Some(ref v) = p.model_display_names {
        o.set("modelDisplayNames", string_map_to_json(v));
    }
    if let Some(ref v) = p.model_input_modalities {
        o.set("modelInputModalities", string_vec_map_to_json(v));
    }
    if let Some(ref v) = p.model_max_output_tokens {
        o.set("modelMaxOutputTokens", f64_map_to_json(v));
    }
    if let Some(ref v) = p.model_reasoning_efforts {
        o.set("modelReasoningEfforts", string_vec_map_to_json(v));
    }
    if let Some(v) = p.model_reasoning_efforts_authoritative {
        o.set("modelReasoningEffortsAuthoritative", JsonValue::Bool(v));
    }
    if let Some(ref v) = p.model_default_reasoning_efforts {
        o.set("modelDefaultReasoningEfforts", string_map_to_json(v));
    }
    if let Some(ref v) = p.model_supports_service_tier {
        o.set("modelSupportsServiceTier", bool_map_to_json(v));
    }
    if let Some(ref v) = p.model_supports_reasoning_summaries {
        o.set("modelSupportsReasoningSummaries", bool_map_to_json(v));
    }
    if let Some(ref v) = p.model_supports_verbosity {
        o.set("modelSupportsVerbosity", bool_map_to_json(v));
    }
    if let Some(ref v) = p.model_auto_compact_token_limits {
        o.set("modelAutoCompactTokenLimits", v.clone());
    }
    if let Some(ref v) = p.model_suppress_synthetic_max {
        o.set("modelSuppressSyntheticMax", v.clone());
    }
    if let Some(ref v) = p.model_reasoning_summary_delivery {
        o.set("modelReasoningSummaryDelivery", string_map_to_json(v));
    }
    if let Some(ref v) = p.codex_tool_mode {
        o.set("codexToolMode", v.clone());
    }
    if let Some(ref v) = p.model_adapters {
        o.set("modelAdapters", string_map_to_json(v));
    }
    if let Some(ref v) = p.model_thinking_display {
        o.set("modelThinkingDisplay", string_map_to_json(v));
    }
    if let Some(ref v) = p.model_capabilities {
        let mut caps_obj = JsonObject::new();
        for (k, c) in v.iter() {
            caps_obj.set(k, c.to_json());
        }
        o.set("modelCapabilities", JsonValue::Object(caps_obj));
    }
    if let Some(ref v) = p.model_context_windows {
        o.set("modelContextWindows", f64_map_to_json(v));
    }
    if let Some(ref v) = p.model_max_input_tokens {
        o.set("modelMaxInputTokens", f64_map_to_json(v));
    }
    if let Some(ref v) = p.reasoning_effort_map {
        o.set("reasoningEffortMap", string_map_to_json(v));
    }
    if let Some(ref v) = p.model_reasoning_effort_map {
        o.set("modelReasoningEffortMap", nested_string_map_to_json(v));
    }
    if let Some(ref v) = p.no_vision_models {
        o.set("noVisionModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.no_reasoning_models {
        o.set("noReasoningModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.no_temperature_models {
        o.set("noTemperatureModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.no_top_p_models {
        o.set("noTopPModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.no_stop_models {
        o.set("noStopModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.no_penalty_models {
        o.set("noPenaltyModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.no_json_schema_models {
        o.set("noJsonSchemaModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.no_structured_output_models {
        o.set("noStructuredOutputModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.auto_tool_choice_only_models {
        o.set("autoToolChoiceOnlyModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.preserve_reasoning_content_models {
        o.set("preserveReasoningContentModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.requires_reasoning_placeholder_models {
        o.set("requiresReasoningPlaceholderModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.reasoning_split_models {
        o.set("reasoningSplitModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.reasoning_details_models {
        o.set("reasoningDetailsModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.thinking_toggle_models {
        o.set("thinkingToggleModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.thinking_budget_models {
        o.set("thinkingBudgetModels", string_vec_to_json(v));
    }
    if let Some(ref v) = p.inline_think_tag_models {
        o.set("inlineThinkTagModels", string_vec_to_json(v));
    }
    JsonValue::Object(o)
}

fn model_policy_to_json(m: &ResolvedPerModelStaticPolicy) -> JsonValue {
    let mut o = JsonObject::new();
    o.set("adapter", JsonValue::from(m.adapter.as_str()));
    if let Some(v) = m.reasoning.supports_reasoning {
        o.set("supportsReasoning", JsonValue::Bool(v));
    }
    if let Some(v) = m.reasoning.supports_thinking_toggle {
        o.set("supportsThinkingToggle", JsonValue::Bool(v));
    }
    if let Some(v) = m.reasoning.supports_reasoning_effort {
        o.set("supportsReasoningEffort", JsonValue::Bool(v));
    }
    if let Some(v) = m.reasoning.default_thinking_enabled {
        o.set("defaultThinkingEnabled", JsonValue::Bool(v));
    }
    if let Some(v) = m.context_window {
        o.set("contextWindow", JsonValue::Number(v));
    }
    if let Some(ref v) = m.input_modalities {
        o.set("inputModalities", string_vec_to_json(v));
    }
    if let Some(v) = m.max_input_tokens {
        o.set("maxInputTokens", JsonValue::Number(v));
    }
    if let Some(v) = m.max_output_tokens {
        o.set("maxOutputTokens", JsonValue::Number(v));
    }
    if let Some(ref v) = m.reasoning_efforts {
        o.set("reasoningEfforts", string_vec_to_json(v));
    }
    if let Some(ref v) = m.default_reasoning_effort {
        o.set("defaultReasoningEffort", JsonValue::from(v.as_str()));
    }
    if let Some(v) = m.supports_reasoning_summaries {
        o.set("supportsReasoningSummaries", JsonValue::Bool(v));
    }
    if let Some(v) = m.supports_verbosity {
        o.set("supportsVerbosity", JsonValue::Bool(v));
    }
    if let Some(v) = m.supports_service_tier {
        o.set("supportsServiceTier", JsonValue::Bool(v));
    }
    if let Some(v) = m.supports_responses_custom_tools {
        o.set("supportsResponsesCustomTools", JsonValue::Bool(v));
    }
    if let Some(v) = m.responses_output_encrypted_content {
        o.set("responsesOutputEncryptedContent", JsonValue::Bool(v));
    }
    if let Some(v) = m.responses_web_search_content_types {
        o.set("responsesWebSearchContentTypes", JsonValue::Bool(v));
    }
    if let Some(ref v) = m.fast_tier_description {
        o.set("fastTierDescription", JsonValue::from(v.as_str()));
    }
    if let Some(v) = m.direct_reasoning_effort {
        o.set("directReasoningEffort", JsonValue::Bool(v));
    }
    if let Some(v) = m.responses_upstream_streaming {
        o.set("responsesUpstreamStreaming", JsonValue::Bool(v));
    }
    if let Some(ref v) = m.responses_terminal_repair {
        o.set("responsesTerminalRepair", v.to_json());
    }
    JsonValue::Object(o)
}
