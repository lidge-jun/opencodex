//! OpenRouter provider-routing validation and `provider` block preservation.
//! Mirrors `src/providers/openrouter-routing.ts`.

use std::collections::HashSet;

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

use crate::definition::ProviderConfig;
use crate::destination::is_canonical_openrouter_target;
use crate::ordered_map::OrderedMap;

const MAX_PROVIDER_SLUGS: usize = 64;
const MAX_SLUG_LEN: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OpenRouterProviderRouting {
    pub order: Option<Vec<String>>,
    pub only: Option<Vec<String>>,
    pub allow_fallbacks: Option<bool>,
}

pub fn openrouter_routing_preference_error(
    pref: &OpenRouterProviderRouting,
    field: &str,
) -> Option<String> {
    for (list_name, list_opt) in [("order", &pref.order), ("only", &pref.only)] {
        let Some(list) = list_opt else { continue };
        if list.is_empty() || list.len() > MAX_PROVIDER_SLUGS {
            return Some(format!(
                "{field}.{list_name} must contain 1-{MAX_PROVIDER_SLUGS} provider slugs"
            ));
        }
        let mut seen = HashSet::new();
        for slug in list {
            if slug.trim().is_empty() || slug.trim() != slug || slug.len() > MAX_SLUG_LEN {
                return Some(format!(
                    "{field}.{list_name} must contain nonblank trimmed provider slugs up to {MAX_SLUG_LEN} characters"
                ));
            }
            if !seen.insert(slug.as_str()) {
                return Some(format!(
                    "{field}.{list_name} must not contain duplicate provider slugs"
                ));
            }
        }
    }
    if pref.order.is_none() && pref.only.is_none() && pref.allow_fallbacks.is_none() {
        return Some(format!(
            "{field} must define order, only, or allowFallbacks"
        ));
    }
    None
}

pub fn openrouter_routing_config_error(
    provider: &ProviderConfig,
    default_routing: Option<&OpenRouterProviderRouting>,
    model_routing: Option<&OrderedMap<OpenRouterProviderRouting>>,
) -> Option<String> {
    if default_routing.is_none() && model_routing.is_none() {
        return None;
    }
    if provider.adapter != "openai-chat" {
        return Some("OpenRouter routing preferences require the openai-chat adapter".to_owned());
    }
    if !is_canonical_openrouter_target(&provider.base_url) {
        return Some(
            "OpenRouter routing preferences require the canonical https://openrouter.ai/api/v1 baseUrl"
                .to_owned(),
        );
    }
    if let Some(pref) = default_routing
        && let Some(err) = openrouter_routing_preference_error(pref, "openRouterRouting")
    {
        return Some(err);
    }
    if let Some(models) = model_routing {
        for (model_id, pref) in models.iter() {
            if model_id.trim().is_empty() || model_id.trim() != model_id {
                return Some(
                    "modelOpenRouterRouting keys must be nonblank trimmed model ids".to_owned(),
                );
            }
            if let Some(err) = openrouter_routing_preference_error(
                pref,
                &format!("modelOpenRouterRouting.{model_id}"),
            ) {
                return Some(err);
            }
        }
    }
    None
}

pub fn resolve_openrouter_routing<'a>(
    base_url: &str,
    model_id: &str,
    default_routing: Option<&'a OpenRouterProviderRouting>,
    model_routing: Option<&'a OrderedMap<OpenRouterProviderRouting>>,
) -> Option<&'a OpenRouterProviderRouting> {
    if !is_canonical_openrouter_target(base_url) {
        return None;
    }
    model_routing
        .and_then(|m| m.get(model_id))
        .or(default_routing)
}

pub fn openrouter_provider_payload(pref: &OpenRouterProviderRouting) -> JsonValue {
    let mut obj = JsonObject::new();
    if let Some(ref order) = pref.order {
        obj.set(
            "order",
            JsonValue::Array(order.iter().map(|s| JsonValue::from(s.as_str())).collect()),
        );
    }
    if let Some(ref only) = pref.only {
        obj.set(
            "only",
            JsonValue::Array(only.iter().map(|s| JsonValue::from(s.as_str())).collect()),
        );
    }
    if let Some(allow_fallbacks) = pref.allow_fallbacks {
        obj.set("allow_fallbacks", JsonValue::Bool(allow_fallbacks));
    }
    JsonValue::Object(obj)
}

/// Applies OpenRouter's `provider` routing block onto `doc` only on canonical OpenRouter targets.
/// Returns `false` (0 bytes changed) on non-OpenRouter targets or when no routing rule applies.
pub fn apply_openrouter_routing_block(
    doc: &mut JsonDoc,
    base_url: &str,
    model_id: &str,
    default_routing: Option<&OpenRouterProviderRouting>,
    model_routing: Option<&OrderedMap<OpenRouterProviderRouting>>,
) -> bool {
    let Some(pref) = resolve_openrouter_routing(base_url, model_id, default_routing, model_routing)
    else {
        return false;
    };
    let _ = doc.set("provider", openrouter_provider_payload(pref));
    true
}
