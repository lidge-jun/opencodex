//! Final provider-level static policy resolution mirroring `src/providers/resolved-model-policy.ts`.

use crate::definition::{
    InboundWire, ModelCapabilities, ProviderAuthKind, ProviderConfig, ProviderRegistryEntry,
    ResponsesTerminalRepairPolicy,
};
use crate::destination::is_canonical_openrouter_target;
use crate::ordered_map::OrderedMap;
use crate::resolve_merge::{
    StaticPolicySource, fast_switch_off, map_fill, nested_map_fill, positive_cap_map,
    registry_entry_supports_live_model_discovery, resolve_provider_auth_transport,
    resolved_base_url, same_string_array, scalar, stable_union, static_headers,
};
use crate::resolve_model::resolve_per_model;
use crate::resolve_reasoning::{ReasoningCapabilities, merge_reasoning_model_capabilities};

#[derive(Debug, Clone, Default)]
pub struct ObservedModelLimits {
    pub context_window: Option<f64>,
    pub max_input_tokens: Option<f64>,
    pub max_output_tokens: Option<f64>,
}

pub fn clamp_observed_model_limits(
    context_window_cap: Option<f64>,
    max_input_cap: Option<f64>,
    max_output_cap: Option<f64>,
    observed: &ObservedModelLimits,
) -> ObservedModelLimits {
    let clamp = |cap: Option<f64>, obs: Option<f64>| match (cap, obs) {
        (c, None) => c,
        (None, Some(o)) => Some(o),
        (Some(c), Some(o)) => Some(c.min(o)),
    };
    let context_window = clamp(context_window_cap, observed.context_window);
    let clamped_in = clamp(max_input_cap, observed.max_input_tokens);
    let max_input_tokens = match (clamped_in, context_window) {
        (Some(mi), Some(cw)) => Some(mi.min(cw)),
        (mi, _) => mi,
    };
    let max_output_tokens = clamp(max_output_cap, observed.max_output_tokens);
    ObservedModelLimits {
        context_window,
        max_input_tokens,
        max_output_tokens,
    }
}

