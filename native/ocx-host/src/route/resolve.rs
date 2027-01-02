use std::collections::{HashMap, HashSet};

use crate::route::aliases::{
    decode_cold_roster_fallback, is_prototype_key, known_model_ids_for_provider,
    resolve_model_alias, resolve_provider_selector_name,
};
use crate::route::combo::{
    preserves_physical_combo_provider, resolve_combo_id, route_combo, try_route_account_namespace,
};
use crate::route::compaction::compaction_default_provider;
use crate::route::redirects::{RedirectState, finalize_route};
pub use crate::route::redirects::{
    is_denied_model, is_model_hidden, matching_denied_model, slug_equals,
};
use crate::route::{
    LEGACY_CHATGPT_PROVIDER_ID, LEGACY_OPENAI_MULTI_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID,
    POLICY_NAMESPACE, RefusalReason, RegistryCatalog, RouteConfig, RouteDecision, RouteKind,
    RouteProviderConfig, RouteRefusal, anthropic_instance_row_shape_matches, registry_catalog,
};
use crate::slug_codec::{decode_routed_model_id, encode_routed_model_id};

const MODEL_PROVIDER_PATTERNS: &[(&[&str], &[&str])] = &[
    (
        &["anthropic"],
        &["claude-", "claude-sonnet-", "claude-opus-", "claude-haiku-"],
    ),
    (&["groq"], &["llama-", "mixtral-", "gemma-"]),
];

#[derive(Debug, Clone, Default)]
pub struct RouteContext {
    pub live_cached_models: HashMap<String, Vec<String>>,
    pub remembered_live_models: HashMap<String, Vec<String>>,
    pub usable_oauth_providers: HashSet<String>,
}

pub fn is_bare_openai_family_model(model_id: &str) -> bool {
    !model_id.contains('/')
        && (model_id.starts_with("gpt-")
            || model_id.starts_with("o1-")
            || model_id.starts_with("o3-")
            || model_id.starts_with("o4-")
            || model_id == "codex-auto-review")
}

fn active_provider_entries(
    config: &RouteConfig,
) -> impl Iterator<Item = (&str, &RouteProviderConfig)> {
    config.providers.iter().filter(|(name, prov)| {
        !is_prototype_key(name)
            && *name != LEGACY_CHATGPT_PROVIDER_ID
            && prov.disabled != Some(true)
            && !(*name == "anthropic2" && anthropic_instance_row_shape_matches(name, prov))
    })
}

fn resolve_policy_profile_id(config: &RouteConfig, model_id: &str) -> Option<String> {
    if let Some(rest) = model_id.strip_prefix(&format!("{POLICY_NAMESPACE}/"))
        && !rest.is_empty()
    {
        return Some(rest.to_owned());
    }
    config.routing_profiles.iter().find_map(|(id, profile)| {
        profile
            .alias
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty() && *a == model_id)
            .map(|_| id.to_owned())
    })
}

fn check_policy_block(
    config: &RouteConfig,
    model_id: &str,
    requested_model: &str,
) -> Result<(), RouteRefusal> {
    if let Some(policy_id) = resolve_policy_profile_id(config, model_id) {
        if config.routing_profiles.contains_key(&policy_id) {
            return Err(RouteRefusal::simple(
                RefusalReason::LabRoutingProfile,
                400,
                "invalid_request_error",
                requested_model,
                format!(
                    "Routing policy profile '{policy_id}' requires Compatibility Lab (blocked: lab-routing-profile)"
                ),
            ));
        }
        return Err(RouteRefusal::simple(
            RefusalReason::UnknownRoutingPolicy,
            404,
            "invalid_request_error",
            requested_model,
            format!("Unknown routing policy: {policy_id}"),
        ));
    }
    if let Some(rest) = model_id.strip_prefix(&format!("{POLICY_NAMESPACE}/")) {
        return Err(RouteRefusal::simple(
            RefusalReason::UnknownRoutingPolicy,
            404,
            "invalid_request_error",
            requested_model,
            format!("Unknown routing policy: {rest}"),
        ));
    }
    Ok(())
}

