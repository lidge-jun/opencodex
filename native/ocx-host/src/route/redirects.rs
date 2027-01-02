use std::collections::HashSet;

use crate::route::aliases::is_prototype_key;
use crate::route::destination::resolve_routed_provider;
use crate::route::resolve::{RouteContext, route_model_recursive};
use crate::route::{
    MODEL_DENIED_WIRE_TYPE, OPENAI_CODEX_PROVIDER_ID, RefusalReason, RegistryCatalog, RouteConfig,
    RouteDecision, RouteKind, RouteProviderConfig, RouteRefusal, RouteRefusalDetails,
    anthropic_instance_row_shape_matches, provider_codex_account_mode,
    provider_matches_registry_transport_with_static_guards,
};
use crate::slug_codec::routed_slug;

const MAX_BLOCKED_MODEL_REDIRECT_EDGES: usize = 5;

pub(crate) struct RedirectState {
    pub(crate) visited: HashSet<String>,
    pub(crate) edges: usize,
    pub(crate) requested_model: String,
}

pub fn slug_equals(stored: &str, provider: &str, model_id: &str) -> bool {
    stored == format!("{provider}/{model_id}") || stored == routed_slug(provider, model_id)
}

pub fn matching_denied_model<'a>(
    denied_models: &'a [String],
    provider_name: &str,
    model_id: &str,
) -> Option<&'a str> {
    denied_models.iter().find_map(|raw| {
        let value = raw.trim();
        if value.is_empty() {
            return None;
        }
        let matched = if value.contains('/') {
            slug_equals(value, provider_name, model_id)
        } else {
            !model_id.contains('/') && value == model_id
        };
        matched.then_some(raw.as_str())
    })
}

pub fn is_denied_model(denied_models: &[String], provider_name: &str, model_id: &str) -> bool {
    matching_denied_model(denied_models, provider_name, model_id).is_some()
}

pub fn is_model_hidden(config: &RouteConfig, provider_name: &str, model_id: &str) -> bool {
    config.disabled_models.iter().any(|raw| {
        let value = raw.trim();
        if value.is_empty() {
            return false;
        }
        if value.contains('/') {
            slug_equals(value, provider_name, model_id)
        } else {
            provider_name == OPENAI_CODEX_PROVIDER_ID
                && !model_id.contains('/')
                && value == model_id
        }
    })
}

pub(crate) fn resolve_blocked_model_redirect<'a>(
    config: &'a RouteConfig,
    key: &str,
) -> Option<&'a str> {
    (!is_prototype_key(key))
        .then(|| config.blocked_model_redirects.get(key).map(String::as_str))
        .flatten()
}

fn is_provider_api_key_paused(provider: &RouteProviderConfig, auth_mode: &str) -> bool {
    if matches!(auth_mode, "oauth" | "forward" | "local") {
        return false;
    }
    if provider.api_key_paused == Some(true) {
        return true;
    }
    let Some(pool) = provider.api_key_pool.as_deref() else {
        return false;
    };
    if pool.is_empty() {
        return false;
    }
    if pool.iter().all(|e| e.disabled == Some(true)) {
        return true;
    }
    let Some(reference) = provider.api_key.as_deref().filter(|k| !k.trim().is_empty()) else {
        return false;
    };
    pool.iter()
        .any(|e| e.disabled == Some(true) && e.key == reference)
        && !pool
            .iter()
            .any(|e| e.disabled != Some(true) && e.key == reference)
}