#[derive(Debug, Clone)]
pub struct ResolveModelPolicyInput<'a> {
    pub provider_name: &'a str,
    pub model_id: &'a str,
    pub provider: &'a ProviderConfig,
    pub registry_entry: Option<&'a ProviderRegistryEntry>,
    pub transport_matched_registry: bool,
    pub inbound_wire: Option<InboundWire>,
    pub model_capabilities: Option<&'a ModelCapabilities>,
    pub effective_auth: Option<ProviderAuthKind>,
    pub effective_alias: Option<Option<&'a str>>,
    pub effective_alias_source: Option<StaticPolicySource>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedPerModelStaticPolicy {
    pub adapter: String,
    pub reasoning: ReasoningCapabilities,
    pub context_window: Option<f64>,
    pub input_modalities: Option<Vec<String>>,
    pub max_input_tokens: Option<f64>,
    pub max_output_tokens: Option<f64>,
    pub reasoning_efforts: Option<Vec<String>>,
    pub default_reasoning_effort: Option<String>,
    pub supports_reasoning_summaries: Option<bool>,
    pub supports_verbosity: Option<bool>,
    pub supports_service_tier: Option<bool>,
    pub supports_responses_custom_tools: Option<bool>,
    pub responses_output_encrypted_content: Option<bool>,
    pub responses_web_search_content_types: Option<bool>,
    pub fast_tier_description: Option<String>,
    pub direct_reasoning_effort: Option<bool>,
    pub responses_upstream_streaming: Option<bool>,
    pub responses_terminal_repair: Option<ResponsesTerminalRepairPolicy>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedPolicyProvenance {
    pub alias: StaticPolicySource,
    pub provider: OrderedMap<StaticPolicySource>,
    pub model: OrderedMap<StaticPolicySource>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedModelPolicy {
    pub version: u64,
    pub provider_name: String,
    pub model_id: String,
    pub transport_matched_registry: bool,
    pub effective_alias: Option<Option<String>>,
    pub provider: ProviderConfig,
    pub model: ResolvedPerModelStaticPolicy,
    pub provenance: ResolvedPolicyProvenance,
}

pub fn resolve_model_policy(
    input: &ResolveModelPolicyInput<'_>,
) -> Result<ResolvedModelPolicy, String> {
    let entry = if input.transport_matched_registry {
        input.registry_entry
    } else {
        None
    };
    let provider = input.provider;
    let mut pp = ProviderConfig::default();
    let mut prov_src: OrderedMap<StaticPolicySource> = OrderedMap::new();

    let (base_url, base_url_src) = resolved_base_url(entry, provider)?;
    pp.adapter = entry
        .map(|e| e.adapter.clone())
        .unwrap_or_else(|| provider.adapter.clone());
    prov_src.insert(
        "adapter",
        if entry.is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Operator
        },
    );
    pp.base_url = base_url;
    prov_src.insert("baseUrl", base_url_src);

    let (v, s) = scalar(
        provider.api_key_transport.as_ref(),
        entry.and_then(|e| e.api_key_transport.as_ref()),
    );
    pp.api_key_transport = v;
    prov_src.insert("apiKeyTransport", s);

    let (hdrs, hdrs_src) = static_headers(
        entry.and_then(|e| e.static_headers.as_ref()),
        provider.headers.as_ref(),
    );
    pp.headers = hdrs;
    prov_src.insert("headers", hdrs_src);

    let resolved_auth_mode = input.effective_auth.or_else(|| {
        if let Some(e) = entry
            && matches!(
                e.auth_kind,
                ProviderAuthKind::Forward | ProviderAuthKind::Oauth
            )
        {
            return Some(e.auth_kind);
        }
        if provider.auth_mode == Some(ProviderAuthKind::Forward) {
            None
        } else {
            provider.auth_mode.or_else(|| entry.map(|e| e.auth_kind))
        }
    });
    let auth_src = if input.effective_auth.is_some() {
        StaticPolicySource::CapturedAuth
    } else if entry.is_some_and(|e| {
        matches!(
            e.auth_kind,
            ProviderAuthKind::Forward | ProviderAuthKind::Oauth
        )
    }) {
        StaticPolicySource::Registry
    } else if provider.auth_mode.is_some() {
        StaticPolicySource::Operator
    } else if entry.is_some() {
        StaticPolicySource::Registry
    } else {
        StaticPolicySource::Unknown
    };
    pp.auth_mode = resolved_auth_mode;
    prov_src.insert("authMode", auth_src);

    let (v, s) = scalar(
        provider.codex_account_mode.as_ref(),
        entry.and_then(|e| e.codex_account_mode.as_ref()),
    );
    pp.codex_account_mode = v;
    prov_src.insert("codexAccountMode", s);

    let key_auth_defaults = entry.and_then(|e| {
        if e.allow_key_auth_override == Some(true)
            && resolved_auth_mode == Some(ProviderAuthKind::Key)
            && matches!(
                resolve_provider_auth_transport(
                    &provider.adapter,
                    ProviderAuthKind::Key,
                    provider.api_key_transport.as_deref()
                ),
                "authorization_bearer" | "x_api_key"
            )
        {
            e.key_auth_service_tier.as_ref()
        } else {
            None
        }
    });

    macro_rules! put_scalar {
        ($field:ident, $key:literal) => {{
            let (val, src) = scalar(
                provider.$field.as_ref(),
                entry.and_then(|e| e.$field.as_ref()),
            );
            pp.$field = val;
            prov_src.insert($key, src);
        }};
    }

    put_scalar!(responses_path, "responsesPath");
    put_scalar!(chat_completions_path, "chatCompletionsPath");
    put_scalar!(key_optional, "keyOptional");
    put_scalar!(free_tier, "freeTier");
    put_scalar!(model_suffix_bracket_strip, "modelSuffixBracketStrip");
    put_scalar!(default_model, "defaultModel");
    put_scalar!(models, "models");
    put_scalar!(live_models, "liveModels");
    put_scalar!(context_window, "contextWindow");
    put_scalar!(input_modalities, "inputModalities");
    put_scalar!(default_max_output_tokens, "defaultMaxOutputTokens");
    put_scalar!(reasoning_wire_format, "reasoningWireFormat");
    put_scalar!(parallel_tool_calls, "parallelToolCalls");
    put_scalar!(prompt_cache_key, "promptCacheKey");
    put_scalar!(openai_chat_eof_tolerance, "openaiChatEofTolerance");
    put_scalar!(fold_developer_role_to_system, "foldDeveloperRoleToSystem");
    put_scalar!(single_leading_system_message, "singleLeadingSystemMessage");
    put_scalar!(stateless_responses, "statelessResponses");
    put_scalar!(
        requires_adjacent_responses_tool_results,
        "requiresAdjacentResponsesToolResults"
    );
    put_scalar!(
        requires_paired_responses_tool_results,
        "requiresPairedResponsesToolResults"
    );
    put_scalar!(annotate_empty_tool_outputs, "annotateEmptyToolOutputs");
    put_scalar!(fast_wire, "fastWire");
    put_scalar!(supports_service_tier, "supportsServiceTier");
    put_scalar!(
        supports_openai_web_search_tool_fields,
        "supportsOpenAiWebSearchToolFields"
    );
    put_scalar!(
        supports_responses_custom_tools,
        "supportsResponsesCustomTools"
    );
    put_scalar!(
        preserve_responses_reasoning_content,
        "preserveResponsesReasoningContent"
    );
    put_scalar!(
        drop_responses_reasoning_items,
        "dropResponsesReasoningItems"
    );
    put_scalar!(supports_verbosity, "supportsVerbosity");
    put_scalar!(responses_item_id_repair, "responsesItemIdRepair");
    put_scalar!(show_thinking_summary, "showThinkingSummary");
    put_scalar!(escape_builtin_tool_names, "escapeBuiltinToolNames");
    put_scalar!(google_mode, "googleMode");
    put_scalar!(project, "project");
    put_scalar!(location, "location");

    pp.thinking_display = provider.thinking_display.clone();
    prov_src.insert(
        "thinkingDisplay",
        if provider.thinking_display.is_some() {
            StaticPolicySource::Operator
        } else {
            StaticPolicySource::Unknown
        },
    );

    let legacy_cline_pass = entry.is_some()
        && input.provider_name == "cline-pass"
        && provider.reasoning_wire_format.as_deref() == Some("gateway-object")
        && same_string_array(provider.reasoning_efforts.as_deref(), &["low".to_owned()]);
    pp.reasoning_efforts = if legacy_cline_pass {
        entry.and_then(|e| e.reasoning_efforts.clone())
    } else {
        provider
            .reasoning_efforts
            .clone()
            .or_else(|| entry.and_then(|e| e.reasoning_efforts.clone()))
    };
    prov_src.insert(
        "reasoningEfforts",
        if legacy_cline_pass || provider.reasoning_efforts.is_none() {
            if entry.and_then(|e| e.reasoning_efforts.as_ref()).is_some() {
                StaticPolicySource::Registry
            } else {
                StaticPolicySource::Unknown
            }
        } else {
            StaticPolicySource::Operator
        },
    );

    pp.chat_service_tier = provider
        .chat_service_tier
        .or_else(|| key_auth_defaults.and_then(|k| k.chat_service_tier))
        .or_else(|| entry.and_then(|e| e.chat_service_tier));
    prov_src.insert(
        "chatServiceTier",
        if provider.chat_service_tier.is_some() {
            StaticPolicySource::Operator
        } else if key_auth_defaults
            .and_then(|k| k.chat_service_tier)
            .is_some()
            || entry.and_then(|e| e.chat_service_tier).is_some()
        {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        },
    );

    let fast_off = fast_switch_off(provider, input.registry_entry);
    if fast_off {
        pp.supports_service_tier = Some(false);
        prov_src.insert(
            "supportsServiceTier",
            if provider.fast_enabled == Some(false) {
                StaticPolicySource::Operator
            } else {
                StaticPolicySource::Registry
            },
        );
    } else {
        pp.supports_service_tier = provider
            .supports_service_tier
            .or_else(|| key_auth_defaults.and_then(|k| k.supports_service_tier))
            .or_else(|| entry.and_then(|e| e.supports_service_tier));
        prov_src.insert(
            "supportsServiceTier",
            if provider.supports_service_tier.is_some() {
                StaticPolicySource::Operator
            } else if key_auth_defaults
                .and_then(|k| k.supports_service_tier)
                .is_some()
                || entry.and_then(|e| e.supports_service_tier).is_some()
            {
                StaticPolicySource::Registry
            } else {
                StaticPolicySource::Unknown
            },
        );
    }

    if let Some(e) = entry
        && !registry_entry_supports_live_model_discovery(e)
    {
        pp.live_models = Some(false);
        prov_src.insert("liveModels", StaticPolicySource::Registry);
    }

    macro_rules! put_map {
        ($field:ident, $key:literal) => {{
            let (val, src) = map_fill(
                entry.and_then(|e| e.$field.as_ref()),
                provider.$field.as_ref(),
            );
            pp.$field = val;
            prov_src.insert($key, src);
        }};
    }

    put_map!(model_display_names, "modelDisplayNames");
    put_map!(model_input_modalities, "modelInputModalities");
    put_map!(model_max_output_tokens, "modelMaxOutputTokens");
    put_map!(model_reasoning_efforts, "modelReasoningEfforts");

    pp.model_reasoning_efforts_authoritative = provider.model_reasoning_efforts_authoritative;
    prov_src.insert(
        "modelReasoningEffortsAuthoritative",
        if provider.model_reasoning_efforts_authoritative.is_some() {
            StaticPolicySource::Operator
        } else {
            StaticPolicySource::Unknown
        },
    );

    put_map!(
        model_default_reasoning_efforts,
        "modelDefaultReasoningEfforts"
    );

    let registry_service_tier = entry.and_then(|e| {
        if !e.has_openrouter_canonical_guard || is_canonical_openrouter_target(&provider.base_url) {
            e.model_supports_service_tier.as_ref()
        } else {
            None
        }
    });
    let registry_service_tier_defaults = match (
        registry_service_tier,
        key_auth_defaults.and_then(|k| k.model_supports_service_tier.as_ref()),
    ) {
        (None, None) => None,
        (reg, key) => {
            let mut combined = OrderedMap::new();
            if let Some(r) = reg {
                for (k, &v) in r.iter() {
                    combined.insert(k.to_owned(), v);
                }
            }
            if let Some(kd) = key {
                for (k, &v) in kd.iter() {
                    combined.insert(k.to_owned(), v);
                }
            }
            Some(combined)
        }
    };
    let (v, s) = map_fill(
        registry_service_tier_defaults.as_ref(),
        provider.model_supports_service_tier.as_ref(),
    );
    pp.model_supports_service_tier = v;
    prov_src.insert("modelSupportsServiceTier", s);

    put_map!(
        model_supports_reasoning_summaries,
        "modelSupportsReasoningSummaries"
    );
    put_map!(model_supports_verbosity, "modelSupportsVerbosity");

    macro_rules! put_operator_only {
        ($field:ident, $key:literal) => {{
            let (val, src) = scalar(provider.$field.as_ref(), None);
            pp.$field = val;
            prov_src.insert($key, src);
        }};
    }
    put_operator_only!(
        model_auto_compact_token_limits,
        "modelAutoCompactTokenLimits"
    );
    put_operator_only!(model_suppress_synthetic_max, "modelSuppressSyntheticMax");
    put_operator_only!(
        model_reasoning_summary_delivery,
        "modelReasoningSummaryDelivery"
    );
    put_operator_only!(codex_tool_mode, "codexToolMode");
    put_operator_only!(model_adapters, "modelAdapters");
    put_operator_only!(model_thinking_display, "modelThinkingDisplay");

    let (capabilities, origins) = merge_reasoning_model_capabilities(
        entry.and_then(|e| e.model_capabilities.as_ref()),
        provider.model_capabilities.as_ref(),
    );
    pp.model_capabilities = capabilities;
    prov_src.insert(
        "modelCapabilities",
        if provider.model_capabilities.is_some() {
            StaticPolicySource::OperatorCapability
        } else if entry.and_then(|e| e.model_capabilities.as_ref()).is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        },
    );

    let (mcw, mcw_src) = if input.provider_name == "openai-apikey" {
        positive_cap_map(
            entry.and_then(|e| e.model_context_windows.as_ref()),
            provider.model_context_windows.as_ref(),
        )
    } else {
        map_fill(
            entry.and_then(|e| e.model_context_windows.as_ref()),
            provider.model_context_windows.as_ref(),
        )
    };
    pp.model_context_windows = mcw;
    prov_src.insert("modelContextWindows", mcw_src);

    let (mmi, mmi_src) = if input.provider_name == "openai-apikey" {
        positive_cap_map(
            entry.and_then(|e| e.model_max_input_tokens.as_ref()),
            provider.model_max_input_tokens.as_ref(),
        )
    } else {
        map_fill(
            entry.and_then(|e| e.model_max_input_tokens.as_ref()),
            provider.model_max_input_tokens.as_ref(),
        )
    };
    pp.model_max_input_tokens = mmi;
    prov_src.insert("modelMaxInputTokens", mmi_src);

    put_map!(reasoning_effort_map, "reasoningEffortMap");

    let (mem, mem_src) = nested_map_fill(
        entry.and_then(|e| e.model_reasoning_effort_map.as_ref()),
        provider.model_reasoning_effort_map.as_ref(),
    );
    pp.model_reasoning_effort_map = mem;
    prov_src.insert("modelReasoningEffortMap", mem_src);

    macro_rules! put_union {
        ($field:ident, $key:literal) => {{
            let (val, src) = stable_union(
                entry.and_then(|e| e.$field.as_deref()),
                provider.$field.as_deref(),
            );
            pp.$field = val;
            prov_src.insert($key, src);
        }};
    }
    put_union!(no_vision_models, "noVisionModels");
    put_union!(no_reasoning_models, "noReasoningModels");
    put_union!(no_temperature_models, "noTemperatureModels");
    put_union!(no_top_p_models, "noTopPModels");
    put_union!(no_stop_models, "noStopModels");
    put_union!(no_penalty_models, "noPenaltyModels");
    put_union!(no_json_schema_models, "noJsonSchemaModels");
    put_union!(no_structured_output_models, "noStructuredOutputModels");
    put_union!(auto_tool_choice_only_models, "autoToolChoiceOnlyModels");
    put_union!(
        preserve_reasoning_content_models,
        "preserveReasoningContentModels"
    );
    put_union!(
        requires_reasoning_placeholder_models,
        "requiresReasoningPlaceholderModels"
    );
    put_union!(reasoning_split_models, "reasoningSplitModels");
    put_union!(reasoning_details_models, "reasoningDetailsModels");
    put_union!(thinking_toggle_models, "thinkingToggleModels");
    put_union!(thinking_budget_models, "thinkingBudgetModels");

    put_scalar!(inline_think_tag_models, "inlineThinkTagModels");

    apply_direct_reasoning_effort_repairs(entry, provider, &mut pp, &mut prov_src);

    let (model, model_src) = resolve_per_model(
        input,
        entry,
        &pp,
        &prov_src,
        &origins,
        resolved_auth_mode,
        fast_off,
        registry_service_tier_defaults.as_ref(),
    );

    let (effective_alias, alias_src) = if let Some(explicit) = input.effective_alias {
        (
            Some(explicit.map(str::to_owned)),
            input
                .effective_alias_source
                .unwrap_or(StaticPolicySource::Operator),
        )
    } else if let Some(ref a) = provider.alias {
        (Some(Some(a.clone())), StaticPolicySource::Operator)
    } else if let Some(ref a) = entry.and_then(|e| e.alias.clone()) {
        (Some(Some(a.clone())), StaticPolicySource::Registry)
    } else {
        (None, StaticPolicySource::Unknown)
    };

    Ok(ResolvedModelPolicy {
        version: 1,
        provider_name: input.provider_name.to_owned(),
        model_id: input.model_id.to_owned(),
        transport_matched_registry: entry.is_some(),
        effective_alias,
        provider: pp,
        model,
        provenance: ResolvedPolicyProvenance {
            alias: alias_src,
            provider: prov_src,
            model: model_src,
        },
    })
}

