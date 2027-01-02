use crate::codecs::common::{
    CodecError, json_obj, obj_arr, obj_bool, obj_f64, obj_map, obj_non_empty_str, obj_str, obj_u64,
};
use crate::json_doc::{JsonObject, JsonValue};

const VALID_EFFORTS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];
const VALID_SUMMARIES: &[&str] = &["auto", "concise", "detailed", "none"];
const HOSTED_ALLOWED_TOOL_TYPES: &[&str] = &[
    "web_search",
    "web_search_preview",
    "image_generation",
    "image_gen",
    "tool_search",
];

pub(crate) fn project_tools(raw_tools: Option<&[JsonValue]>) -> Vec<JsonValue> {
    let Some(raw_tools) = raw_tools else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw in raw_tools {
        let Some(t) = raw.as_object() else {
            continue;
        };
        match obj_str(t, "type") {
            Some("function") => {
                let spec = obj_map(t, "function").unwrap_or(t);
                if let Some(name) = obj_non_empty_str(spec, "name") {
                    let mut tool = json_obj([
                        ("type", JsonValue::from("function")),
                        ("name", JsonValue::from(name)),
                    ]);
                    if let Some(desc) = obj_str(spec, "description") {
                        tool.set("description", JsonValue::from(desc));
                    }
                    if let Some(params) = obj_map(spec, "parameters") {
                        tool.set("parameters", JsonValue::Object(params.clone()));
                    }
                    if let Some(strict) = obj_bool(spec, "strict") {
                        tool.set("strict", JsonValue::Bool(strict));
                    }
                    out.push(JsonValue::Object(tool));
                }
            }
            Some("web_search" | "web_search_preview") => {
                out.push(JsonValue::Object(json_obj([(
                    "type",
                    JsonValue::from("web_search"),
                )])));
            }
            _ => {}
        }
    }
    out
}

pub(crate) fn project_legacy_functions(val: &JsonValue) -> Result<Vec<JsonValue>, CodecError> {
    let arr = val
        .as_array()
        .ok_or_else(|| CodecError::invalid_request("functions must be an array"))?;
    let mut out = Vec::new();
    for raw in arr {
        let Some(f) = raw.as_object() else {
            return Err(CodecError::invalid_request(
                "functions entries require a name",
            ));
        };
        let name = obj_non_empty_str(f, "name")
            .ok_or_else(|| CodecError::invalid_request("functions entries require a name"))?;
        let mut tool = json_obj([
            ("type", JsonValue::from("function")),
            ("name", JsonValue::from(name)),
        ]);
        if let Some(desc) = obj_str(f, "description") {
            tool.set("description", JsonValue::from(desc));
        }
        if let Some(params) = obj_map(f, "parameters") {
            tool.set("parameters", JsonValue::Object(params.clone()));
        }
        out.push(JsonValue::Object(tool));
    }
    Ok(out)
}

pub(crate) fn apply_chat_settings(
    root: &JsonObject,
    body: &mut JsonObject,
) -> Result<(), CodecError> {
    apply_chat_tool_choice_setting(root, body)?;
    apply_chat_scalar_settings(root, body);
    apply_chat_reasoning_settings(root, body);
    apply_chat_response_format(root, body)
}

fn apply_chat_tool_choice_setting(
    root: &JsonObject,
    body: &mut JsonObject,
) -> Result<(), CodecError> {
    if let Some(choice) = root.get("tool_choice") {
        return project_tool_choice(choice, body);
    }
    let Some(fc) = root.get("function_call") else {
        return Ok(());
    };
    if fc.is_null() {
        return Ok(());
    }
    if let Some(s) = fc.as_str() {
        if matches!(s, "auto" | "none") {
            body.set("tool_choice", JsonValue::from(s));
            return Ok(());
        }
    } else if let Some(obj) = fc.as_object()
        && let Some(name) = obj_non_empty_str(obj, "name")
    {
        body.set(
            "tool_choice",
            JsonValue::Object(json_obj([
                ("type", JsonValue::from("function")),
                ("name", JsonValue::from(name)),
            ])),
        );
        return Ok(());
    }
    Err(CodecError::invalid_request(
        "function_call requires auto, none, or a function name",
    ))
}

