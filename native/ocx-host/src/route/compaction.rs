use crate::route::aliases::is_prototype_key;
use crate::route::destination::{is_canonical_openai_forward_provider, normalized_strict_base_url};
use crate::route::resolve::{RouteContext, route_model_with_options};
use crate::route::{
    LEGACY_CHATGPT_PROVIDER_ID, LEGACY_OPENAI_MULTI_PROVIDER_ID, OPENAI_API_BASE_URL,
    OPENAI_API_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID, RouteConfig, RouteDecision,
    RouteProviderConfig, RouteRefusal,
};

pub fn route_compaction_model(
    config: &RouteConfig,
    model_id: &str,
) -> Result<RouteDecision, RouteRefusal> {
    route_compaction_model_with_context(config, model_id, &RouteContext::default())
}

pub fn route_compaction_model_with_context(
    config: &RouteConfig,
    model_id: &str,
    ctx: &RouteContext,
) -> Result<RouteDecision, RouteRefusal> {
    route_model_with_options(config, model_id, false, true, false, ctx)
}

pub(crate) fn compaction_default_provider(
    config: &RouteConfig,
) -> Option<(&str, &RouteProviderConfig)> {
    let default_id = config.default_provider.as_str();
    if default_id.is_empty()
        || is_prototype_key(default_id)
        || matches!(
            default_id,
            OPENAI_CODEX_PROVIDER_ID | LEGACY_CHATGPT_PROVIDER_ID | LEGACY_OPENAI_MULTI_PROVIDER_ID
        )
    {
        return None;
    }
    let provider = config.providers.get(default_id)?;
    if provider.disabled == Some(true) {
        return None;
    }
    Some((default_id, provider))
}

pub fn supports_native_responses_compact_endpoint(
    provider_name: &str,
    provider: &RouteProviderConfig,
) -> bool {
    if is_canonical_openai_forward_provider(provider) {
        return true;
    }
    if provider.adapter == "openai-responses"
        && provider.supports_native_compact_endpoint == Some(true)
        && provider.auth_mode.as_deref() != Some("oauth")
    {
        return true;
    }
    provider_name == OPENAI_API_PROVIDER_ID
        && provider.adapter == "openai-responses"
        && normalized_strict_base_url(&provider.base_url).as_deref() == Some(OPENAI_API_BASE_URL)
}
