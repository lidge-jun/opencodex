//! JSON parsers and loaders for `registry.v1.json` and `ProviderConfig` via `ocx_wire::JsonDoc`.
//! Mirrors `src/providers/registry/load.ts`.

use std::collections::{BTreeMap, HashSet};

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

use crate::capability::{CapabilityMap, ProviderCapabilityError, unsupported_capability};
use crate::definition::{
    BaseUrlChoice, DestinationAlias, InboundWire, KeyAuthServiceTier, LoadedRegistry,
    ModelCapabilities, ModelWireDefault, ProviderAuthKind, ProviderConfig, ProviderRegistryEntry,
    ResponsesTerminalRepairPolicy,
};
use crate::destination::{is_valid_provider_name, provider_base_url_config_error};
use crate::ordered_map::{
    OrderedMap, obj_bool, obj_bool_map, obj_f64, obj_f64_map, obj_nested_string_map, obj_str,
    obj_string_map, obj_string_vec, obj_string_vec_map, obj_u64,
};

impl ProviderConfig {
    pub fn from_json_object(obj: &JsonObject) -> Result<Self, String> {
        let adapter = obj_str(obj, "adapter")
            .ok_or_else(|| "provider.adapter must be a string".to_owned())?
            .to_owned();
        let base_url = obj_str(obj, "baseUrl")
            .ok_or_else(|| "provider.baseUrl must be a string".to_owned())?
            .to_owned();
        let auth_mode = match obj_str(obj, "authMode") {
            Some(raw) => Some(
                ProviderAuthKind::parse(raw)
                    .ok_or_else(|| format!("invalid provider.authMode: {raw}"))?,
            ),
            None => None,
        };
        Ok(Self {
            adapter,
            base_url,
            api_key_transport: obj_str(obj, "apiKeyTransport").map(str::to_owned),
            headers: obj_string_map(obj, "headers"),
            auth_mode,
            anthropic_oauth_instance: obj_str(obj, "anthropicOAuthInstance").map(str::to_owned),
            alias: obj_str(obj, "alias").map(str::to_owned),
            codex_account_mode: obj_str(obj, "codexAccountMode").map(str::to_owned),
            responses_path: obj_str(obj, "responsesPath").map(str::to_owned),
            chat_completions_path: obj_str(obj, "chatCompletionsPath").map(str::to_owned),
            key_optional: obj_bool(obj, "keyOptional"),
            free_tier: obj_bool(obj, "freeTier"),
            model_suffix_bracket_strip: obj_bool(obj, "modelSuffixBracketStrip"),
            default_model: obj_str(obj, "defaultModel").map(str::to_owned),
            models: obj_string_vec(obj, "models"),
            live_models: obj_bool(obj, "liveModels"),
            context_window: obj_f64(obj, "contextWindow"),
            model_context_windows: obj_f64_map(obj, "modelContextWindows"),
            model_display_names: obj_string_map(obj, "modelDisplayNames"),
            input_modalities: obj_string_vec(obj, "inputModalities"),
            model_input_modalities: obj_string_vec_map(obj, "modelInputModalities"),
            model_max_input_tokens: obj_f64_map(obj, "modelMaxInputTokens"),
            default_max_output_tokens: obj_f64(obj, "defaultMaxOutputTokens"),
            model_max_output_tokens: obj_f64_map(obj, "modelMaxOutputTokens"),
            reasoning_efforts: obj_string_vec(obj, "reasoningEfforts"),
            model_reasoning_efforts: obj_string_vec_map(obj, "modelReasoningEfforts"),
            model_reasoning_efforts_authoritative: obj_bool(
                obj,
                "modelReasoningEffortsAuthoritative",
            ),
            model_default_reasoning_efforts: obj_string_map(obj, "modelDefaultReasoningEfforts"),
            reasoning_effort_map: obj_string_map(obj, "reasoningEffortMap"),
            model_reasoning_effort_map: obj_nested_string_map(obj, "modelReasoningEffortMap"),
            reasoning_wire_format: obj_str(obj, "reasoningWireFormat").map(str::to_owned),
            no_vision_models: obj_string_vec(obj, "noVisionModels"),
            no_reasoning_models: obj_string_vec(obj, "noReasoningModels"),
            no_temperature_models: obj_string_vec(obj, "noTemperatureModels"),
            no_top_p_models: obj_string_vec(obj, "noTopPModels"),
            no_stop_models: obj_string_vec(obj, "noStopModels"),
            no_penalty_models: obj_string_vec(obj, "noPenaltyModels"),
            no_json_schema_models: obj_string_vec(obj, "noJsonSchemaModels"),
            no_structured_output_models: obj_string_vec(obj, "noStructuredOutputModels"),
            parallel_tool_calls: obj_bool(obj, "parallelToolCalls"),
            pin_parallel_tool_calls_false: obj_bool(obj, "pinParallelToolCallsFalse"),
            prompt_cache_key: obj_bool(obj, "promptCacheKey"),
            chat_service_tier: obj_bool(obj, "chatServiceTier"),
            openai_chat_eof_tolerance: obj_bool(obj, "openaiChatEofTolerance"),
            fold_developer_role_to_system: obj_bool(obj, "foldDeveloperRoleToSystem"),
            single_leading_system_message: obj_bool(obj, "singleLeadingSystemMessage"),
            stateless_responses: obj_bool(obj, "statelessResponses"),
            requires_adjacent_responses_tool_results: obj_bool(
                obj,
                "requiresAdjacentResponsesToolResults",
            ),
            requires_paired_responses_tool_results: obj_bool(
                obj,
                "requiresPairedResponsesToolResults",
            ),
            annotate_empty_tool_outputs: obj_bool(obj, "annotateEmptyToolOutputs"),
            fast_wire: obj.get("fastWire").cloned(),
            fast_enabled: obj_bool(obj, "fastEnabled"),
            supports_service_tier: obj_bool(obj, "supportsServiceTier"),
            model_supports_service_tier: obj_bool_map(obj, "modelSupportsServiceTier"),
            supports_openai_web_search_tool_fields: obj_bool(
                obj,
                "supportsOpenAiWebSearchToolFields",
            ),
            supports_responses_custom_tools: obj_bool(obj, "supportsResponsesCustomTools"),
            preserve_responses_reasoning_content: obj_bool(
                obj,
                "preserveResponsesReasoningContent",
            ),
            drop_responses_reasoning_items: obj_bool(obj, "dropResponsesReasoningItems"),
            model_supports_reasoning_summaries: obj_bool_map(
                obj,
                "modelSupportsReasoningSummaries",
            ),
            supports_verbosity: obj_bool(obj, "supportsVerbosity"),
            model_supports_verbosity: obj_bool_map(obj, "modelSupportsVerbosity"),
            responses_item_id_repair: obj.get("responsesItemIdRepair").cloned(),
            auto_tool_choice_only_models: obj_string_vec(obj, "autoToolChoiceOnlyModels"),
            preserve_reasoning_content_models: obj_string_vec(
                obj,
                "preserveReasoningContentModels",
            ),
            requires_reasoning_placeholder_models: obj_string_vec(
                obj,
                "requiresReasoningPlaceholderModels",
            ),
            omit_reasoning_effort_with_tools_models: obj_string_vec(
                obj,
                "omitReasoningEffortWithToolsModels",
            ),
            reasoning_split_models: obj_string_vec(obj, "reasoningSplitModels"),
            inline_think_tag_models: obj_string_vec(obj, "inlineThinkTagModels"),
            reasoning_details_models: obj_string_vec(obj, "reasoningDetailsModels"),
            thinking_toggle_models: obj_string_vec(obj, "thinkingToggleModels"),
            thinking_budget_models: obj_string_vec(obj, "thinkingBudgetModels"),
            show_thinking_summary: obj_bool(obj, "showThinkingSummary"),
            escape_builtin_tool_names: obj_bool(obj, "escapeBuiltinToolNames"),
            google_mode: obj_str(obj, "googleMode").map(str::to_owned),
            project: obj_str(obj, "project").map(str::to_owned),
            location: obj_str(obj, "location").map(str::to_owned),
            model_capabilities: parse_model_capabilities_map(obj.get("modelCapabilities")),
            model_auto_compact_token_limits: obj.get("modelAutoCompactTokenLimits").cloned(),
            model_suppress_synthetic_max: obj.get("modelSuppressSyntheticMax").cloned(),
            model_reasoning_summary_delivery: obj_string_map(obj, "modelReasoningSummaryDelivery"),
            thinking_display: obj_str(obj, "thinkingDisplay").map(str::to_owned),
            model_thinking_display: obj_string_map(obj, "modelThinkingDisplay"),
            codex_tool_mode: obj.get("codexToolMode").cloned(),
            model_adapters: obj_string_map(obj, "modelAdapters"),
            omit_image_detail: obj_bool(obj, "omitImageDetail"),
        })
    }
}

