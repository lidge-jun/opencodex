//! Vercel AI Gateway routing validation and `provider` block preservation.
//! Mirrors `src/providers/vercel-gateway-routing.ts`.

use std::collections::HashSet;

use ocx_wire::{JsonDoc, JsonObject, JsonValue};
use url::Url;

use crate::definition::ProviderConfig;
use crate::destination::url_origin;
use crate::ordered_map::OrderedMap;

const MAX_PROVIDER_SLUGS: usize = 64;
const MAX_SLUG_LEN: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VercelGatewaySort {
    Cost,
    Ttft,
    Tps,
}

impl VercelGatewaySort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cost => "cost",
            Self::Ttft => "ttft",
            Self::Tps => "tps",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "cost" => Some(Self::Cost),
            "ttft" => Some(Self::Ttft),
            "tps" => Some(Self::Tps),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct VercelGatewayRouting {
    pub order: Option<Vec<String>>,
    pub only: Option<Vec<String>>,
    pub sort: Option<VercelGatewaySort>,
}

/// True only for `https://ai-gateway.vercel.sh/v1` (optional trailing slashes, no creds/query/hash).
pub fn is_canonical_vercel_gateway_target(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url) else {
        return false;
    };
    url_origin(&parsed).as_deref() == Some("https://ai-gateway.vercel.sh")
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && parsed.path().trim_end_matches('/') == "/v1"
}

pub fn vercel_gateway_routing_preference_error(
    pref: &VercelGatewayRouting,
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
    if pref.order.is_none() && pref.only.is_none() && pref.sort.is_none() {
        return Some(format!("{field} must define order, only, or sort"));
    }
    None
}

pub fn vercel_gateway_routing_config_error(
    provider: &ProviderConfig,
    default_routing: Option<&VercelGatewayRouting>,
    model_routing: Option<&OrderedMap<VercelGatewayRouting>>,
) -> Option<String> {
    if default_routing.is_none() && model_routing.is_none() {
        return None;
    }
    if provider.adapter != "openai-chat" {
        return Some(
            "Vercel AI Gateway routing preferences require the openai-chat adapter".to_owned(),
        );
    }
    if !is_canonical_vercel_gateway_target(&provider.base_url) {
        return Some(
            "Vercel AI Gateway routing preferences require the canonical https://ai-gateway.vercel.sh/v1 baseUrl"
                .to_owned(),
        );
    }
    if let Some(pref) = default_routing
        && let Some(err) = vercel_gateway_routing_preference_error(pref, "vercelGatewayRouting")
    {
        return Some(err);
    }
    if let Some(models) = model_routing {
        for (model_id, pref) in models.iter() {
            if model_id.trim().is_empty() || model_id.trim() != model_id {
                return Some(
                    "modelVercelGatewayRouting keys must be nonblank trimmed model ids".to_owned(),
                );
            }
            if let Some(err) = vercel_gateway_routing_preference_error(
                pref,
                &format!("modelVercelGatewayRouting.{model_id}"),
            ) {
                return Some(err);
            }
        }
    }
    None
}

pub fn resolve_vercel_gateway_routing<'a>(
    base_url: &str,
    model_id: &str,
    default_routing: Option<&'a VercelGatewayRouting>,
    model_routing: Option<&'a OrderedMap<VercelGatewayRouting>>,
) -> Option<&'a VercelGatewayRouting> {
    if !is_canonical_vercel_gateway_target(base_url) {
        return None;
    }
    model_routing
        .and_then(|m| m.get(model_id))
        .or(default_routing)
}

pub fn vercel_gateway_provider_payload(pref: &VercelGatewayRouting) -> JsonValue {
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
    if let Some(sort) = pref.sort {
        obj.set("sort", JsonValue::from(sort.as_str()));
    }
    JsonValue::Object(obj)
}

pub fn apply_vercel_gateway_routing_block(
    doc: &mut JsonDoc,
    base_url: &str,
    model_id: &str,
    default_routing: Option<&VercelGatewayRouting>,
    model_routing: Option<&OrderedMap<VercelGatewayRouting>>,
) -> bool {
    let Some(pref) =
        resolve_vercel_gateway_routing(base_url, model_id, default_routing, model_routing)
    else {
        return false;
    };
    let _ = doc.set("provider", vercel_gateway_provider_payload(pref));
    true
}
