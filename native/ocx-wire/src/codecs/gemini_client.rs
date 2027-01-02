mod response;

use std::collections::BTreeMap;

use crate::codecs::base64::is_valid_gemini_base64;
use crate::codecs::chat::{ChatProjectionOptions, project_chat_to_responses};
use crate::codecs::common::{
    CodecError, IdGenerator, ProjectedResponses, check_turn_bytes, json_obj,
};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub use response::{
    GeminiClientStreamState, chat_to_gemini_response, consume_gemini_chat_chunk,
    gemini_stream_terminal,
};

pub const MAX_GEMINI_TOOL_CALLS: usize = 1_024;
pub const MAX_GEMINI_SCHEMA_DEPTH: usize = 64;
const MAX_SIGNATURE_BYTES: usize = 64 * 1024;
const GEMINI_ERROR_CODE: &str = "invalid_gemini_request";

fn fail(message: &str) -> CodecError {
    CodecError::invalid_request_coded(GEMINI_ERROR_CODE, message)
}

fn require_object<'a>(
    value: Option<&'a JsonValue>,
    label: &str,
) -> Result<&'a JsonObject, CodecError> {
    value
        .and_then(JsonValue::as_object)
        .ok_or_else(|| fail(&format!("Invalid {label}")))
}

fn require_array<'a>(
    value: Option<&'a JsonValue>,
    label: &str,
) -> Result<&'a [JsonValue], CodecError> {
    value
        .and_then(JsonValue::as_array)
        .ok_or_else(|| fail(&format!("Invalid {label}")))
}

fn require_text<'a>(
    value: Option<&'a JsonValue>,
    label: &str,
    nonempty: bool,
) -> Result<&'a str, CodecError> {
    let Some(s) = value.and_then(JsonValue::as_str) else {
        return Err(fail(&format!("Invalid {label}")));
    };
    if nonempty && s.trim().is_empty() {
        return Err(fail(&format!("Invalid {label}")));
    }
    Ok(s)
}

fn require_finite(value: Option<&JsonValue>, label: &str) -> Result<f64, CodecError> {
    value
        .and_then(JsonValue::as_f64)
        .filter(|n| n.is_finite())
        .ok_or_else(|| fail(&format!("Invalid {label}")))
}

fn camel_to_snake(key: &str) -> String {
    let mut out = String::with_capacity(key.len() + 4);
    for ch in key.chars() {
        if ch.is_ascii_uppercase() {
            out.push('_');
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

fn field<'a>(obj: &'a JsonObject, key: &str) -> Option<&'a JsonValue> {
    if let Some(v) = obj.get(key) {
        return Some(v);
    }
    let snake = camel_to_snake(key);
    if snake != key { obj.get(&snake) } else { None }
}

fn is_schema_literal_key(key: &str) -> bool {
    matches!(key, "enum" | "const" | "default" | "example" | "examples")
}

fn is_schema_map_key(key: &str) -> bool {
    matches!(
        key,
        "properties" | "patternProperties" | "$defs" | "definitions"
    )
}

/// Normalizes Gemini uppercase JSON Schema types (`"OBJECT"`) to lowercase JSON Schema types
/// while leaving literal keywords (`enum`, `const`, `default`, `example`, `examples`) untouched.
pub fn normalize_gemini_schema(value: &JsonValue, depth: usize) -> Result<JsonValue, CodecError> {
    if depth > MAX_GEMINI_SCHEMA_DEPTH {
        return Err(fail("Schema nesting too deep"));
    }
    match value {
        JsonValue::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(normalize_gemini_schema(item, depth + 1)?);
            }
            Ok(JsonValue::Array(out))
        }
        JsonValue::Object(obj) => {
            let mut out = JsonObject::new();
            for (k, item) in obj.iter() {
                let key_str = k.as_str().unwrap_or("");
                let normalized = if key_str == "type"
                    && let Some(s) = item.as_str()
                {
                    JsonValue::from(s.to_lowercase())
                } else if is_schema_literal_key(key_str) {
                    item.clone()
                } else if is_schema_map_key(key_str)
                    && let Some(map_obj) = item.as_object()
                {
                    let mut nested = JsonObject::new();
                    for (nk, nv) in map_obj.iter() {
                        nested.set(nk.into_owned(), normalize_gemini_schema(nv, depth + 1)?);
                    }
                    JsonValue::Object(nested)
                } else {
                    normalize_gemini_schema(item, depth + 1)?
                };
                out.set(k.into_owned(), normalized);
            }
            Ok(JsonValue::Object(out))
        }
        other => Ok(other.clone()),
    }
}