pub fn load_provider_registry(
    registry_json: &str,
    capability_map: &CapabilityMap,
) -> Result<LoadedRegistry, String> {
    let doc = JsonDoc::parse_str(registry_json)
        .map_err(|err| format!("Invalid provider registry JSON: {err}"))?;
    let root = doc
        .root()
        .as_object()
        .ok_or_else(|| "Invalid provider registry: root must be an object".to_owned())?;
    let schema_version = obj_u64(root, "schemaVersion")
        .ok_or_else(|| "Invalid provider registry: missing integer schemaVersion".to_owned())?;
    if schema_version != 1 {
        return Err(format!(
            "Invalid provider registry: unsupported schemaVersion {schema_version}"
        ));
    }
    let providers = root
        .get("providers")
        .and_then(JsonValue::as_array)
        .ok_or_else(|| "Invalid provider registry: missing providers array".to_owned())?;

    let mut entries = Vec::new();
    let mut ordered = Vec::new();
    let mut unavailable = BTreeMap::new();
    let mut seen_ids = HashSet::new();

    for (idx, item) in providers.iter().enumerate() {
        let row = item.as_object().ok_or_else(|| {
            format!("Invalid provider registry at providers.{idx}: expected object")
        })?;
        let (entry, missing) = parse_and_validate_row(row, capability_map, &mut seen_ids)?;
        ordered.push(entry.clone());
        if let Some(missing_cap) = missing {
            unavailable.insert(
                entry.id.clone(),
                ProviderCapabilityError::new(entry.id, missing_cap),
            );
        } else {
            entries.push(entry);
        }
    }

    Ok(LoadedRegistry {
        entries,
        ordered,
        unavailable,
    })
}