pub(crate) fn cross_provider_redirect_target<'a>(
    config: &'a RouteConfig,
    provider_name: &str,
    value: Option<&'a str>,
    registry: &RegistryCatalog,
    ctx: &RouteContext,
) -> Option<&'a str> {
    let value = value?;
    let (target_provider, _) = value.split_once('/')?;
    if target_provider.is_empty()
        || target_provider == provider_name
        || is_prototype_key(target_provider)
    {
        return None;
    }
    let configured = config.providers.get(target_provider)?;
    if configured.disabled == Some(true) {
        return None;
    }
    let effective = resolve_routed_provider(target_provider, configured, registry, value).ok()?;
    let reg_entry = provider_matches_registry_transport_with_static_guards(
        target_provider,
        configured,
        registry,
    )
    .then(|| registry.find(target_provider))
    .flatten();
    let auth_mode = effective
        .auth_mode
        .as_deref()
        .or_else(|| reg_entry.map(|e| e.auth_kind.as_str()))
        .unwrap_or("key");
    if auth_mode == "forward" {
        return None;
    }
    if auth_mode == "oauth" {
        if reg_entry.map(|e| e.auth_kind.as_str()) != Some("oauth") {
            return None;
        }
        return ctx
            .usable_oauth_providers
            .contains(target_provider)
            .then_some(value);
    }
    if is_provider_api_key_paused(configured, auth_mode) {
        return None;
    }
    let has_key = configured
        .api_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty());
    let is_vertex_key = auth_mode == "key"
        && effective.adapter == "google"
        && effective.google_mode.as_deref() == Some("vertex");
    (auth_mode == "local" || effective.key_optional || has_key || is_vertex_key).then_some(value)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn finalize_route(
    config: &RouteConfig,
    provider_name: &str,
    provider: &RouteProviderConfig,
    model_id: &str,
    route_kind: RouteKind,
    route_reason: &str,
    redirect_state: &mut RedirectState,
    ctx: &RouteContext,
    registry: &RegistryCatalog,
) -> Result<RouteDecision, RouteRefusal> {
    if provider_name == "anthropic2"
        && provider.auth_mode.as_deref() == Some("oauth")
        && !anthropic_instance_row_shape_matches(provider_name, provider)
    {
        return Err(RouteRefusal::simple(
            RefusalReason::AnthropicSecondaryInstanceUnavailable,
            401,
            "authentication_error",
            &redirect_state.requested_model,
            "Anthropic Pool 2 requires an enabled configured provider with valid OAuth ownership",
        ));
    }
    let qualified_key = format!("{provider_name}/{model_id}");
    let qualified = resolve_blocked_model_redirect(config, &qualified_key);
    let bare = resolve_blocked_model_redirect(config, model_id);
    let cross_target =
        cross_provider_redirect_target(config, provider_name, qualified, registry, ctx)
            .or_else(|| cross_provider_redirect_target(config, provider_name, bare, registry, ctx));
    if let Some(target) = cross_target {
        if route_kind == RouteKind::ExplicitAccount {
            return Err(RouteRefusal::simple(
                RefusalReason::RedirectPinnedAccountEscape,
                400,
                "invalid_request_error",
                &redirect_state.requested_model,
                "Blocked model redirect cannot leave a pinned account route",
            ));
        }
        if !redirect_state.visited.insert(qualified_key.clone()) {
            return Err(RouteRefusal::simple(
                RefusalReason::RedirectCycle,
                400,
                "invalid_request_error",
                &redirect_state.requested_model,
                format!("Blocked model redirect cycle detected: {qualified_key}"),
            ));
        }
        if redirect_state.edges >= MAX_BLOCKED_MODEL_REDIRECT_EDGES {
            return Err(RouteRefusal::simple(
                RefusalReason::RedirectMaxDepth,
                400,
                "invalid_request_error",
                &redirect_state.requested_model,
                format!(
                    "Blocked model redirect exceeded maximum redirect depth ({MAX_BLOCKED_MODEL_REDIRECT_EDGES})"
                ),
            ));
        }
        redirect_state.edges += 1;
        let mut target_route = route_model_recursive(
            config,
            target,
            true,
            false,
            false,
            redirect_state,
            ctx,
            registry,
        )?;
        target_route.route_reason = "blocked-model-redirect".to_owned();
        target_route.credential_domain_rewrite = true;
        return Ok(target_route);
    }
    let (effective_model_id, effective_reason) = match bare {
        Some(rewritten) => (rewritten, "blocked-model-redirect"),
        None => (model_id, route_reason),
    };
    if let Some(entry) =
        matching_denied_model(&config.denied_models, provider_name, effective_model_id)
    {
        return Err(RouteRefusal::simple(
            RefusalReason::ModelDenied,
            403,
            MODEL_DENIED_WIRE_TYPE,
            &redirect_state.requested_model,
            format!(
                "model {} is denied by this proxy's deniedModels policy",
                redirect_state.requested_model
            ),
        )
        .with_wire_code(Some(MODEL_DENIED_WIRE_TYPE))
        .with_details(RouteRefusalDetails {
            resets_at_secs: None,
            denied_provider: Some(provider_name.to_owned()),
            denied_model: Some(effective_model_id.to_owned()),
            policy_entry: Some(entry.to_owned()),
        }));
    }
    let effective = resolve_routed_provider(
        provider_name,
        provider,
        registry,
        &redirect_state.requested_model,
    )?;
    Ok(RouteDecision {
        provider_id: provider_name.to_owned(),
        actual_model: effective_model_id.to_owned(),
        route_kind,
        route_reason: effective_reason.to_owned(),
        effective_adapter: effective.adapter,
        effective_base_url: effective.base_url,
        effective_auth_mode: effective.auth_mode,
        effective_google_mode: effective.google_mode,
        codex_account_mode: provider_codex_account_mode(provider_name, provider, registry),
        codex_account_id: None,
        codex_account_namespace: None,
        combo_id: None,
        credential_domain_rewrite: false,
        hidden_in_catalog: is_model_hidden(config, provider_name, effective_model_id),
    })
}
