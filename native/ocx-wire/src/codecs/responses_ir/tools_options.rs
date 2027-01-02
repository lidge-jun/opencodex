use std::collections::{BTreeMap, BTreeSet};

use crate::codecs::common::{
    CodecError, namespaced_tool_name, obj_arr, obj_bool, obj_f64, obj_map, obj_non_empty_str,
    obj_str, obj_u64,
};
use crate::ir::{
    AllowedToolsMode, ClientToolKind, ExplicitClientToolChoice, ImageGenerationSidecar,
    RequestOptions, TextFormat, TextFormatType, Tool, ToolChoice,
};
use crate::json_doc::{JsonObject, JsonValue};

const VALID_REASONING_EFFORTS: &[&str] = &[
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "disabled",
    "persistent",
];

pub(crate) fn parse_tools(
    raw_tools: Option<&[JsonValue]>,
) -> (
    Vec<Tool>,
    Option<JsonObject>,
    Option<ImageGenerationSidecar>,
    BTreeMap<String, String>,
) {
    let mut tools = Vec::new();
    let mut web_search = None;
    let mut image_gen = None;
    let mut custom_namespaces = BTreeMap::new();
    let Some(items) = raw_tools else {
        return (tools, web_search, image_gen, custom_namespaces);
    };

    for raw in items {
        let Some(t) = raw.as_object() else {
            continue;
        };
        match obj_str(t, "type").unwrap_or("") {
            "function" => {
                if let Some(nested) = obj_map(t, "function")
                    && let Some(name) = obj_non_empty_str(nested, "name")
                {
                    push_function_tool(&mut tools, nested, name, None);
                } else if let Some(name) = obj_non_empty_str(t, "name") {
                    push_function_tool(&mut tools, t, name, None);
                }
            }
            "custom" => {
                if let Some(name) = obj_non_empty_str(t, "name") {
                    push_custom_tool(&mut tools, t, name, None);
                }
            }
            "namespace" => {
                let ns = obj_non_empty_str(t, "name").filter(|n| *n != "functions");
                if let Some(inner_list) = obj_arr(t, "tools") {
                    for inner in inner_list {
                        let Some(inner_obj) = inner.as_object() else {
                            continue;
                        };
                        let Some(name) = obj_non_empty_str(inner_obj, "name") else {
                            continue;
                        };
                        match obj_str(inner_obj, "type") {
                            Some("function") => push_function_tool(&mut tools, inner_obj, name, ns),
                            Some("custom") => {
                                if let Some(ns_str) = ns {
                                    custom_namespaces
                                        .entry(name.to_owned())
                                        .or_insert_with(|| ns_str.to_owned());
                                }
                                push_custom_tool(&mut tools, inner_obj, name, ns);
                            }
                            _ => {}
                        }
                    }
                }
            }
            "web_search" | "web_search_preview" => {
                if web_search.is_none() {
                    web_search = Some(t.clone());
                }
            }
            "image_generation" | "image_gen" => {
                let mut sidecar = image_gen.take().unwrap_or_default();
                sidecar.tool_names.insert("image_gen".to_owned());
                sidecar.original_tool = Some(t.clone());
                image_gen = Some(sidecar);
                tools.retain(|existing| {
                    existing.name != "image_gen" || existing.namespace.is_some()
                });
                tools.push(Tool {
                    name: "image_gen".to_owned(),
                    description: obj_str(t, "description").unwrap_or("").to_owned(),
                    parameters: normalize_parameters(t.get("parameters")),
                    strict: None,
                    allowed_callers: None,
                    namespace: None,
                    freeform: false,
                    tool_search: false,
                    loaded_from_tool_search: false,
                    cursor_structured_edit: false,
                    web_search: false,
                    image_generation: true,
                    video_generation: false,
                    advisor: false,
                });
            }
            "tool_search" => {
                tools.push(Tool {
                    name: "tool_search".to_owned(),
                    description: obj_str(t, "description").unwrap_or("").to_owned(),
                    parameters: normalize_parameters(t.get("parameters")),
                    strict: None,
                    allowed_callers: None,
                    namespace: None,
                    freeform: false,
                    tool_search: true,
                    loaded_from_tool_search: false,
                    cursor_structured_edit: false,
                    web_search: false,
                    image_generation: false,
                    video_generation: false,
                    advisor: false,
                });
            }
            _ => {
                if let Some(name) = obj_non_empty_str(t, "name") {
                    push_function_tool(&mut tools, t, name, None);
                }
            }
        }
    }

    (tools, web_search, image_gen, custom_namespaces)
}