pub(crate) fn is_carryable_signature(sig: &str) -> bool {
    !sig.is_empty() && sig.len() <= MAX_SIGNATURE_BYTES
}

pub(crate) fn normalized_extra_content_signature(extra: Option<&JsonValue>) -> Option<String> {
    let google = extra?.as_object()?.get("google")?.as_object()?;
    let sig = google.get("thought_signature")?.as_str()?;
    is_carryable_signature(sig).then(|| sig.to_owned())
}

fn extra_content_for_signature(sig: &str) -> JsonValue {
    JsonValue::Object(json_obj([(
        "google",
        JsonValue::Object(json_obj([("thought_signature", JsonValue::from(sig))])),
    )]))
}

fn project_chat_tools(value: &JsonValue) -> Result<Vec<JsonValue>, CodecError> {
    let mut tools = Vec::new();
    for raw in require_array(Some(value), "tools")? {
        let tool_obj = require_object(Some(raw), "tool")?;
        let Some(declarations) = field(tool_obj, "functionDeclarations") else {
            continue;
        };
        for raw_decl in require_array(Some(declarations), "functionDeclarations")? {
            let decl = require_object(Some(raw_decl), "function declaration")?;
            let name = require_text(decl.get("name"), "function name", true)?;
            let description = match decl.get("description") {
                None => None,
                Some(d) => Some(require_text(Some(d), "function description", false)?),
            };
            let default_schema = JsonValue::Object(json_obj([
                ("type", JsonValue::from("object")),
                ("properties", JsonValue::Object(JsonObject::new())),
            ]));
            let schema_val = field(decl, "parametersJsonSchema")
                .filter(|v| !v.is_null())
                .or_else(|| decl.get("parameters").filter(|v| !v.is_null()))
                .unwrap_or(&default_schema);
            require_object(Some(schema_val), "function parameters")?;
            let normalized_schema = normalize_gemini_schema(schema_val, 0)?;
            let mut fn_obj = json_obj([("name", JsonValue::from(name))]);
            if let Some(desc) = description {
                fn_obj.set("description", JsonValue::from(desc));
            }
            fn_obj.set("parameters", normalized_schema);
            tools.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("function")),
                ("function", JsonValue::Object(fn_obj)),
            ])));
        }
    }
    Ok(tools)
}

fn project_tool_choice(tool_config: Option<&JsonValue>) -> Result<Option<JsonValue>, CodecError> {
    let Some(raw_cfg) = tool_config else {
        return Ok(None);
    };
    let cfg_obj = require_object(Some(raw_cfg), "toolConfig")?;
    let Some(raw_calling) = field(cfg_obj, "functionCallingConfig") else {
        return Ok(None);
    };
    let calling = require_object(Some(raw_calling), "functionCallingConfig")?;
    let mode = match calling.get("mode") {
        None => "AUTO".to_owned(),
        Some(v) => require_text(Some(v), "function calling mode", false)?.to_uppercase(),
    };
    let mut entries = Vec::new();
    if let Some(raw_names) = field(calling, "allowedFunctionNames") {
        for raw_name in require_array(Some(raw_names), "allowedFunctionNames")? {
            let name = require_text(Some(raw_name), "allowed function name", true)?;
            entries.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("function")),
                (
                    "function",
                    JsonValue::Object(json_obj([("name", JsonValue::from(name))])),
                ),
            ])));
        }
    }
    match mode.as_str() {
        "NONE" => Ok(Some(JsonValue::from("none"))),
        "AUTO" | "MODE_UNSPECIFIED" | "VALIDATED" => {
            if entries.is_empty() {
                Ok(None)
            } else {
                Ok(Some(JsonValue::Object(json_obj([
                    ("type", JsonValue::from("allowed_tools")),
                    (
                        "allowed_tools",
                        JsonValue::Object(json_obj([
                            ("mode", JsonValue::from("auto")),
                            ("tools", JsonValue::Array(entries)),
                        ])),
                    ),
                ]))))
            }
        }
        "ANY" => {
            if entries.len() == 1 {
                Ok(entries.into_iter().next())
            } else if !entries.is_empty() {
                Ok(Some(JsonValue::Object(json_obj([
                    ("type", JsonValue::from("allowed_tools")),
                    (
                        "allowed_tools",
                        JsonValue::Object(json_obj([
                            ("mode", JsonValue::from("required")),
                            ("tools", JsonValue::Array(entries)),
                        ])),
                    ),
                ]))))
            } else {
                Ok(Some(JsonValue::from("required")))
            }
        }
        _ => Err(fail("Unsupported function calling mode")),
    }
}