fn parse_and_validate_row(
    row: &JsonObject,
    capability_map: &CapabilityMap,
    seen_ids: &mut HashSet<String>,
) -> Result<(ProviderRegistryEntry, Option<String>), String> {
    let id = obj_str(row, "id")
        .ok_or_else(|| "Invalid provider row: missing id".to_owned())?
        .to_owned();
    let label = obj_str(row, "label")
        .ok_or_else(|| format!("Invalid provider row {id}: missing label"))?
        .to_owned();
    let adapter = obj_str(row, "adapter")
        .ok_or_else(|| format!("Invalid provider row {id}: missing adapter"))?
        .to_owned();
    let base_url = obj_str(row, "baseUrl")
        .ok_or_else(|| format!("Invalid provider row {id}: missing baseUrl"))?
        .to_owned();
    let auth_kind_str = obj_str(row, "authKind")
        .ok_or_else(|| format!("Invalid provider row {id}: missing authKind"))?;
    let auth_kind = ProviderAuthKind::parse(auth_kind_str)
        .ok_or_else(|| format!("Invalid provider row {id}: invalid authKind {auth_kind_str}"))?;

    let requires = obj_string_vec(row, "requires")
        .ok_or_else(|| format!("Invalid provider row {id}: missing requires array"))?;
    let _evidence = obj_string_vec(row, "evidence")
        .ok_or_else(|| format!("Invalid provider row {id}: missing evidence array"))?;

    let lower_id = id.to_ascii_lowercase();
    if !is_valid_provider_name(&id) || !seen_ids.insert(lower_id) {
        return Err(format!("Invalid or duplicate provider id: {id}"));
    }

    let destination_aliases = parse_destination_aliases(row.get("destinationAliases"))?;
    let base_url_choices = parse_base_url_choices(row.get("baseUrlChoices"))?;

    let mut urls_to_check: Vec<&str> = vec![base_url.as_str()];
    if let Some(disc_url) = row
        .get("modelDiscovery")
        .and_then(JsonValue::as_object)
        .and_then(|d| obj_str(d, "url"))
    {
        urls_to_check.push(disc_url);
    }
    if let Some(ref aliases) = destination_aliases {
        for alias in aliases {
            urls_to_check.push(alias.base_url.as_str());
        }
    }
    if let Some(ref choices) = base_url_choices {
        for choice in choices {
            if let Some(ref u) = choice.base_url {
                urls_to_check.push(u.as_str());
            }
        }
    }
    for url in urls_to_check {
        if let Some(err) = provider_base_url_config_error(url) {
            return Err(format!("Invalid destination for {id}: {err}"));
        }
    }

    for (k, _) in row.iter() {
        let field = k.to_string_lossy();
        if matches!(field.as_ref(), "requires" | "evidence" | "metadata") {
            continue;
        }
        let Some(cap) = capability_map.capability_for_field(field.as_ref()) else {
            return Err(format!("Missing provider capability for {id}.{field}"));
        };
        if !requires.iter().any(|r| r == cap) {
            return Err(format!("Missing provider capability for {id}.{field}"));
        }
    }

    let guard_str = obj_str(row, "modelServiceTierCapabilityBaseUrlGuard");
    let has_openrouter_canonical_guard = guard_str == Some("openrouter-canonical");
    if (id == "openrouter") != has_openrouter_canonical_guard {
        return Err(format!("Invalid service tier destination guard for {id}"));
    }
    if guard_str.is_some() && !has_openrouter_canonical_guard {
        return Err(format!("Invalid service tier destination guard for {id}"));
    }

    let alias_adapters: Vec<&str> = destination_aliases
        .as_ref()
        .map(|list| list.iter().map(|a| a.adapter.as_str()).collect())
        .unwrap_or_default();
    let credential_only = obj_bool(row, "credentialOnly");
    let missing = unsupported_capability(
        &id,
        &adapter,
        credential_only == Some(true),
        &alias_adapters,
        &requires,
    );

    let entry = ProviderRegistryEntry {
        id,
        label,
        adapter,
        base_url,
        api_key_transport: obj_str(row, "apiKeyTransport").map(str::to_owned),
        alias: obj_str(row, "alias").map(str::to_owned),
        auth_kind,
        credential_only,
        codex_account_mode: obj_str(row, "codexAccountMode").map(str::to_owned),
        allow_key_auth_override: obj_bool(row, "allowKeyAuthOverride"),
        key_optional: obj_bool(row, "keyOptional"),
        free_tier: obj_bool(row, "freeTier"),
        allow_base_url_override: obj_bool(row, "allowBaseUrlOverride"),
        preserve_custom_destination: obj_bool(row, "preserveCustomDestination"),
        base_url_choices,
        static_headers: obj_string_map(row, "staticHeaders"),
        model_suffix_bracket_strip: obj_bool(row, "modelSuffixBracketStrip"),
        default_model: obj_str(row, "defaultModel").map(str::to_owned),
        models: obj_string_vec(row, "models"),
        live_models: obj_bool(row, "liveModels"),
        model_wire_defaults: parse_model_wire_defaults(row.get("modelWireDefaults"))?,
        fast_wire: row.get("fastWire").cloned(),
        model_responses_upstream_streaming: obj_bool_map(row, "modelResponsesUpstreamStreaming"),
        model_responses_terminal_repair: parse_terminal_repair_map(
            row.get("modelResponsesTerminalRepair"),
        )?,
        responses_item_id_repair: row.get("responsesItemIdRepair").cloned(),
        responses_path: obj_str(row, "responsesPath").map(str::to_owned),
        chat_completions_path: obj_str(row, "chatCompletionsPath").map(str::to_owned),
        destination_aliases,
        stateless_responses: obj_bool(row, "statelessResponses"),
        requires_adjacent_responses_tool_results: obj_bool(
            row,
            "requiresAdjacentResponsesToolResults",
        ),
        requires_paired_responses_tool_results: obj_bool(row, "requiresPairedResponsesToolResults"),
        annotate_empty_tool_outputs: obj_bool(row, "annotateEmptyToolOutputs"),
        supports_service_tier: obj_bool(row, "supportsServiceTier"),
        supports_openai_web_search_tool_fields: obj_bool(row, "supportsOpenAiWebSearchToolFields"),
        min_image_edge: obj_u64(row, "minImageEdge"),
        supports_responses_custom_tools: obj_bool(row, "supportsResponsesCustomTools"),
        model_supports_service_tier: obj_bool_map(row, "modelSupportsServiceTier"),
        key_auth_service_tier: parse_key_auth_service_tier(row.get("keyAuthServiceTier")),
        fast_tier_description: obj_str(row, "fastTierDescription").map(str::to_owned),
        fast_opt_in: obj_bool(row, "fastOptIn"),
        has_openrouter_canonical_guard,
        preserve_responses_reasoning_content: obj_bool(row, "preserveResponsesReasoningContent"),
        drop_responses_reasoning_items: obj_bool(row, "dropResponsesReasoningItems"),
        model_supports_reasoning_summaries: obj_bool_map(row, "modelSupportsReasoningSummaries"),
        model_supports_verbosity: obj_bool_map(row, "modelSupportsVerbosity"),
        supports_verbosity: obj_bool(row, "supportsVerbosity"),
        context_window: obj_f64(row, "contextWindow"),
        model_context_windows: obj_f64_map(row, "modelContextWindows"),
        model_display_names: obj_string_map(row, "modelDisplayNames"),
        model_input_modalities: obj_string_vec_map(row, "modelInputModalities"),
        input_modalities: obj_string_vec(row, "inputModalities"),
        model_capabilities: parse_model_capabilities_map(row.get("modelCapabilities")),
        default_max_output_tokens: obj_f64(row, "defaultMaxOutputTokens"),
        model_max_output_tokens: obj_f64_map(row, "modelMaxOutputTokens"),
        reasoning_efforts: obj_string_vec(row, "reasoningEfforts"),
        model_reasoning_efforts: obj_string_vec_map(row, "modelReasoningEfforts"),
        model_default_reasoning_efforts: obj_string_map(row, "modelDefaultReasoningEfforts"),
        reasoning_effort_map: obj_string_map(row, "reasoningEffortMap"),
        model_reasoning_effort_map: obj_nested_string_map(row, "modelReasoningEffortMap"),
        direct_reasoning_effort_models: obj_string_vec(row, "directReasoningEffortModels"),
        reasoning_wire_format: obj_str(row, "reasoningWireFormat").map(str::to_owned),
        no_vision_models: obj_string_vec(row, "noVisionModels"),
        no_reasoning_models: obj_string_vec(row, "noReasoningModels"),
        no_temperature_models: obj_string_vec(row, "noTemperatureModels"),
        no_top_p_models: obj_string_vec(row, "noTopPModels"),
        no_stop_models: obj_string_vec(row, "noStopModels"),
        no_penalty_models: obj_string_vec(row, "noPenaltyModels"),
        no_json_schema_models: obj_string_vec(row, "noJsonSchemaModels"),
        no_structured_output_models: obj_string_vec(row, "noStructuredOutputModels"),
        parallel_tool_calls: obj_bool(row, "parallelToolCalls"),
        prompt_cache_key: obj_bool(row, "promptCacheKey"),
        chat_service_tier: obj_bool(row, "chatServiceTier"),
        openai_chat_eof_tolerance: obj_bool(row, "openaiChatEofTolerance"),
        fold_developer_role_to_system: obj_bool(row, "foldDeveloperRoleToSystem"),
        single_leading_system_message: obj_bool(row, "singleLeadingSystemMessage"),
        auto_tool_choice_only_models: obj_string_vec(row, "autoToolChoiceOnlyModels"),
        preserve_reasoning_content_models: obj_string_vec(row, "preserveReasoningContentModels"),
        requires_reasoning_placeholder_models: obj_string_vec(
            row,
            "requiresReasoningPlaceholderModels",
        ),
        show_thinking_summary: obj_bool(row, "showThinkingSummary"),
        reasoning_split_models: obj_string_vec(row, "reasoningSplitModels"),
        inline_think_tag_models: obj_string_vec(row, "inlineThinkTagModels"),
        reasoning_details_models: obj_string_vec(row, "reasoningDetailsModels"),
        thinking_toggle_models: obj_string_vec(row, "thinkingToggleModels"),
        thinking_budget_models: obj_string_vec(row, "thinkingBudgetModels"),
        escape_builtin_tool_names: obj_bool(row, "escapeBuiltinToolNames"),
        oauth_id: obj_str(row, "oauthId").map(str::to_owned),
        oauth_family: obj_str(row, "oauthFamily").map(str::to_owned),
        model_max_input_tokens: obj_f64_map(row, "modelMaxInputTokens"),
        google_mode: obj_str(row, "googleMode").map(str::to_owned),
        project: obj_str(row, "project").map(str::to_owned),
        location: obj_str(row, "location").map(str::to_owned),
    };

    Ok((entry, missing))
}