fn normalize_parameters(raw: Option<&JsonValue>) -> JsonObject {
    let mut obj = raw
        .and_then(JsonValue::as_object)
        .cloned()
        .unwrap_or_default();
    if obj_str(&obj, "type") != Some("object") {
        obj.set("type", JsonValue::from("object"));
    }
    obj
}

fn push_function_tool(tools: &mut Vec<Tool>, spec: &JsonObject, name: &str, ns: Option<&str>) {
    if ns.is_none()
        && name == "image_gen"
        && tools
            .iter()
            .any(|t| t.name == "image_gen" && t.namespace.is_none() && t.image_generation)
    {
        return;
    }
    let allowed_callers = obj_arr(spec, "allowed_callers").map(|arr| {
        arr.iter()
            .filter_map(JsonValue::as_str)
            .map(str::to_owned)
            .collect()
    });
    tools.push(Tool {
        name: name.to_owned(),
        description: obj_str(spec, "description").unwrap_or("").to_owned(),
        parameters: normalize_parameters(spec.get("parameters")),
        strict: obj_bool(spec, "strict"),
        allowed_callers,
        namespace: ns.map(str::to_owned),
        freeform: false,
        tool_search: false,
        loaded_from_tool_search: false,
        cursor_structured_edit: false,
        web_search: false,
        image_generation: false,
        video_generation: false,
        advisor: false,
    });
}

fn push_custom_tool(tools: &mut Vec<Tool>, spec: &JsonObject, name: &str, ns: Option<&str>) {
    let input_desc = if name == "apply_patch" {
        "Raw tool input. For apply_patch, begin exactly with `*** Begin Patch` (no trailing `***`), then use its standard patch envelope."
    } else {
        "Raw freeform input for this tool."
    };
    let mut input_prop = JsonObject::new();
    input_prop.set("type", JsonValue::from("string"));
    input_prop.set("description", JsonValue::from(input_desc));
    let mut props = JsonObject::new();
    props.set("input", JsonValue::Object(input_prop));
    let mut params = JsonObject::new();
    params.set("type", JsonValue::from("object"));
    params.set("properties", JsonValue::Object(props));
    params.set("required", JsonValue::Array(vec![JsonValue::from("input")]));

    tools.push(Tool {
        name: name.to_owned(),
        description: obj_str(spec, "description").unwrap_or("").to_owned(),
        parameters: params,
        strict: None,
        allowed_callers: None,
        namespace: ns.map(str::to_owned),
        freeform: true,
        tool_search: false,
        loaded_from_tool_search: false,
        cursor_structured_edit: false,
        web_search: false,
        image_generation: false,
        video_generation: false,
        advisor: false,
    });
}

pub(crate) type ParsedToolChoice = (
    Option<ToolChoice>,
    Option<Vec<String>>,
    Option<Vec<ExplicitClientToolChoice>>,
);

