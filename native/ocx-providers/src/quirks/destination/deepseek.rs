//! DeepSeek destination rules and iterative Artifact tool-schema relaxation.
//! Mirrors `src/adapters/openai-chat/deepseek-artifact-schema.ts`.

use ocx_wire::{JsString, JsonObject, JsonValue};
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

enum RelaxContainer {
    Array(Vec<JsonValue>),
    Object(JsonObject),
}

enum RelaxTask<'a> {
    Visit(&'a JsonValue, bool),
    PushArrayItem,
    FinishArray,
    SetObjectEntry(JsString),
    FinishObject,
}

/// DeepSeek rejects Artifact regex (`pattern`) and `anyOf` union constraints outside name-bags.
/// Uses an explicit heap stack so deeply nested schemas cannot overflow the call stack.
pub fn relax_deepseek_artifact_schema(schema: &JsonValue) -> JsonValue {
    let mut containers: Vec<RelaxContainer> = Vec::new();
    let mut values: Vec<JsonValue> = Vec::new();
    let mut tasks: Vec<RelaxTask<'_>> = vec![RelaxTask::Visit(schema, false)];

    while let Some(task) = tasks.pop() {
        match task {
            RelaxTask::Visit(value, in_names) => match value {
                JsonValue::Array(items) => {
                    containers.push(RelaxContainer::Array(Vec::with_capacity(items.len())));
                    tasks.push(RelaxTask::FinishArray);
                    for item in items.iter().rev() {
                        tasks.push(RelaxTask::PushArrayItem);
                        tasks.push(RelaxTask::Visit(item, false));
                    }
                }
                JsonValue::Object(obj) => {
                    containers.push(RelaxContainer::Object(JsonObject::new()));
                    tasks.push(RelaxTask::FinishObject);
                    let entries: Vec<(JsString, &JsonValue)> =
                        obj.iter().map(|(k, v)| (k.into_owned(), v)).collect();
                    for (k, v) in entries.into_iter().rev() {
                        let ks = k.to_string_lossy();
                        if !in_names && (ks == "pattern" || ks == "anyOf") {
                            continue;
                        }
                        if in_names
                            || NAME_BAGS.contains(&ks.as_ref())
                            || SCHEMA_CHILDREN.contains(&ks.as_ref())
                        {
                            let next_names = !in_names && NAME_BAGS.contains(&ks.as_ref());
                            tasks.push(RelaxTask::SetObjectEntry(k));
                            tasks.push(RelaxTask::Visit(v, next_names));
                        } else {
                            values.push(v.clone());
                            tasks.push(RelaxTask::SetObjectEntry(k));
                        }
                    }
                }
                other => values.push(other.clone()),
            },
            RelaxTask::PushArrayItem => {
                if let (Some(val), Some(RelaxContainer::Array(arr))) =
                    (values.pop(), containers.last_mut())
                {
                    arr.push(val);
                }
            }
            RelaxTask::FinishArray => {
                if let Some(RelaxContainer::Array(arr)) = containers.pop() {
                    values.push(JsonValue::Array(arr));
                }
            }
            RelaxTask::SetObjectEntry(key) => {
                if let (Some(val), Some(RelaxContainer::Object(obj))) =
                    (values.pop(), containers.last_mut())
                {
                    obj.set(key, val);
                }
            }
            RelaxTask::FinishObject => {
                if let Some(RelaxContainer::Object(obj)) = containers.pop() {
                    values.push(JsonValue::Object(obj));
                }
            }
        }
    }

    values.pop().unwrap_or(JsonValue::Null)
}