fn parse_destination_aliases(
    value: Option<&JsonValue>,
) -> Result<Option<Vec<DestinationAlias>>, String> {
    let Some(val) = value else { return Ok(None) };
    let arr = val
        .as_array()
        .ok_or_else(|| "destinationAliases must be an array".to_owned())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item
            .as_object()
            .ok_or_else(|| "destinationAlias entry must be an object".to_owned())?;
        let base_url = obj_str(obj, "baseUrl")
            .ok_or_else(|| "destinationAlias.baseUrl must be a string".to_owned())?
            .to_owned();
        let adapter = obj_str(obj, "adapter")
            .ok_or_else(|| "destinationAlias.adapter must be a string".to_owned())?
            .to_owned();
        out.push(DestinationAlias { base_url, adapter });
    }
    Ok(Some(out))
}

fn parse_base_url_choices(value: Option<&JsonValue>) -> Result<Option<Vec<BaseUrlChoice>>, String> {
    let Some(val) = value else { return Ok(None) };
    let arr = val
        .as_array()
        .ok_or_else(|| "baseUrlChoices must be an array".to_owned())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item
            .as_object()
            .ok_or_else(|| "baseUrlChoice must be an object".to_owned())?;
        let id = obj_str(obj, "id")
            .ok_or_else(|| "baseUrlChoice.id must be a string".to_owned())?
            .to_owned();
        let label = obj_str(obj, "label")
            .ok_or_else(|| "baseUrlChoice.label must be a string".to_owned())?
            .to_owned();
        let base_url = obj_str(obj, "baseUrl").map(str::to_owned);
        out.push(BaseUrlChoice {
            id,
            label,
            base_url,
        });
    }
    Ok(Some(out))
}