fn project_response_format(config: &JsonObject) -> Result<Option<JsonValue>, CodecError> {
    let mime = match field(config, "responseMimeType") {
        None => None,
        Some(v) => Some(require_text(Some(v), "responseMimeType", false)?),
    };
    let schema = field(config, "responseJsonSchema")
        .filter(|v| !v.is_null())
        .or_else(|| field(config, "responseSchema").filter(|v| !v.is_null()));
    if let Some(m) = mime
        && m != "application/json"
        && m != "text/plain"
    {
        return Err(fail("Unsupported responseMimeType"));
    }
    if mime == Some("text/plain") || (mime.is_none() && schema.is_none()) {
        return Ok(None);
    }
    let Some(schema_val) = schema else {
        return Ok(Some(JsonValue::Object(json_obj([(
            "type",
            JsonValue::from("json_object"),
        )]))));
    };
    require_object(Some(schema_val), "response schema")?;
    Ok(Some(JsonValue::Object(json_obj([
        ("type", JsonValue::from("json_schema")),
        (
            "json_schema",
            JsonValue::Object(json_obj([
                ("name", JsonValue::from("response")),
                ("schema", normalize_gemini_schema(schema_val, 0)?),
            ])),
        ),
    ]))))
}

fn apply_thinking_config(
    raw: Option<&JsonValue>,
    result: &mut JsonObject,
) -> Result<(), CodecError> {
    let Some(raw_thinking) = raw else {
        return Ok(());
    };
    let thinking = require_object(Some(raw_thinking), "thinkingConfig")?;
    if let Some(raw_level) = field(thinking, "thinkingLevel") {
        let effort = require_text(Some(raw_level), "thinkingLevel", false)?.to_lowercase();
        if matches!(
            effort.as_str(),
            "none" | "minimal" | "low" | "medium" | "high" | "xhigh"
        ) {
            result.set("reasoning_effort", JsonValue::from(effort));
        }
    } else if let Some(raw_budget) = field(thinking, "thinkingBudget") {
        let tokens = require_finite(Some(raw_budget), "thinkingBudget")?;
        if tokens == 0.0 {
            result.set("reasoning_effort", JsonValue::from("none"));
        } else if tokens > 0.0 {
            let effort = if tokens <= 2_048.0 {
                "low"
            } else if tokens <= 12_288.0 {
                "medium"
            } else {
                "high"
            };
            result.set("reasoning_effort", JsonValue::from(effort));
        }
    }
    if let Some(JsonValue::Bool(inc)) = field(thinking, "includeThoughts") {
        result.set("include_reasoning", JsonValue::Bool(*inc));
    }
    Ok(())
}