pub(crate) fn parse_tool_choice(
    val: Option<&JsonValue>,
    tools: &[Tool],
) -> Result<ParsedToolChoice, CodecError> {
    let Some(val) = val else {
        return Ok((None, None, None));
    };
    if val.is_null() {
        return Ok((None, None, None));
    }
    if let Some(s) = val.as_str() {
        let tc = match s {
            "auto" => Some(ToolChoice::Auto),
            "none" => Some(ToolChoice::None),
            "required" => Some(ToolChoice::Required),
            _ => None,
        };
        return Ok((tc, None, None));
    }
    let Some(obj) = val.as_object() else {
        return Ok((None, None, None));
    };
    let mut explicit_root = Vec::new();
    let mut explicit_client = Vec::new();
    let mut qualified = Vec::new();
    let kind = obj_str(obj, "type").unwrap_or("");
    let choice = match kind {
        "function" | "custom" => {
            let name = obj_non_empty_str(obj, "name").ok_or_else(|| {
                CodecError::invalid_request("invalid tool_choice: selector requires a name")
            })?;
            let ns = selector_namespace(obj);
            let wire_name = lower_selector(kind, name, ns, tools, &mut qualified)?;
            record_explicit_selector(kind, name, ns, &mut explicit_root, &mut explicit_client);
            Some(ToolChoice::Named {
                name: wire_name,
                qualified_tool_names: qualified,
            })
        }
        "image_generation" | "image_gen" => Some(ToolChoice::Named {
            name: "image_gen".to_owned(),
            qualified_tool_names: Vec::new(),
        }),
        "tool_search" => Some(ToolChoice::Named {
            name: "tool_search".to_owned(),
            qualified_tool_names: Vec::new(),
        }),
        "allowed_tools" => {
            let mut allowed = Vec::new();
            let mut seen = BTreeSet::new();
            if let Some(entries) = obj_arr(obj, "tools") {
                for entry in entries {
                    let Some(eo) = entry.as_object() else {
                        continue;
                    };
                    let ekind = obj_str(eo, "type").unwrap_or("function");
                    let ns = selector_namespace(eo);
                    let raw_name = obj_non_empty_str(eo, "name").or(match ekind {
                        "web_search" | "web_search_preview" => Some("web_search"),
                        "image_generation" | "image_gen" => Some("image_gen"),
                        "tool_search" => Some("tool_search"),
                        _ => None,
                    });
                    if let Some(name) = raw_name {
                        let wire_name = lower_selector(ekind, name, ns, tools, &mut qualified)?;
                        if matches!(ekind, "function" | "custom") {
                            record_explicit_selector(
                                ekind,
                                name,
                                ns,
                                &mut explicit_root,
                                &mut explicit_client,
                            );
                        }
                        if seen.insert(wire_name.clone()) {
                            allowed.push(wire_name);
                        }
                    } else if matches!(ekind, "function" | "custom") && ns.is_some() {
                        return Err(CodecError::invalid_request(
                            "invalid tool_choice: a namespace-qualified selector requires a tool name",
                        ));
                    }
                }
            }
            if allowed.is_empty() {
                Some(ToolChoice::None)
            } else {
                let mode = if obj_str(obj, "mode") == Some("required") {
                    AllowedToolsMode::Required
                } else {
                    AllowedToolsMode::Auto
                };
                Some(ToolChoice::AllowedTools {
                    allowed_tools: allowed,
                    mode,
                    qualified_tool_names: qualified,
                })
            }
        }
        _ => Some(ToolChoice::Auto),
    };

    Ok((
        choice,
        (!explicit_root.is_empty()).then_some(explicit_root),
        (!explicit_client.is_empty()).then_some(explicit_client),
    ))
}

fn selector_namespace(obj: &JsonObject) -> Option<&str> {
    obj_str(obj, "namespace").map(|ns| if ns == "functions" { "" } else { ns })
}

fn lower_selector(
    kind: &str,
    name: &str,
    ns: Option<&str>,
    tools: &[Tool],
    qualified: &mut Vec<String>,
) -> Result<String, CodecError> {
    if let Some(ns_str) = ns {
        let wire = namespaced_tool_name(
            if ns_str.is_empty() {
                None
            } else {
                Some(ns_str)
            },
            name,
        );
        let matches_declared = tools.iter().any(|t| {
            let t_ns = t.namespace.as_deref().unwrap_or("");
            let t_kind = if t.freeform { "custom" } else { "function" };
            t_ns == ns_str
                && t.name == name
                && t_kind == kind
                && !t.image_generation
                && !t.tool_search
        });
        let defers_advisor = kind == "function" && ns_str.is_empty() && name == "advisor";
        if !tools.is_empty() && !matches_declared && !defers_advisor {
            return Err(CodecError::invalid_request(format!(
                "invalid tool_choice: no declared {kind} tool {name}"
            )));
        }
        qualified.push(wire.clone());
        Ok(wire)
    } else {
        if tools.iter().filter(|t| t.name == name).count() > 1 {
            return Err(CodecError::invalid_request(format!(
                "ambiguous tool_choice name: {name}"
            )));
        }
        Ok(name.to_owned())
    }
}