fn parse_model_wire_defaults(
    value: Option<&JsonValue>,
) -> Result<Option<OrderedMap<ModelWireDefault>>, String> {
    let Some(val) = value else { return Ok(None) };
    let obj = val
        .as_object()
        .ok_or_else(|| "modelWireDefaults must be an object".to_owned())?;
    let mut out = OrderedMap::new();
    for (k, v) in obj.iter() {
        let key = k.to_string_lossy().into_owned();
        let parsed = if let Some(wire) = v.as_str() {
            ModelWireDefault::Wire(wire.to_owned())
        } else if let Some(inner) = v.as_object() {
            let wire = obj_str(inner, "wire")
                .ok_or_else(|| format!("modelWireDefaults.{key}.wire must be a string"))?
                .to_owned();
            let inbound_strs = obj_string_vec(inner, "inbound")
                .ok_or_else(|| format!("modelWireDefaults.{key}.inbound must be an array"))?;
            let mut inbound = Vec::with_capacity(inbound_strs.len());
            for s in inbound_strs {
                inbound.push(
                    InboundWire::parse(&s).ok_or_else(|| format!("invalid inbound wire: {s}"))?,
                );
            }
            let auth_modes = match obj_string_vec(inner, "authModes") {
                Some(list) => {
                    let mut modes = Vec::with_capacity(list.len());
                    for s in list {
                        modes.push(
                            ProviderAuthKind::parse(&s)
                                .ok_or_else(|| format!("invalid authMode: {s}"))?,
                        );
                    }
                    Some(modes)
                }
                None => None,
            };
            ModelWireDefault::Scoped {
                wire,
                inbound,
                auth_modes,
                forward_caller_service_tier: obj_bool(inner, "forwardCallerServiceTier"),
            }
        } else {
            return Err(format!("invalid modelWireDefaults.{key}"));
        };
        out.insert(key, parsed);
    }
    Ok(Some(out))
}