fn try_route_explicit_provider(
    config: &RouteConfig,
    model_id: &str,
    bypass_combos: bool,
    redirect_state: &mut RedirectState,
    ctx: &RouteContext,
    registry: &RegistryCatalog,
) -> Option<Result<RouteDecision, RouteRefusal>> {
    let (requested_provider, requested_model) = model_id.split_once('/')?;
    if requested_provider.is_empty() {
        return None;
    }
    if requested_provider == "anthropic2" && !config.providers.contains_key(requested_provider) {
        return Some(Err(RouteRefusal::simple(
            RefusalReason::AnthropicSecondaryInstanceUnavailable,
            401,
            "authentication_error",
            &redirect_state.requested_model,
            "Anthropic Pool 2 requires an enabled configured provider with valid OAuth ownership",
        )));
    }
    let prov_name = match resolve_provider_selector_name(config, requested_provider, registry) {
        Ok(Some(name)) => name,
        Ok(None) => return None,
        Err(err) => return Some(Err(err)),
    };
    if matches!(
        prov_name.as_str(),
        LEGACY_CHATGPT_PROVIDER_ID | LEGACY_OPENAI_MULTI_PROVIDER_ID
    ) {
        return Some(Err(RouteRefusal::simple(
            RefusalReason::NoProviderConfigured,
            404,
            "invalid_request_error",
            &redirect_state.requested_model,
            format!("No provider configured for model: {model_id}"),
        )));
    }
    let prov = config.providers.get(&prov_name)?;
    if prov.disabled == Some(true) {
        return Some(Err(RouteRefusal::simple(
            RefusalReason::ProviderDisabled,
            404,
            "invalid_request_error",
            &redirect_state.requested_model,
            format!("Provider is disabled: {prov_name}"),
        )));
    }
    let live_cache = ctx.live_cached_models.get(&prov_name).map(Vec::as_slice);
    let known = known_model_ids_for_provider(&prov_name, prov, config, registry, live_cache);
    if known.iter().any(|id| id == model_id) {
        return Some(finalize_route(
            config,
            &prov_name,
            prov,
            model_id,
            RouteKind::ExplicitProvider,
            "explicit-provider-namespace",
            redirect_state,
            ctx,
            registry,
        ));
    }
    let decoded = match decode_routed_model_id(requested_model, known.iter().map(String::as_str)) {
        Ok(d) => d,
        Err(msg) => {
            return Some(Err(RouteRefusal::simple(
                RefusalReason::AmbiguousModelId,
                404,
                "invalid_request_error",
                &redirect_state.requested_model,
                msg,
            )));
        }
    };
    let native_model = if known.iter().any(|id| id == &decoded) {
        decoded
    } else if let Some(aliased) = resolve_model_alias(
        config,
        prov,
        &known,
        requested_model,
        Some(&prov_name),
        registry,
    ) {
        aliased
    } else if bypass_combos {
        decoded
    } else {
        let remembered = ctx
            .remembered_live_models
            .get(&prov_name)
            .map(Vec::as_slice);
        decode_cold_roster_fallback(prov, &decoded, model_id, remembered, live_cache.is_some())
    };
    Some(finalize_route(
        config,
        &prov_name,
        prov,
        &native_model,
        RouteKind::ExplicitProvider,
        "explicit-provider-namespace",
        redirect_state,
        ctx,
        registry,
    ))
}

fn try_route_known_pattern(
    config: &RouteConfig,
    model_id: &str,
    redirect_state: &mut RedirectState,
    ctx: &RouteContext,
    registry: &RegistryCatalog,
) -> Option<Result<RouteDecision, RouteRefusal>> {
    for &(provider_names, prefixes) in MODEL_PROVIDER_PATTERNS {
        if !prefixes.iter().any(|p| model_id.starts_with(p)) {
            continue;
        }
        let matching = config.providers.iter().find(|(name, prov)| {
            !is_prototype_key(name)
                && prov.disabled != Some(true)
                && provider_names.iter().any(|pn| {
                    *name == *pn
                        || name
                            .strip_prefix(pn)
                            .is_some_and(|rest| rest.starts_with('-'))
                })
        });
        if let Some((prov_name, prov)) = matching {
            return Some(finalize_route(
                config,
                prov_name,
                prov,
                model_id,
                RouteKind::ExplicitProvider,
                "model-pattern",
                redirect_state,
                ctx,
                registry,
            ));
        }
    }
    None
}

