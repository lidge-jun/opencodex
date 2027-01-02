//! Per-model policy resolution and provenance calculation.
//! Split from `resolve.rs` to keep every file concise and focused.

use crate::definition::{
    InboundWire, ModelCapabilities, ProviderAuthKind, ProviderConfig, ProviderRegistryEntry,
};
use crate::destination::is_canonical_openai_forward_provider;
use crate::ordered_map::OrderedMap;
use crate::resolve::{ResolveModelPolicyInput, ResolvedPerModelStaticPolicy};
use crate::resolve_merge::{
    StaticPolicySource, anthropic_family_context_window, is_model_adapter_override_allowed,
    legacy_model_source, legacy_model_value, model_in_list, pinned_wire_adapter, wire_default,
    without_blind_model_image_input,
};
use crate::resolve_reasoning::{
    CapabilityOriginMap, REASONING_CAPABILITY_FIELDS, RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS,
    declared_model_capabilities, exact_model_capability, reasoning_capabilities_from_config,
};

#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_per_model(
    input: &ResolveModelPolicyInput<'_>,
    entry: Option<&ProviderRegistryEntry>,
    pp: &ProviderConfig,
    prov_src: &OrderedMap<StaticPolicySource>,
    origins: &CapabilityOriginMap,
    resolved_auth_mode: Option<ProviderAuthKind>,
    fast_off: bool,
    registry_service_tier_defaults: Option<&OrderedMap<bool>>,
) -> (ResolvedPerModelStaticPolicy, OrderedMap<StaticPolicySource>) {
    let provider = input.provider;
    let model_id = input.model_id;
    let inbound = input.inbound_wire.unwrap_or(InboundWire::Responses);
    let normalized_model_id = model_id.trim().to_lowercase();

    let pin = pinned_wire_adapter(input.provider_name, model_id, provider);
    let registry_wire = wire_default(
        entry
            .and_then(|e| e.model_wire_defaults.as_ref())
            .and_then(|m| m.get(&normalized_model_id)),
        provider,
        entry,
        inbound,
        resolved_auth_mode,
    );
    let explicit_wire = provider
        .model_adapters
        .as_ref()
        .and_then(|m| m.get(model_id))
        .filter(|w| is_model_adapter_override_allowed(w))
        .cloned();
    let canonical_forward = is_canonical_openai_forward_provider(
        &provider.adapter,
        resolved_auth_mode,
        &provider.base_url,
    );
    let adapter = if let Some(p) = pin {
        p.to_owned()
    } else if !canonical_forward {
        explicit_wire
            .clone()
            .or_else(|| registry_wire.clone())
            .unwrap_or_else(|| pp.adapter.clone())
    } else {
        pp.adapter.clone()
    };
    let adapter_src = if pin.is_some() {
        StaticPolicySource::HardPin
    } else if explicit_wire.is_some() && !canonical_forward {
        StaticPolicySource::Operator
    } else if registry_wire.is_some() && !canonical_forward {
        StaticPolicySource::Registry
    } else {
        StaticPolicySource::ProviderDefault
    };

    let capability_modalities = input
        .model_capabilities
        .and_then(|c| c.input_modalities.as_ref())
        .filter(|v| !v.is_empty())
        .cloned();
    let model_input_modalities = capability_modalities
        .clone()
        .or_else(|| legacy_model_value(pp.model_input_modalities.as_ref(), model_id).cloned())
        .or_else(|| {
            without_blind_model_image_input(
                pp.input_modalities.as_deref(),
                pp.no_vision_models.as_deref(),
                model_id,
            )
        });

    let exact_cw = legacy_model_value(pp.model_context_windows.as_ref(), model_id).copied();
    let family_cw = if pp.adapter == "anthropic" {
        anthropic_family_context_window(pp.model_context_windows.as_ref(), model_id)
    } else {
        None
    };
    let model_context_window = exact_cw.or(family_cw).or(pp.context_window);

    let exact_max_in = legacy_model_value(pp.model_max_input_tokens.as_ref(), model_id).copied();
    let model_max_input_tokens = match (exact_max_in, model_context_window) {
        (Some(mi), Some(cw)) => Some(mi.min(cw)),
        (mi, _) => mi,
    };

    let exact_max_out = legacy_model_value(pp.model_max_output_tokens.as_ref(), model_id).copied();
    let model_max_output_tokens = exact_max_out.or(pp.default_max_output_tokens);

    let reasoning = reasoning_capabilities_from_config(pp, model_id, input.model_capabilities);

    let model_reasoning_efforts = if reasoning.supports_reasoning_effort == Some(false) {
        Some(Vec::new())
    } else {
        legacy_model_value(pp.model_reasoning_efforts.as_ref(), model_id)
            .cloned()
            .or_else(|| pp.reasoning_efforts.clone())
    };
    let default_reasoning_effort = if reasoning.supports_reasoning_effort != Some(false) {
        legacy_model_value(pp.model_default_reasoning_efforts.as_ref(), model_id).cloned()
    } else {
        None
    };
    let supports_reasoning_summaries =
        legacy_model_value(pp.model_supports_reasoning_summaries.as_ref(), model_id)
            .copied()
            .or_else(|| {
                legacy_model_value(pp.model_reasoning_summary_delivery.as_ref(), model_id)
                    .map(|_| true)
            });
    let supports_verbosity = legacy_model_value(pp.model_supports_verbosity.as_ref(), model_id)
        .copied()
        .or(pp.supports_verbosity);
    let supports_service_tier = if fast_off {
        Some(false)
    } else {
        legacy_model_value(pp.model_supports_service_tier.as_ref(), model_id)
            .copied()
            .or(pp.supports_service_tier)
    };
    let supports_responses_custom_tools = input
        .model_capabilities
        .and_then(|c| c.responses_custom_tools)
        .or(pp.supports_responses_custom_tools);
    let responses_output_encrypted_content = input
        .model_capabilities
        .and_then(|c| c.responses_output_encrypted_content)
        .or_else(|| {
            exact_model_capability(
                pp.model_capabilities.as_ref(),
                model_id,
                "responsesOutputEncryptedContent",
            )
        });
    let responses_web_search_content_types = input
        .model_capabilities
        .and_then(|c| c.responses_web_search_content_types)
        .or_else(|| {
            exact_model_capability(
                pp.model_capabilities.as_ref(),
                model_id,
                "responsesWebSearchContentTypes",
            )
        });
    let fast_tier_description = if supports_service_tier == Some(true) {
        entry.and_then(|e| e.fast_tier_description.clone())
    } else {
        None
    };
    let direct_reasoning_effort = entry
        .and_then(|e| e.direct_reasoning_effort_models.as_deref())
        .is_some_and(|list| list.iter().any(|m| m == model_id))
        .then_some(true);
    let responses_upstream_streaming = entry
        .and_then(|e| e.model_responses_upstream_streaming.as_ref())
        .and_then(|m| m.get(&normalized_model_id))
        .copied();
    let responses_terminal_repair = entry
        .and_then(|e| e.model_responses_terminal_repair.as_ref())
        .and_then(|m| m.get(&normalized_model_id))
        .cloned();

    let mut m_src: OrderedMap<StaticPolicySource> = OrderedMap::new();
    m_src.insert("adapter", adapter_src);
    let op_declared = declared_model_capabilities(provider.model_capabilities.as_ref(), model_id);
    let reg_declared =
        declared_model_capabilities(entry.and_then(|e| e.model_capabilities.as_ref()), model_id);
    for &field in REASONING_CAPABILITY_FIELDS {
        let src = if reasoning.field(field).is_none() {
            StaticPolicySource::Unknown
        } else if model_in_list(provider.no_reasoning_models.as_deref(), model_id) {
            StaticPolicySource::Operator
        } else if model_in_list(
            entry.and_then(|e| e.no_reasoning_models.as_deref()),
            model_id,
        ) {
            StaticPolicySource::Registry
        } else if input
            .model_capabilities
            .and_then(|c| cap_reasoning_field(c, field))
            .is_some()
            || op_declared
                .as_ref()
                .and_then(|c| cap_reasoning_field(c, field))
                .is_some()
        {
            StaticPolicySource::OperatorCapability
        } else if reg_declared
            .as_ref()
            .and_then(|c| cap_reasoning_field(c, field))
            .is_some()
        {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Operator
        };
        m_src.insert(field, src);
    }

    let model_or_provider = |op_map: Option<&OrderedMap<f64>>,
                             reg_map: Option<&OrderedMap<f64>>,
                             op_def: Option<f64>,
                             reg_def: Option<f64>| {
        let exact = legacy_model_source(op_map, reg_map, model_id);
        if exact != StaticPolicySource::Unknown {
            exact
        } else if op_def.is_some() {
            StaticPolicySource::Operator
        } else if reg_def.is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        }
    };

    let mut cw_src = model_or_provider(
        provider.model_context_windows.as_ref(),
        entry.and_then(|e| e.model_context_windows.as_ref()),
        provider.context_window,
        entry.and_then(|e| e.context_window),
    );
    if cw_src == StaticPolicySource::Unknown && family_cw.is_some() {
        cw_src =
            if anthropic_family_context_window(provider.model_context_windows.as_ref(), model_id)
                .is_some()
            {
                StaticPolicySource::Operator
            } else {
                StaticPolicySource::Registry
            };
    }
    m_src.insert("contextWindow", cw_src);

    let mod_src = if capability_modalities.is_some() {
        StaticPolicySource::OperatorCapability
    } else {
        let exact = legacy_model_source(
            provider.model_input_modalities.as_ref(),
            entry.and_then(|e| e.model_input_modalities.as_ref()),
            model_id,
        );
        if exact != StaticPolicySource::Unknown {
            exact
        } else if provider.input_modalities.is_some() {
            StaticPolicySource::Operator
        } else if pp.input_modalities.is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        }
    };
    m_src.insert("inputModalities", mod_src);

    m_src.insert(
        "maxInputTokens",
        legacy_model_source(
            provider.model_max_input_tokens.as_ref(),
            entry.and_then(|e| e.model_max_input_tokens.as_ref()),
            model_id,
        ),
    );
    m_src.insert(
        "maxOutputTokens",
        model_or_provider(
            provider.model_max_output_tokens.as_ref(),
            entry.and_then(|e| e.model_max_output_tokens.as_ref()),
            provider.default_max_output_tokens,
            entry.and_then(|e| e.default_max_output_tokens),
        ),
    );

    let eff_exact = legacy_model_source(
        provider.model_reasoning_efforts.as_ref(),
        entry.and_then(|e| e.model_reasoning_efforts.as_ref()),
        model_id,
    );
    m_src.insert(
        "reasoningEfforts",
        if eff_exact != StaticPolicySource::Unknown {
            eff_exact
        } else if provider.reasoning_efforts.is_some() {
            StaticPolicySource::Operator
        } else if entry.and_then(|e| e.reasoning_efforts.as_ref()).is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        },
    );
    m_src.insert(
        "defaultReasoningEffort",
        legacy_model_source(
            provider.model_default_reasoning_efforts.as_ref(),
            entry.and_then(|e| e.model_default_reasoning_efforts.as_ref()),
            model_id,
        ),
    );

    let mut sum_src = legacy_model_source(
        provider.model_supports_reasoning_summaries.as_ref(),
        entry.and_then(|e| e.model_supports_reasoning_summaries.as_ref()),
        model_id,
    );
    if sum_src == StaticPolicySource::Unknown
        && legacy_model_value(provider.model_reasoning_summary_delivery.as_ref(), model_id)
            .is_some()
    {
        sum_src = StaticPolicySource::Operator;
    }
    m_src.insert("supportsReasoningSummaries", sum_src);

    let verb_exact = legacy_model_source(
        provider.model_supports_verbosity.as_ref(),
        entry.and_then(|e| e.model_supports_verbosity.as_ref()),
        model_id,
    );
    m_src.insert(
        "supportsVerbosity",
        if verb_exact != StaticPolicySource::Unknown {
            verb_exact
        } else if provider.supports_verbosity.is_some() {
            StaticPolicySource::Operator
        } else if entry.and_then(|e| e.supports_verbosity).is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        },
    );

    let exact_st_src = legacy_model_source(
        provider.model_supports_service_tier.as_ref(),
        registry_service_tier_defaults,
        model_id,
    );
    m_src.insert(
        "supportsServiceTier",
        if !fast_off && exact_st_src != StaticPolicySource::Unknown {
            exact_st_src
        } else {
            prov_src
                .get("supportsServiceTier")
                .copied()
                .unwrap_or(StaticPolicySource::Unknown)
        },
    );
    m_src.insert(
        "supportsResponsesCustomTools",
        if input
            .model_capabilities
            .and_then(|c| c.responses_custom_tools)
            .is_some()
        {
            StaticPolicySource::OperatorCapability
        } else {
            prov_src
                .get("supportsResponsesCustomTools")
                .copied()
                .unwrap_or(StaticPolicySource::Unknown)
        },
    );

    for &field in RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS {
        let from_input = input
            .model_capabilities
            .and_then(|c| cap_response_field(c, field));
        let src = if from_input.is_some() {
            StaticPolicySource::OperatorCapability
        } else {
            let from_pp = pp
                .model_capabilities
                .as_ref()
                .and_then(|m| m.get(model_id))
                .and_then(|c| cap_response_field(c, field));
            if from_pp.is_none() {
                StaticPolicySource::Unknown
            } else if origins.is_inherited(model_id, field, from_pp) {
                StaticPolicySource::Registry
            } else {
                StaticPolicySource::OperatorCapability
            }
        };
        m_src.insert(field, src);
    }

    m_src.insert(
        "responsesUpstreamStreaming",
        if responses_upstream_streaming.is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        },
    );
    m_src.insert(
        "responsesTerminalRepair",
        if responses_terminal_repair.is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        },
    );
    m_src.insert(
        "fastTierDescription",
        if fast_tier_description.is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        },
    );
    m_src.insert(
        "directReasoningEffort",
        if direct_reasoning_effort.is_some() {
            StaticPolicySource::Registry
        } else {
            StaticPolicySource::Unknown
        },
    );

    let model = ResolvedPerModelStaticPolicy {
        adapter,
        reasoning,
        context_window: model_context_window,
        input_modalities: model_input_modalities,
        max_input_tokens: model_max_input_tokens,
        max_output_tokens: model_max_output_tokens,
        reasoning_efforts: model_reasoning_efforts,
        default_reasoning_effort,
        supports_reasoning_summaries,
        supports_verbosity,
        supports_service_tier,
        supports_responses_custom_tools,
        responses_output_encrypted_content,
        responses_web_search_content_types,
        fast_tier_description,
        direct_reasoning_effort,
        responses_upstream_streaming,
        responses_terminal_repair,
    };
    (model, m_src)
}

fn cap_reasoning_field(cap: &ModelCapabilities, field: &str) -> Option<bool> {
    match field {
        "supportsReasoning" => cap.supports_reasoning,
        "supportsThinkingToggle" => cap.supports_thinking_toggle,
        "supportsReasoningEffort" => cap.supports_reasoning_effort,
        "defaultThinkingEnabled" => cap.default_thinking_enabled,
        _ => None,
    }
}

fn cap_response_field(cap: &ModelCapabilities, field: &str) -> Option<bool> {
    match field {
        "responsesOutputEncryptedContent" => cap.responses_output_encrypted_content,
        "responsesWebSearchContentTypes" => cap.responses_web_search_content_types,
        _ => None,
    }
}