fn apply_generation_settings(
    raw: Option<&JsonValue>,
    result: &mut JsonObject,
) -> Result<(), CodecError> {
    let Some(raw_cfg) = raw else {
        return Ok(());
    };
    let config = require_object(Some(raw_cfg), "generationConfig")?;
    for (key, chat_key) in [
        ("temperature", "temperature"),
        ("topP", "top_p"),
        ("presencePenalty", "presence_penalty"),
        ("frequencyPenalty", "frequency_penalty"),
    ] {
        if let Some(v) = field(config, key) {
            result.set(chat_key, JsonValue::Number(require_finite(Some(v), key)?));
        }
    }
    if let Some(max_val) = field(config, "maxOutputTokens") {
        let Some(n) = max_val.as_f64().filter(|n| {
            n.is_finite() && n.fract() == 0.0 && *n >= 1.0 && *n <= 9_007_199_254_740_991.0
        }) else {
            return Err(fail("Invalid maxOutputTokens"));
        };
        result.set("max_tokens", JsonValue::Number(n));
    }
    if let Some(seed_val) = field(config, "seed") {
        let Some(n) = seed_val
            .as_f64()
            .filter(|n| n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        else {
            return Err(fail("Invalid seed"));
        };
        result.set("seed", JsonValue::Number(n));
    }
    if let Some(stops) = field(config, "stopSequences") {
        let mut out = Vec::new();
        for stop in require_array(Some(stops), "stopSequences")? {
            out.push(JsonValue::from(require_text(
                Some(stop),
                "stop sequence",
                false,
            )?));
        }
        result.set("stop", JsonValue::Array(out));
    }
    if let Some(candidates) = field(config, "candidateCount")
        && candidates.as_f64() != Some(1.0)
    {
        return Err(fail("candidateCount other than 1 is unsupported"));
    }
    if let Some(fmt) = project_response_format(config)? {
        result.set("response_format", fmt);
    }
    apply_thinking_config(field(config, "thinkingConfig"), result)?;
    Ok(())
}

fn parts_of(content: &JsonObject) -> Result<Vec<&JsonObject>, CodecError> {
    let arr = require_array(field(content, "parts"), "parts")?;
    let mut parts = Vec::with_capacity(arr.len());
    for raw in arr {
        parts.push(require_object(Some(raw), "part")?);
    }
    Ok(parts)
}

fn system_text(value: &JsonValue) -> Result<String, CodecError> {
    if let Some(s) = value.as_str() {
        return Ok(s.to_owned());
    }
    let obj = require_object(Some(value), "systemInstruction")?;
    let parts = parts_of(obj)?;
    let mut pieces = Vec::with_capacity(parts.len());
    for part in parts {
        match part.get("text") {
            None => pieces.push(""),
            Some(v) => pieces.push(require_text(Some(v), "system text", false)?),
        }
    }
    Ok(pieces.join("\n"))
}

fn inline_image(raw: &JsonValue) -> Result<JsonValue, CodecError> {
    let data = require_object(Some(raw), "inlineData")?;
    let mime =
        require_text(field(data, "mimeType"), "inline data media type", true)?.to_lowercase();
    let valid_mime = mime.strip_prefix("image/").is_some_and(|rest| {
        !rest.is_empty()
            && rest.bytes().all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'+' | b'-')
            })
    });
    if !valid_mime {
        return Err(fail("Unsupported inline data media type"));
    }
    let bytes = require_text(data.get("data"), "inline data", true)?;
    if !is_valid_gemini_base64(bytes) {
        return Err(fail("Invalid inline data encoding"));
    }
    Ok(JsonValue::Object(json_obj([
        ("type", JsonValue::from("image_url")),
        (
            "image_url",
            JsonValue::Object(json_obj([(
                "url",
                JsonValue::from(format!("data:{mime};base64,{bytes}")),
            )])),
        ),
    ])))
}

struct PendingCall {
    id: String,
    name: String,
    matched: bool,
}