fn parse_terminal_repair_map(
    value: Option<&JsonValue>,
) -> Result<Option<OrderedMap<ResponsesTerminalRepairPolicy>>, String> {
    let Some(val) = value else { return Ok(None) };
    let obj = val
        .as_object()
        .ok_or_else(|| "modelResponsesTerminalRepair must be an object".to_owned())?;
    let mut out = OrderedMap::new();
    for (k, v) in obj.iter() {
        let key = k.to_string_lossy().into_owned();
        let inner = v
            .as_object()
            .ok_or_else(|| format!("modelResponsesTerminalRepair.{key} must be an object"))?;
        let grace_ms = obj_u64(inner, "graceMs")
            .ok_or_else(|| format!("modelResponsesTerminalRepair.{key}.graceMs must be integer"))?;
        out.insert(key, ResponsesTerminalRepairPolicy { grace_ms });
    }
    Ok(Some(out))
}

fn parse_key_auth_service_tier(value: Option<&JsonValue>) -> Option<KeyAuthServiceTier> {
    let obj = value?.as_object()?;
    Some(KeyAuthServiceTier {
        supports_service_tier: obj_bool(obj, "supportsServiceTier"),
        model_supports_service_tier: obj_bool_map(obj, "modelSupportsServiceTier"),
        chat_service_tier: obj_bool(obj, "chatServiceTier"),
    })
}

pub fn parse_model_capabilities_map(
    value: Option<&JsonValue>,
) -> Option<OrderedMap<ModelCapabilities>> {
    let obj = value?.as_object()?;
    let mut out = OrderedMap::new();
    for (k, v) in obj.iter() {
        if let Some(inner) = v.as_object() {
            out.insert(
                k.to_string_lossy().into_owned(),
                ModelCapabilities::from_json_object(inner),
            );
        }
    }
    Some(out)
}
