//! DeepSeek destination rules and Artifact tool-schema relaxation.
//! Mirrors `src/adapters/openai-chat/deepseek-artifact-schema.ts`.

use ocx_wire::{JsonObject, JsonValue};
use url::Url;

use crate::definition::ProviderConfig;
use crate::destination::url_origin;

const NAME_BAGS: &[&str] = &[
    "properties",
    "$defs",
    "definitions",
    "patternProperties",
    "dependentSchemas",
];
const SCHEMA_CHILDREN: &[&str] = &[
    "items",
    "additionalProperties",
    "additionalItems",
    "allOf",
    "oneOf",
    "not",
    "if",
    "then",
    "else",
    "contains",
    "propertyNames",
    "prefixItems",
    "unevaluatedItems",
    "unevaluatedProperties",
];

/// Strict canonical DeepSeek API endpoint matcher (exact host `api.deepseek.com`, HTTPS default port,
/// no embedded credentials/query/fragment, canonical path `""`, `"/"`, `"/v1"`, or `"/beta"`).
pub fn is_canonical_deepseek_destination(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if url_origin(&parsed).as_deref() != Some("https://api.deepseek.com")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let path = parsed.path().trim_end_matches('/');
    matches!(path, "" | "/v1" | "/beta")
}

/// True for unnamespaced `Artifact` tool calls targeting canonical DeepSeek endpoints.
pub fn is_deepseek_artifact_target(
    provider: &ProviderConfig,
    tool_name: &str,
    namespace: Option<&str>,
) -> bool {
    if tool_name != "Artifact" || namespace.is_some() {
        return false;
    }
    is_canonical_deepseek_destination(&provider.base_url)
}

/// DeepSeek rejects Artifact regex (`pattern`) and `anyOf` union constraints outside name-bags.
pub fn relax_deepseek_artifact_schema(schema: &JsonValue) -> JsonValue {
    relax_rec(schema, false)
}

fn relax_rec(value: &JsonValue, in_names: bool) -> JsonValue {
    match value {
        JsonValue::Array(items) => {
            JsonValue::Array(items.iter().map(|i| relax_rec(i, false)).collect())
        }
        JsonValue::Object(obj) => {
            let mut out = JsonObject::new();
            for (k, v) in obj.iter() {
                let ks = k.to_string_lossy();
                if !in_names && (ks == "pattern" || ks == "anyOf") {
                    continue;
                }
                if in_names
                    || NAME_BAGS.contains(&ks.as_ref())
                    || SCHEMA_CHILDREN.contains(&ks.as_ref())
                {
                    let next_names = !in_names && NAME_BAGS.contains(&ks.as_ref());
                    out.set(k.as_ref(), relax_rec(v, next_names));
                } else {
                    out.set(k.as_ref(), v.clone());
                }
            }
            JsonValue::Object(out)
        }
        other => other.clone(),
    }
}