fn apply_direct_reasoning_effort_repairs(
    entry: Option<&ProviderRegistryEntry>,
    provider: &ProviderConfig,
    pp: &mut ProviderConfig,
    prov_src: &mut OrderedMap<StaticPolicySource>,
) {
    let Some(e) = entry else { return };
    let Some(ref direct_models) = e.direct_reasoning_effort_models else {
        return;
    };
    for direct_model in direct_models {
        let base_budget = e.thinking_budget_models.as_deref().unwrap_or(&[]);
        let mut stale = Vec::with_capacity(base_budget.len() + 1);
        stale.push(direct_model.clone());
        stale.extend_from_slice(base_budget);
        let mut routed_stale = Vec::with_capacity(base_budget.len() + 1);
        routed_stale.extend_from_slice(base_budget);
        routed_stale.push(direct_model.clone());
        if same_string_array(provider.thinking_budget_models.as_deref(), &stale)
            || same_string_array(provider.thinking_budget_models.as_deref(), &routed_stale)
        {
            pp.thinking_budget_models = Some(base_budget.to_vec());
            prov_src.insert("thinkingBudgetModels", StaticPolicySource::Registry);
        }

        let lower = direct_model.to_lowercase();
        let explicit_efforts: Vec<(String, Vec<String>)> = provider
            .model_reasoning_efforts
            .as_ref()
            .map(|m| {
                m.iter()
                    .filter(|(k, _)| k.to_lowercase() == lower)
                    .map(|(k, v)| (k.to_owned(), v.clone()))
                    .collect()
            })
            .unwrap_or_default();
        if !explicit_efforts.is_empty() {
            let map = pp
                .model_reasoning_efforts
                .get_or_insert_with(OrderedMap::new);
            map.retain(|k, _| k.to_lowercase() != lower);
            for (k, v) in explicit_efforts {
                map.insert(k, v);
            }
        } else if let Some(val) = e
            .model_reasoning_efforts
            .as_ref()
            .and_then(|m| m.get(direct_model))
        {
            pp.model_reasoning_efforts
                .get_or_insert_with(OrderedMap::new)
                .insert(direct_model.clone(), val.clone());
        }

        let explicit_default: Vec<(String, String)> = provider
            .model_default_reasoning_efforts
            .as_ref()
            .map(|m| {
                m.iter()
                    .filter(|(k, _)| k.to_lowercase() == lower)
                    .map(|(k, v)| (k.to_owned(), v.clone()))
                    .collect()
            })
            .unwrap_or_default();
        if !explicit_default.is_empty() {
            let map = pp
                .model_default_reasoning_efforts
                .get_or_insert_with(OrderedMap::new);
            map.retain(|k, _| k.to_lowercase() != lower);
            for (k, v) in explicit_default {
                map.insert(k, v);
            }
        } else if let Some(val) = e
            .model_default_reasoning_efforts
            .as_ref()
            .and_then(|m| m.get(direct_model))
        {
            pp.model_default_reasoning_efforts
                .get_or_insert_with(OrderedMap::new)
                .insert(direct_model.clone(), val.clone());
        }

        let explicit_map: Vec<(String, OrderedMap<String>)> = provider
            .model_reasoning_effort_map
            .as_ref()
            .map(|m| {
                m.iter()
                    .filter(|(k, _)| k.to_lowercase() == lower)
                    .map(|(k, v)| (k.to_owned(), v.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let target_map = pp
            .model_reasoning_effort_map
            .get_or_insert_with(OrderedMap::new);
        target_map.retain(|k, _| k.to_lowercase() != lower);
        if !explicit_map.is_empty() {
            for (k, v) in explicit_map {
                target_map.insert(k, v);
            }
        } else {
            target_map.insert(direct_model.clone(), OrderedMap::new());
        }
    }
}