fn project_chat_messages(
    contents: Option<&JsonValue>,
    system: Option<&JsonValue>,
) -> Result<Vec<JsonValue>, CodecError> {
    let mut messages = Vec::new();
    if let Some(sys) = system {
        let instruction = system_text(sys)?;
        if !instruction.is_empty() {
            messages.push(JsonValue::Object(json_obj([
                ("role", JsonValue::from("system")),
                ("content", JsonValue::from(instruction)),
            ])));
        }
    }

    let mut pending: Vec<PendingCall> = Vec::new();
    let mut by_id: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_name: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut call_count: usize = 0;

    for (ci, raw_content) in require_array(contents, "contents")?.iter().enumerate() {
        let content = require_object(Some(raw_content), "content")?;
        let role = match content.get("role") {
            None => "user",
            Some(v) => require_text(Some(v), "role", false)?,
        };
        if !matches!(role, "user" | "model" | "function" | "tool") {
            return Err(fail("Unsupported role"));
        }
        let parts = parts_of(content)?;
        for part in &parts {
            if field(part, "fileData").is_some()
                || field(part, "executableCode").is_some()
                || field(part, "codeExecutionResult").is_some()
            {
                return Err(fail("Unsupported part"));
            }
        }

        if role == "model" {
            let mut texts: Vec<&str> = Vec::new();
            let mut calls: Vec<JsonValue> = Vec::new();
            let mut pending_sig: Option<String> = None;

            for (pi, part) in parts.iter().enumerate() {
                let part_sig = field(part, "thoughtSignature")
                    .and_then(JsonValue::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                if let Some(text) = part.get("text").and_then(JsonValue::as_str) {
                    if part.get("thought") != Some(&JsonValue::Bool(true)) {
                        texts.push(text);
                    } else if let Some(sig) = part_sig {
                        pending_sig = Some(sig);
                    }
                    continue;
                }
                let Some(raw_call) = field(part, "functionCall") else {
                    if field(part, "inlineData").is_some()
                        || field(part, "functionResponse").is_some()
                    {
                        return Err(fail("Unsupported model part"));
                    }
                    if let Some(sig) = part_sig {
                        pending_sig = Some(sig);
                    }
                    continue;
                };
                call_count += 1;
                if call_count > MAX_GEMINI_TOOL_CALLS {
                    return Err(fail("Too many function calls"));
                }
                let call = require_object(Some(raw_call), "functionCall")?;
                let name = require_text(call.get("name"), "function name", true)?;
                let args = match call.get("args") {
                    None => JsonObject::new(),
                    Some(v) => require_object(Some(v), "function arguments")?.clone(),
                };
                let id = match call.get("id") {
                    None => format!("call_gemini_{ci}_{pi}"),
                    Some(v) => require_text(Some(v), "function call id", true)?.to_owned(),
                };
                if by_id.contains_key(&id) {
                    return Err(fail("Duplicate function call id"));
                }
                let idx = pending.len();
                pending.push(PendingCall {
                    id: id.clone(),
                    name: name.to_owned(),
                    matched: false,
                });
                by_id.insert(id.clone(), idx);
                by_name.entry(name.to_owned()).or_default().push(idx);

                let sig = part_sig.or_else(|| pending_sig.take());
                pending_sig = None;
                let mut call_obj = json_obj([
                    ("id", JsonValue::from(id)),
                    ("type", JsonValue::from("function")),
                    (
                        "function",
                        JsonValue::Object(json_obj([
                            ("name", JsonValue::from(name)),
                            (
                                "arguments",
                                JsonValue::from(JsonValue::Object(args).to_json_string()),
                            ),
                        ])),
                    ),
                ]);
                if let Some(s) = sig.as_deref().filter(|s| is_carryable_signature(s)) {
                    call_obj.set("extra_content", extra_content_for_signature(s));
                }
                calls.push(JsonValue::Object(call_obj));
            }
            let body_text = texts.concat();
            if !body_text.is_empty() || !calls.is_empty() {
                let content_val = if body_text.is_empty() {
                    JsonValue::Null
                } else {
                    JsonValue::from(body_text)
                };
                let mut msg = json_obj([
                    ("role", JsonValue::from("assistant")),
                    ("content", content_val),
                ]);
                if !calls.is_empty() {
                    msg.set("tool_calls", JsonValue::Array(calls));
                }
                messages.push(JsonValue::Object(msg));
            }
            continue;
        }

        let mut tools: Vec<JsonValue> = Vec::new();
        let mut user: Vec<JsonValue> = Vec::new();
        let mut has_image = false;

        for part in parts {
            if let Some(raw_resp) = field(part, "functionResponse") {
                let resp = require_object(Some(raw_resp), "functionResponse")?;
                let name = require_text(resp.get("name"), "function name", true)?;
                let id = match resp.get("id") {
                    None => None,
                    Some(v) => Some(require_text(Some(v), "function response id", true)?),
                };
                let mut target = id
                    .and_then(|cid| by_id.get(cid).copied())
                    .filter(|&idx| !pending[idx].matched && pending[idx].name == name);
                if target.is_none() {
                    target = by_name
                        .get(name)
                        .and_then(|list| list.iter().copied().find(|&idx| !pending[idx].matched));
                }
                let Some(idx) = target else {
                    return Err(fail("Unmatched function response"));
                };
                pending[idx].matched = true;
                let matched_id = pending[idx].id.clone();
                let resp_str = match resp.get("response").filter(|v| !v.is_null()) {
                    Some(v) => v.to_json_string(),
                    None => "{}".to_owned(),
                };
                tools.push(JsonValue::Object(json_obj([
                    ("role", JsonValue::from("tool")),
                    ("tool_call_id", JsonValue::from(matched_id.as_str())),
                    ("content", JsonValue::from(resp_str)),
                ])));
                if let Some(nested) = field(resp, "parts") {
                    for (ni, raw_nested) in require_array(Some(nested), "functionResponse parts")?
                        .iter()
                        .enumerate()
                    {
                        let nested_obj = require_object(Some(raw_nested), "functionResponse part")?;
                        let Some(media) = field(nested_obj, "inlineData") else {
                            return Err(fail("Unsupported functionResponse part"));
                        };
                        if ni == 0 {
                            user.push(JsonValue::Object(json_obj([
                                ("type", JsonValue::from("text")),
                                (
                                    "text",
                                    JsonValue::from(format!(
                                        "Image output of {name} (call {matched_id}):"
                                    )),
                                ),
                            ])));
                        }
                        user.push(inline_image(media)?);
                        has_image = true;
                    }
                }
            } else if let Some(text) = part.get("text").and_then(JsonValue::as_str) {
                if part.get("thought") != Some(&JsonValue::Bool(true)) {
                    user.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("text")),
                        ("text", JsonValue::from(text)),
                    ])));
                }
            } else if let Some(media) = field(part, "inlineData") {
                user.push(inline_image(media)?);
                has_image = true;
            }
        }

        messages.extend(tools);
        if !user.is_empty() {
            let content_val = if has_image {
                JsonValue::Array(user)
            } else {
                let joined: Vec<&str> = user
                    .iter()
                    .filter_map(|p| p.as_object().and_then(|o| o.get("text")?.as_str()))
                    .collect();
                JsonValue::from(joined.join("\n"))
            };
            messages.push(JsonValue::Object(json_obj([
                ("role", JsonValue::from("user")),
                ("content", content_val),
            ])));
        }
    }

    Ok(messages)
}