fn apply_chat_scalar_settings(root: &JsonObject, body: &mut JsonObject) {
    if let Some(max_tokens) =
        obj_u64(root, "max_completion_tokens").or_else(|| obj_u64(root, "max_tokens"))
    {
        body.set("max_output_tokens", JsonValue::from(max_tokens));
    }
    if let Some(t) = obj_f64(root, "temperature") {
        body.set("temperature", JsonValue::from(t));
    }
    if let Some(p) = obj_f64(root, "top_p") {
        body.set("top_p", JsonValue::from(p));
    }
    if let Some(pp) = obj_f64(root, "presence_penalty") {
        body.set("presence_penalty", JsonValue::from(pp));
    }
    if let Some(fp) = obj_f64(root, "frequency_penalty") {
        body.set("frequency_penalty", JsonValue::from(fp));
    }
    if let Some(stop) = root.get("stop")
        && !stop.is_null()
    {
        body.set("stop", stop.clone());
    }
    if let Some(user) = obj_str(root, "user") {
        body.set("user", JsonValue::from(user));
    }
    if let Some(ptc) = obj_bool(root, "parallel_tool_calls") {
        body.set("parallel_tool_calls", JsonValue::Bool(ptc));
    }
    if let Some(tier) = obj_str(root, "service_tier") {
        body.set("service_tier", JsonValue::from(tier));
    }
    if let Some(pck) = obj_str(root, "prompt_cache_key") {
        body.set("prompt_cache_key", JsonValue::from(pck));
    }
    if let Some(meta) = root.get("metadata")
        && !meta.is_null()
    {
        body.set("metadata", meta.clone());
    }
}

fn apply_chat_reasoning_settings(root: &JsonObject, body: &mut JsonObject) {
    let effort = obj_str(root, "reasoning_effort")
        .or_else(|| obj_map(root, "reasoning").and_then(|r| obj_str(r, "effort")))
        .filter(|e| VALID_EFFORTS.contains(e));
    let summary = obj_map(root, "reasoning")
        .and_then(|r| obj_str(r, "summary"))
        .filter(|s| VALID_SUMMARIES.contains(s))
        .or_else(|| match obj_bool(root, "include_reasoning") {
            Some(false) => Some("none"),
            Some(true) => Some("auto"),
            None => None,
        });
    let enabled = obj_map(root, "reasoning")
        .and_then(|r| obj_bool(r, "enabled"))
        .or_else(|| {
            obj_map(root, "thinking").and_then(|t| match obj_str(t, "type") {
                Some("enabled") => Some(true),
                Some("disabled") => Some(false),
                _ => None,
            })
        });
    if effort.is_some() || summary.is_some() || enabled.is_some() {
        let mut reasoning = JsonObject::new();
        if let Some(e) = effort {
            reasoning.set("effort", JsonValue::from(e));
        }
        if let Some(en) = enabled {
            reasoning.set("enabled", JsonValue::Bool(en));
        }
        reasoning.set("summary", JsonValue::from(summary.unwrap_or("auto")));
        body.set("reasoning", JsonValue::Object(reasoning));
    }
}

fn apply_chat_response_format(root: &JsonObject, body: &mut JsonObject) -> Result<(), CodecError> {
    let Some(rf) = root.get("response_format") else {
        return Ok(());
    };
    if rf.is_null() {
        return Ok(());
    }
    let rf_obj = rf
        .as_object()
        .ok_or_else(|| CodecError::invalid_request("response_format must be an object"))?;
    match obj_str(rf_obj, "type") {
        Some("json_object") => {
            body.set(
                "text",
                JsonValue::Object(json_obj([(
                    "format",
                    JsonValue::Object(json_obj([("type", JsonValue::from("json_object"))])),
                )])),
            );
        }
        Some("json_schema") => {
            let js = obj_map(rf_obj, "json_schema").ok_or_else(|| {
                CodecError::invalid_request(
                    "response_format.json_schema is required for type json_schema",
                )
            })?;
            let mut fmt = json_obj([
                ("type", JsonValue::from("json_schema")),
                (
                    "name",
                    JsonValue::from(obj_str(js, "name").unwrap_or("response")),
                ),
            ]);
            if let Some(d) = obj_str(js, "description") {
                fmt.set("description", JsonValue::from(d));
            }
            if let Some(s) = js.get("schema") {
                fmt.set("schema", s.clone());
            }
            if let Some(strict) = obj_bool(js, "strict") {
                fmt.set("strict", JsonValue::Bool(strict));
            }
            body.set(
                "text",
                JsonValue::Object(json_obj([("format", JsonValue::Object(fmt))])),
            );
        }
        Some("text") => {}
        other => {
            return Err(CodecError::invalid_request(format!(
                "unsupported response_format.type: {}",
                other.unwrap_or("undefined")
            )));
        }
    }
    Ok(())
}