fn try_route_active_providers(
    config: &RouteConfig,
    model_id: &str,
    redirect_state: &mut RedirectState,
    ctx: &RouteContext,
    registry: &RegistryCatalog,
) -> Option<Result<RouteDecision, RouteRefusal>> {
    for (prov_name, prov) in active_provider_entries(config) {
        if let Some(default_model) = prov.default_model.as_deref()
            && (default_model == model_id || encode_routed_model_id(default_model) == model_id)
        {
            return Some(finalize_route(
                config,
                prov_name,
                prov,
                default_model,
                RouteKind::ExplicitProvider,
                "configured-default-model",
                redirect_state,
                ctx,
                registry,
            ));
        }
    }
    if let Some(res) = try_route_known_pattern(config, model_id, redirect_state, ctx, registry) {
        return Some(res);
    }
    for (prov_name, prov) in active_provider_entries(config) {
        if let Some(models) = &prov.models
            && let Some(hit) = models
                .iter()
                .map(|m| m.id())
                .find(|id| *id == model_id || encode_routed_model_id(id) == model_id)
        {
            return Some(finalize_route(
                config,
                prov_name,
                prov,
                hit,
                RouteKind::ExplicitProvider,
                "configured-model-list",
                redirect_state,
                ctx,
                registry,
            ));
        }
    }
    let mut alias_matches: Vec<(&str, &RouteProviderConfig, String, String)> = Vec::new();
    for (prov_name, prov) in active_provider_entries(config) {
        let live_cache = ctx.live_cached_models.get(prov_name).map(Vec::as_slice);
        let known = known_model_ids_for_provider(prov_name, prov, config, registry, live_cache);
        if let Some(native) =
            resolve_model_alias(config, prov, &known, model_id, Some(prov_name), registry)
        {
            let prefix = prov
                .alias
                .as_deref()
                .filter(|a| !a.is_empty())
                .unwrap_or(prov_name);
            alias_matches.push((prov_name, prov, native, format!("{prefix}/{model_id}")));
        }
    }
    if alias_matches.len() > 1 {
        let mut names: Vec<String> = alias_matches.into_iter().map(|(_, _, _, q)| q).collect();
        names.sort();
        return Some(Err(RouteRefusal::simple(
            RefusalReason::AmbiguousModelAlias,
            404,
            "invalid_request_error",
            &redirect_state.requested_model,
            format!(
                "model alias '{model_id}' is ambiguous: {}",
                names.join(", ")
            ),
        )));
    }
    alias_matches
        .into_iter()
        .next()
        .map(|(prov_name, prov, native, _)| {
            finalize_route(
                config,
                prov_name,
                prov,
                &native,
                RouteKind::ExplicitProvider,
                "model-alias",
                redirect_state,
                ctx,
                registry,
            )
        })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn route_model_recursive(
    config: &RouteConfig,
    model_id: &str,
    bypass_combos: bool,
    allow_compaction_native_fallback: bool,
    preview: bool,
    redirect_state: &mut RedirectState,
    ctx: &RouteContext,
    registry: &RegistryCatalog,
) -> Result<RouteDecision, RouteRefusal> {
    if !bypass_combos {
        check_policy_block(config, model_id, &redirect_state.requested_model)?;
    }
    if let Some(res) = try_route_account_namespace(config, model_id, redirect_state, ctx, registry)
    {
        return res;
    }
    if !bypass_combos
        && !preserves_physical_combo_provider(config)
        && let Some(combo_id) = resolve_combo_id(config, model_id)
    {
        return route_combo(
            config,
            &combo_id,
            model_id,
            preview,
            redirect_state,
            ctx,
            registry,
        );
    }
    if let Some(res) = try_route_explicit_provider(
        config,
        model_id,
        bypass_combos,
        redirect_state,
        ctx,
        registry,
    ) {
        return res;
    }
    if is_bare_openai_family_model(model_id) {
        if let Some(provider) = config.providers.get(OPENAI_CODEX_PROVIDER_ID)
            && provider.disabled != Some(true)
        {
            return finalize_route(
                config,
                OPENAI_CODEX_PROVIDER_ID,
                provider,
                model_id,
                RouteKind::Native,
                "native-family",
                redirect_state,
                ctx,
                registry,
            );
        }
        if allow_compaction_native_fallback
            && let Some((default_id, default_prov)) = compaction_default_provider(config)
        {
            return finalize_route(
                config,
                default_id,
                default_prov,
                model_id,
                RouteKind::DefaultProvider,
                "compaction-default-provider",
                redirect_state,
                ctx,
                registry,
            );
        }
        return Err(no_enabled_openai_error(
            &redirect_state.requested_model,
            model_id,
        ));
    }
    if let Some(res) = try_route_active_providers(config, model_id, redirect_state, ctx, registry) {
        return res;
    }
    let default_id = config.default_provider.as_str();
    if default_id.is_empty()
        || default_id == LEGACY_CHATGPT_PROVIDER_ID
        || is_prototype_key(default_id)
    {
        return Err(RouteRefusal::simple(
            RefusalReason::NoProviderConfigured,
            404,
            "invalid_request_error",
            &redirect_state.requested_model,
            format!("No provider configured for model: {model_id}"),
        ));
    }
    let Some(default_prov) = config.providers.get(default_id) else {
        return Err(RouteRefusal::simple(
            RefusalReason::NoProviderConfigured,
            404,
            "invalid_request_error",
            &redirect_state.requested_model,
            format!("No provider configured for model: {model_id}"),
        ));
    };
    if default_prov.disabled == Some(true) {
        return Err(RouteRefusal::simple(
            RefusalReason::DefaultProviderDisabled,
            404,
            "invalid_request_error",
            &redirect_state.requested_model,
            format!("Default provider is disabled: {default_id}"),
        ));
    }
    finalize_route(
        config,
        default_id,
        default_prov,
        model_id,
        RouteKind::DefaultProvider,
        "default-provider",
        redirect_state,
        ctx,
        registry,
    )
}

pub(crate) fn no_enabled_openai_error(requested_model: &str, model_id: &str) -> RouteRefusal {
    RouteRefusal::simple(
        RefusalReason::NoEnabledOpenAiProvider,
        404,
        "invalid_request_error",
        requested_model,
        format!(
            "Model {model_id} requires the canonical openai provider. Run: ocx provider add openai && ocx sync && ocx restart"
        ),
    )
}

pub(crate) fn route_model_with_options(
    config: &RouteConfig,
    model_id: &str,
    bypass_combos: bool,
    allow_compaction_native_fallback: bool,
    preview: bool,
    ctx: &RouteContext,
) -> Result<RouteDecision, RouteRefusal> {
    let mut redirect_state = RedirectState {
        visited: HashSet::new(),
        edges: 0,
        requested_model: model_id.to_owned(),
    };
    route_model_recursive(
        config,
        model_id,
        bypass_combos,
        allow_compaction_native_fallback,
        preview,
        &mut redirect_state,
        ctx,
        registry_catalog(),
    )
}

pub fn route_model(config: &RouteConfig, model_id: &str) -> Result<RouteDecision, RouteRefusal> {
    route_model_with_context(config, model_id, &RouteContext::default())
}

pub fn route_model_with_context(
    config: &RouteConfig,
    model_id: &str,
    ctx: &RouteContext,
) -> Result<RouteDecision, RouteRefusal> {
    route_model_with_options(config, model_id, false, false, false, ctx)
}

pub fn preview_route_model(
    config: &RouteConfig,
    model_id: &str,
    ctx: &RouteContext,
) -> Result<RouteDecision, RouteRefusal> {
    route_model_with_options(config, model_id, false, false, true, ctx)
}