/// Projects a Gemini `generateContent` request onto a Chat Completions `JsonDoc`.
pub fn gemini_to_chat(model: &str, doc: &JsonDoc, stream: bool) -> Result<JsonDoc, CodecError> {
    let body = require_object(Some(doc.root()), "request")?;
    if model.trim().is_empty() {
        return Err(fail("Invalid model"));
    }
    let messages = project_chat_messages(body.get("contents"), field(body, "systemInstruction"))?;
    let mut result = json_obj([
        ("model", JsonValue::from(model)),
        ("stream", JsonValue::Bool(stream)),
        ("messages", JsonValue::Array(messages)),
    ]);
    if let Some(raw_tools) = body.get("tools") {
        let tools = project_chat_tools(raw_tools)?;
        if !tools.is_empty() {
            result.set("tools", JsonValue::Array(tools));
            if let Some(choice) = project_tool_choice(field(body, "toolConfig"))? {
                result.set("tool_choice", choice);
            }
        }
    }
    apply_generation_settings(field(body, "generationConfig"), &mut result)?;
    Ok(JsonDoc::from_value(JsonValue::Object(result)))
}

/// Convenience projection from Gemini inbound JSON straight to Responses IR JSON + `LossReport`.
pub fn gemini_to_responses(
    model: &str,
    doc: &JsonDoc,
    stream: bool,
    ids: &mut dyn IdGenerator,
    opts: ChatProjectionOptions,
) -> Result<ProjectedResponses, CodecError> {
    check_turn_bytes(doc, opts.limits)?;
    let chat = gemini_to_chat(model, doc, stream)?;
    project_chat_to_responses(&chat, ids, &opts)
}