fn project_tool_choice(choice: &JsonValue, body: &mut JsonObject) -> Result<(), CodecError> {
    if choice.is_null() {
        return Ok(());
    }
    if let Some(s) = choice.as_str() {
        if matches!(s, "auto" | "none" | "required") {
            body.set("tool_choice", JsonValue::from(s));
        }
        return Ok(());
    }
    let Some(obj) = choice.as_object() else {
        return Ok(());
    };
    match obj_str(obj, "type") {
        Some("function") => {
            let name = obj_non_empty_str(obj, "name")
                .or_else(|| obj_map(obj, "function").and_then(|f| obj_non_empty_str(f, "name")))
                .ok_or_else(|| {
                    CodecError::invalid_request("tool_choice.function requires a name")
                })?;
            body.set(
                "tool_choice",
                JsonValue::Object(json_obj([
                    ("type", JsonValue::from("function")),
                    ("name", JsonValue::from(name)),
                ])),
            );
        }
        Some("allowed_tools") => project_allowed_tools_choice(obj, body)?,
        _ => {
            if let Some(name) = obj_map(obj, "function").and_then(|f| obj_non_empty_str(f, "name"))
            {
                body.set(
                    "tool_choice",
                    JsonValue::Object(json_obj([
                        ("type", JsonValue::from("function")),
                        ("name", JsonValue::from(name)),
                    ])),
                );
            }
        }
    }
    Ok(())
}

fn project_allowed_tools_choice(obj: &JsonObject, body: &mut JsonObject) -> Result<(), CodecError> {
    let spec = obj_map(obj, "allowed_tools").unwrap_or(obj);
    let entries = obj_arr(spec, "tools")
        .filter(|t| !t.is_empty())
        .ok_or_else(|| {
            CodecError::invalid_request(
                "tool_choice.allowed_tools requires a non-empty tools array",
            )
        })?;
    let mut mapped = Vec::with_capacity(entries.len());
    for raw in entries {
        let eo = raw.as_object().ok_or_else(|| {
            CodecError::invalid_request("tool_choice.allowed_tools.tools entries must be objects")
        })?;
        let kind = obj_non_empty_str(eo, "type").unwrap_or("function");
        let is_named = matches!(kind, "function" | "custom");
        let is_hosted = HOSTED_ALLOWED_TOOL_TYPES.contains(&kind);
        if !is_named && !is_hosted {
            return Err(CodecError::invalid_request(format!(
                "unsupported tool_choice.allowed_tools.tools entry type: {kind}"
            )));
        }
        let name = obj_non_empty_str(eo, "name")
            .or_else(|| obj_map(eo, kind).and_then(|nested| obj_non_empty_str(nested, "name")));
        if let Some(n) = name {
            mapped.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from(kind)),
                ("name", JsonValue::from(n)),
            ])));
        } else if is_hosted {
            mapped.push(JsonValue::Object(json_obj([(
                "type",
                JsonValue::from(kind),
            )])));
        } else {
            return Err(CodecError::invalid_request(
                "tool_choice.allowed_tools.tools entries require a name",
            ));
        }
    }
    let mode = if obj_str(spec, "mode") == Some("required") {
        "required"
    } else {
        "auto"
    };
    body.set(
        "tool_choice",
        JsonValue::Object(json_obj([
            ("type", JsonValue::from("allowed_tools")),
            ("mode", JsonValue::from(mode)),
            ("tools", JsonValue::Array(mapped)),
        ])),
    );
    Ok(())
}