fn record_explicit_selector(
    kind: &str,
    name: &str,
    ns: Option<&str>,
    explicit_root: &mut Vec<String>,
    explicit_client: &mut Vec<ExplicitClientToolChoice>,
) {
    let client_kind = if kind == "custom" {
        ClientToolKind::Custom
    } else {
        ClientToolKind::Function
    };
    explicit_client.push(ExplicitClientToolChoice {
        kind: client_kind,
        name: name.to_owned(),
        namespace: ns.map(str::to_owned),
    });
    if client_kind == ClientToolKind::Function
        && ns.is_none()
        && !explicit_root.iter().any(|n| n == name)
    {
        explicit_root.push(name.to_owned());
    }
}

pub(crate) fn parse_text_format(text_val: Option<&JsonValue>) -> Option<TextFormat> {
    let fmt = text_val
        .and_then(JsonValue::as_object)
        .and_then(|t| obj_map(t, "format"))?;
    match obj_str(fmt, "type") {
        Some("json_object") => Some(TextFormat {
            format_type: TextFormatType::JsonObject,
            name: None,
            description: None,
            schema: None,
            strict: None,
        }),
        Some("json_schema") => Some(TextFormat {
            format_type: TextFormatType::JsonSchema,
            name: obj_non_empty_str(fmt, "name").map(str::to_owned),
            description: obj_non_empty_str(fmt, "description").map(str::to_owned),
            schema: obj_map(fmt, "schema").cloned(),
            strict: obj_bool(fmt, "strict"),
        }),
        _ => None,
    }
}

pub(crate) fn parse_options(
    root: &JsonObject,
    tool_choice: Option<ToolChoice>,
    explicit_root_function_choices: Option<Vec<String>>,
    explicit_client_tool_choices: Option<Vec<ExplicitClientToolChoice>>,
    text_format: Option<TextFormat>,
) -> RequestOptions {
    let stop_sequences = match root.get("stop") {
        Some(JsonValue::String(s)) => s
            .as_str()
            .filter(|t| !t.is_empty())
            .map(|t| vec![t.to_owned()])
            .unwrap_or_default(),
        Some(JsonValue::Array(arr)) => arr
            .iter()
            .filter_map(JsonValue::as_str)
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    };

    let reasoning_obj = obj_map(root, "reasoning");
    let thinking_enabled = reasoning_obj.and_then(|r| obj_bool(r, "enabled"));
    let reasoning = reasoning_obj
        .and_then(|r| obj_str(r, "effort"))
        .map(|e| if e == "ultra" { "max" } else { e })
        .filter(|e| VALID_REASONING_EFFORTS.contains(e))
        .map(str::to_owned);
    let summary = reasoning_obj.and_then(|r| obj_str(r, "summary"));
    let reasoning_active =
        thinking_enabled.unwrap_or_else(|| reasoning.as_deref().is_some_and(|e| e != "none"));
    let hide_thinking_summary = summary == Some("none") || (summary.is_none() && !reasoning_active);

    RequestOptions {
        max_output_tokens: obj_u64(root, "max_output_tokens"),
        temperature: obj_f64(root, "temperature"),
        top_p: obj_f64(root, "top_p"),
        stop_sequences,
        tool_choice,
        explicit_root_function_choices,
        explicit_client_tool_choices,
        parallel_tool_calls: obj_bool(root, "parallel_tool_calls"),
        reasoning,
        thinking_enabled,
        hide_thinking_summary,
        service_tier: obj_non_empty_str(root, "service_tier").map(str::to_owned),
        presence_penalty: obj_f64(root, "presence_penalty"),
        frequency_penalty: obj_f64(root, "frequency_penalty"),
        prompt_cache_key: obj_non_empty_str(root, "prompt_cache_key").map(str::to_owned),
        text_format,
        ..RequestOptions::default()
    }
}
