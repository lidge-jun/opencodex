use std::collections::HashSet;

use crate::route::aliases::{is_prototype_key, resolve_provider_selector_name};
use crate::route::destination::is_canonical_openai_account_provider;
use crate::route::redirects::{
    RedirectState, cross_provider_redirect_target, finalize_route, resolve_blocked_model_redirect,
};
use crate::route::resolve::{
    RouteContext, is_bare_openai_family_model, no_enabled_openai_error, route_model_recursive,
};
use crate::route::{
    COMBO_NAMESPACE, MAIN_CODEX_ACCOUNT_ID, MAIN_CODEX_ACCOUNT_NAMESPACE_TARGET,
    OPENAI_CODEX_PROVIDER_ID, RefusalReason, RegistryCatalog, RouteComboTarget, RouteConfig,
    RouteDecision, RouteKind, RouteRefusal,
};

pub fn lookup_codex_account_namespace(config: &RouteConfig, namespace: &str) -> Option<String> {
    if is_prototype_key(namespace) {
        return None;
    }
    config.codex_account_namespaces.get(namespace).map(|id| {
        if id == MAIN_CODEX_ACCOUNT_NAMESPACE_TARGET || id == MAIN_CODEX_ACCOUNT_ID {
            MAIN_CODEX_ACCOUNT_ID.to_owned()
        } else {
            id.clone()
        }
    })
}

pub(crate) fn try_route_account_namespace(
    config: &RouteConfig,
    model_id: &str,
    redirect_state: &mut RedirectState,
    ctx: &RouteContext,
    registry: &RegistryCatalog,
) -> Option<Result<RouteDecision, RouteRefusal>> {
    let (namespace, native_model) = model_id.split_once('/')?;
    if namespace.is_empty() {
        return None;
    }
    let account_id = lookup_codex_account_namespace(config, namespace)?;
    if !is_bare_openai_family_model(native_model) {
        return Some(Err(RouteRefusal::simple(
            RefusalReason::InvalidAccountNamespaceModel,
            404,
            "invalid_request_error",
            &redirect_state.requested_model,
            format!("Codex account namespace {namespace} only supports native OpenAI model ids"),
        )));
    }
    let Some(provider) = config.providers.get(OPENAI_CODEX_PROVIDER_ID) else {
        return Some(Err(no_enabled_openai_error(
            &redirect_state.requested_model,
            native_model,
        )));
    };
    if provider.disabled == Some(true) || !is_canonical_openai_account_provider(provider) {
        return Some(Err(no_enabled_openai_error(
            &redirect_state.requested_model,
            native_model,
        )));
    }
    let account_qualified = resolve_blocked_model_redirect(config, model_id);
    if cross_provider_redirect_target(
        config,
        OPENAI_CODEX_PROVIDER_ID,
        account_qualified,
        registry,
        ctx,
    )
    .is_some()
    {
        return Some(Err(RouteRefusal::simple(
            RefusalReason::RedirectPinnedAccountEscape,
            400,
            "invalid_request_error",
            &redirect_state.requested_model,
            "Blocked model redirect cannot leave a pinned account route",
        )));
    }
    Some(
        finalize_route(
            config,
            OPENAI_CODEX_PROVIDER_ID,
            provider,
            native_model,
            RouteKind::ExplicitAccount,
            "account-namespace",
            redirect_state,
            ctx,
            registry,
        )
        .map(|mut decision| {
            decision.codex_account_mode = Some("pool".to_owned());
            decision.codex_account_id = Some(account_id);
            decision.codex_account_namespace = Some(namespace.to_owned());
            decision
        }),
    )
}

pub fn preserves_physical_combo_provider(config: &RouteConfig) -> bool {
    config.providers.contains_key(COMBO_NAMESPACE) && config.combos.is_empty()
}

pub fn resolve_combo_id(config: &RouteConfig, model_id: &str) -> Option<String> {
    if let Some(rest) = model_id.strip_prefix(&format!("{COMBO_NAMESPACE}/"))
        && !rest.is_empty()
    {
        return Some(rest.to_owned());
    }
    config.combos.iter().find_map(|(id, combo)| {
        combo
            .alias
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty() && *a == model_id)
            .map(|_| id.to_owned())
    })
}

fn route_combo_target_enabled(
    config: &RouteConfig,
    target: &RouteComboTarget,
    registry: &RegistryCatalog,
) -> Result<bool, RouteRefusal> {
    if lookup_codex_account_namespace(config, &target.provider).is_some() {
        return Ok(is_bare_openai_family_model(&target.model)
            && config
                .providers
                .get(OPENAI_CODEX_PROVIDER_ID)
                .is_some_and(|p| {
                    p.disabled != Some(true) && is_canonical_openai_account_provider(p)
                }));
    }
    let resolved = resolve_provider_selector_name(config, &target.provider, registry)?;
    Ok(resolved.is_some_and(|name| {
        config
            .providers
            .get(&name)
            .is_some_and(|p| p.disabled != Some(true))
    }))
}

fn combo_target_is_denied(
    config: &RouteConfig,
    target: &RouteComboTarget,
    ctx: &RouteContext,
    registry: &RegistryCatalog,
) -> bool {
    let selector = format!("{}/{}", target.provider, target.model);
    let mut probe = RedirectState {
        visited: HashSet::new(),
        edges: 0,
        requested_model: selector.clone(),
    };
    matches!(
        route_model_recursive(config, &selector, true, false, true, &mut probe, ctx, registry),
        Err(refusal) if refusal.reason == RefusalReason::ModelDenied
    )
}

pub(crate) fn route_combo(
    config: &RouteConfig,
    combo_id: &str,
    model_id: &str,
    preview: bool,
    redirect_state: &mut RedirectState,
    ctx: &RouteContext,
    registry: &RegistryCatalog,
) -> Result<RouteDecision, RouteRefusal> {
    let Some(combo) = config.combos.get(combo_id) else {
        return Err(RouteRefusal::simple(
            RefusalReason::UnknownCombo,
            404,
            "invalid_request_error",
            model_id,
            format!("Unknown combo: {combo_id}"),
        ));
    };
    let mut enabled: Vec<&RouteComboTarget> = Vec::new();
    for target in &combo.targets {
        if route_combo_target_enabled(config, target, registry)? {
            enabled.push(target);
        }
    }
    let picked = if !config.denied_models.is_empty() {
        enabled
            .iter()
            .copied()
            .find(|t| !combo_target_is_denied(config, t, ctx, registry))
            .or_else(|| enabled.first().copied())
    } else {
        enabled.first().copied()
    };
    let Some(target) = picked else {
        return Err(RouteRefusal::simple(
            RefusalReason::NoAvailableComboTargets,
            404,
            "invalid_request_error",
            model_id,
            format!("No available targets for combo: {combo_id}"),
        ));
    };
    let concrete = format!("{}/{}", target.provider, target.model);
    let mut routed = route_model_recursive(
        config,
        &concrete,
        true,
        false,
        preview,
        redirect_state,
        ctx,
        registry,
    )?;
    routed.route_kind = RouteKind::Combo;
    if routed.route_reason != "blocked-model-redirect" {
        routed.route_reason = "combo-pick".to_owned();
    }
    routed.combo_id = Some(combo_id.to_owned());
    Ok(routed)
}
