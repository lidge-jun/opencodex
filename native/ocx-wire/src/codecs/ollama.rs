mod response;

use std::collections::{BTreeMap, BTreeSet};

use crate::codecs::base64::decode_base64_canonical;
use crate::codecs::chat::{ChatProjectionOptions, project_chat_to_responses};
use crate::codecs::common::{
    CodecError, IdGenerator, ProjectedResponses, check_turn_bytes, json_obj,
};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub use response::{
    OllamaStreamState, consume_ollama_chat_chunk, ollama_buffered_response, ollama_stream_terminal,
};

pub const MAX_OLLAMA_TOOL_CALLS: usize = 1_024;
const OLLAMA_ERROR_CODE: &str = "invalid_ollama_request";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OllamaKind {
    Chat,
    Generate,
}

fn fail(message: &str) -> CodecError {
    CodecError::invalid_request_coded(OLLAMA_ERROR_CODE, message)
}

fn require_object<'a>(
    value: Option<&'a JsonValue>,
    label: &str,
) -> Result<&'a JsonObject, CodecError> {
    value
        .and_then(JsonValue::as_object)
        .ok_or_else(|| fail(&format!("Invalid {label}")))
}

fn check_allowed_keys(obj: &JsonObject, allowed: &[&str], label: &str) -> Result<(), CodecError> {
    for (key, _) in obj.iter() {
        let Some(name) = key.as_str() else {
            return Err(fail(&format!("Unsupported {label} field")));
        };
        if !allowed.contains(&name) {
            return Err(fail(&format!("Unsupported {label} field")));
        }
    }
    Ok(())
}

fn require_string<'a>(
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

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) {
        Some("image/png")
    } else if bytes.starts_with(&[255, 216, 255]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn project_image(value: &JsonValue) -> Result<JsonValue, CodecError> {
    let data = require_string(Some(value), "image", true)?;
    let decoded = decode_base64_canonical(data).ok_or_else(|| fail("Invalid image encoding"))?;
    let mime = sniff_image_mime(&decoded).ok_or_else(|| fail("Unsupported image media"))?;
    Ok(JsonValue::Object(json_obj([
        ("type", JsonValue::from("image_url")),
        (
            "image_url",
            JsonValue::Object(json_obj([(
                "url",
                JsonValue::from(format!("data:{mime};base64,{data}")),
            )])),
        ),
    ])))
}

fn project_content(
    text: Option<&JsonValue>,
    images: Option<&JsonValue>,
) -> Result<JsonValue, CodecError> {
    let value = require_string(text, "content", false)?;
    let Some(raw_images) = images else {
        return Ok(JsonValue::from(value));
    };
    let Some(arr) = raw_images.as_array() else {
        return Err(fail("Invalid images"));
    };
    if arr.is_empty() {
        return Ok(JsonValue::from(value));
    }
    let mut parts = Vec::with_capacity(arr.len() + 1);
    parts.push(JsonValue::Object(json_obj([
        ("type", JsonValue::from("text")),
        ("text", JsonValue::from(value)),
    ])));
    for item in arr {
        parts.push(project_image(item)?);
    }
    Ok(JsonValue::Array(parts))
}

fn project_request_tools(value: &JsonValue) -> Result<JsonValue, CodecError> {
    let Some(arr) = value.as_array() else {
        return Err(fail("Invalid tools"));
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let tool = require_object(Some(item), "tool")?;
        check_allowed_keys(tool, &["type", "function"], "tool")?;
        if tool.get("type").and_then(JsonValue::as_str) != Some("function") {
            return Err(fail("Unsupported tool type"));
        }
        let func = require_object(tool.get("function"), "tool function")?;
        check_allowed_keys(
            func,
            &["name", "description", "parameters"],
            "tool function",
        )?;
        require_string(func.get("name"), "tool name", true)?;
        if let Some(desc) = func.get("description") {
            require_string(Some(desc), "tool description", false)?;
        }
        require_object(func.get("parameters"), "tool parameters")?;
        out.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("function")),
            ("function", JsonValue::Object(func.clone())),
        ])));
    }
    Ok(JsonValue::Array(out))
}

#[derive(Debug, Clone)]
struct PendingCall {
    id: String,
    name: String,
    group_idx: usize,
    matched: bool,
}

fn project_chat_messages(raw_messages: &[JsonValue]) -> Result<Vec<JsonValue>, CodecError> {
    let mut messages = Vec::with_capacity(raw_messages.len());
    let mut pending: Vec<PendingCall> = Vec::new();
    let mut id_to_idx: BTreeMap<String, usize> = BTreeMap::new();
    let mut groups: Vec<BTreeSet<usize>> = Vec::new();
    let mut pending_by_name: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut call_count: usize = 0;

    for (mi, raw) in raw_messages.iter().enumerate() {
        let msg = require_object(Some(raw), "message")?;
        let role = require_string(msg.get("role"), "role", false)?;
        let allowed_msg: &[&str] = match role {
            "user" => &["role", "content", "images"],
            "assistant" => &["role", "content", "tool_calls"],
            "tool" => &["role", "content", "tool_name", "tool_call_id"],
            "system" => &["role", "content"],
            _ => return Err(fail("Unsupported role")),
        };
        check_allowed_keys(msg, allowed_msg, "message")?;
        let projected_content = project_content(
            msg.get("content"),
            if role == "user" {
                msg.get("images")
            } else {
                None
            },
        )?;
        let mut projected = json_obj([
            ("role", JsonValue::from(role)),
            ("content", projected_content),
        ]);

        if role == "assistant"
            && let Some(raw_calls) = msg.get("tool_calls")
        {
            let Some(calls_arr) = raw_calls.as_array() else {
                return Err(fail("Invalid tool calls"));
            };
            if call_count.saturating_add(calls_arr.len()) > MAX_OLLAMA_TOOL_CALLS {
                return Err(fail("Too many tool calls"));
            }
            call_count += calls_arr.len();
            let mut turn_groups: BTreeMap<String, usize> = BTreeMap::new();
            let mut wire_calls = Vec::with_capacity(calls_arr.len());

            for (ci, raw_call) in calls_arr.iter().enumerate() {
                let call = require_object(Some(raw_call), "tool call")?;
                check_allowed_keys(call, &["id", "function"], "tool call")?;
                let func = require_object(call.get("function"), "tool call function")?;
                check_allowed_keys(func, &["name", "arguments"], "tool call function")?;
                let name = require_string(func.get("name"), "tool name", true)?;
                let args = require_object(func.get("arguments"), "tool arguments")?;
                let id = match call.get("id") {
                    None => format!("call_ollama_{mi}_{ci}"),
                    Some(v) => require_string(Some(v), "tool call id", true)?.to_owned(),
                };
                if id_to_idx.contains_key(&id) {
                    return Err(fail("Duplicate tool call id"));
                }
                let group_idx = *turn_groups.entry(name.to_owned()).or_insert_with(|| {
                    let idx = groups.len();
                    groups.push(BTreeSet::new());
                    idx
                });
                let pending_idx = pending.len();
                pending.push(PendingCall {
                    id: id.clone(),
                    name: name.to_owned(),
                    group_idx,
                    matched: false,
                });
                groups[group_idx].insert(pending_idx);
                id_to_idx.insert(id.clone(), pending_idx);

                let args_str = JsonValue::Object(args.clone()).to_json_string();
                wire_calls.push(JsonValue::Object(json_obj([
                    ("id", JsonValue::from(id)),
                    ("type", JsonValue::from("function")),
                    (
                        "function",
                        JsonValue::Object(json_obj([
                            ("name", JsonValue::from(name)),
                            ("arguments", JsonValue::from(args_str)),
                        ])),
                    ),
                ])));
            }
            for (name, group_idx) in turn_groups {
                pending_by_name.entry(name).or_default().push(group_idx);
            }
            projected.set("tool_calls", JsonValue::Array(wire_calls));
        }

        if role == "tool" {
            let id = match msg.get("tool_call_id") {
                None => None,
                Some(v) => Some(require_string(Some(v), "tool call id", true)?),
            };
            let name = match msg.get("tool_name") {
                None => None,
                Some(v) => Some(require_string(Some(v), "tool name", true)?),
            };
            let candidate_idx = if let Some(call_id) = id {
                id_to_idx.get(call_id).copied()
            } else if let Some(tool_name) = name {
                if let Some(stack) = pending_by_name.get_mut(tool_name) {
                    while stack.last().is_some_and(|&g| groups[g].is_empty()) {
                        stack.pop();
                    }
                    if let Some(&top_group) = stack.last() {
                        if groups[top_group].len() != 1 {
                            return Err(fail("Ambiguous tool result"));
                        }
                        groups[top_group].iter().next().copied()
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };

            let Some(idx) = candidate_idx else {
                return Err(fail("Unmatched tool result"));
            };
            if pending[idx].matched || name.is_some_and(|expected| pending[idx].name != expected) {
                return Err(fail("Unmatched tool result"));
            }
            pending[idx].matched = true;
            let group_idx = pending[idx].group_idx;
            groups[group_idx].remove(&idx);
            projected.set("tool_call_id", JsonValue::from(pending[idx].id.clone()));
        }

        messages.push(JsonValue::Object(projected));
    }
    Ok(messages)
}

/// Projects an Ollama `/api/chat` or `/api/generate` request into a Chat Completions `JsonDoc`.
pub fn ollama_to_chat(kind: OllamaKind, doc: &JsonDoc) -> Result<JsonDoc, CodecError> {
    let body = require_object(Some(doc.root()), "request")?;
    let allowed: &[&str] = match kind {
        OllamaKind::Chat => &["model", "messages", "stream", "options", "format", "tools"],
        OllamaKind::Generate => &[
            "model", "prompt", "system", "images", "stream", "options", "format",
        ],
    };
    check_allowed_keys(body, allowed, "request")?;
    let model = require_string(body.get("model"), "model", true)?;
    let stream = match body.get("stream") {
        None => true,
        Some(JsonValue::Bool(b)) => *b,
        Some(_) => return Err(fail("Invalid stream")),
    };

    let mut result = json_obj([
        ("model", JsonValue::from(model)),
        ("stream", JsonValue::Bool(stream)),
        ("messages", JsonValue::Array(Vec::new())),
    ]);

    let messages = match kind {
        OllamaKind::Generate => {
            let mut list = Vec::new();
            if let Some(sys) = body.get("system") {
                let text = require_string(Some(sys), "system", false)?;
                list.push(JsonValue::Object(json_obj([
                    ("role", JsonValue::from("system")),
                    ("content", JsonValue::from(text)),
                ])));
            }
            let content = project_content(body.get("prompt"), body.get("images"))?;
            list.push(JsonValue::Object(json_obj([
                ("role", JsonValue::from("user")),
                ("content", content),
            ])));
            list
        }
        OllamaKind::Chat => {
            let Some(raw_messages) = body.get("messages").and_then(JsonValue::as_array) else {
                return Err(fail("Invalid messages"));
            };
            let list = project_chat_messages(raw_messages)?;
            if let Some(raw_tools) = body.get("tools") {
                result.set("tools", project_request_tools(raw_tools)?);
            }
            list
        }
    };
    result.set("messages", JsonValue::Array(messages));

    if let Some(raw_opts) = body.get("options") {
        let opts = require_object(Some(raw_opts), "options")?;
        check_allowed_keys(
            opts,
            &["temperature", "top_p", "num_predict", "stop"],
            "option",
        )?;
        for (key, chat_key) in [
            ("temperature", "temperature"),
            ("top_p", "top_p"),
            ("num_predict", "max_tokens"),
        ] {
            if let Some(v) = opts.get(key) {
                let Some(num) = v.as_f64().filter(|n| n.is_finite()) else {
                    return Err(fail("Invalid option"));
                };
                if key == "num_predict"
                    && (num.fract() != 0.0 || !(1.0..=9_007_199_254_740_991.0).contains(&num))
                {
                    return Err(fail("Invalid option"));
                }
                result.set(chat_key, JsonValue::Number(num));
            }
        }
        if let Some(raw_stop) = opts.get("stop") {
            let Some(arr) = raw_stop.as_array() else {
                return Err(fail("Invalid stop option"));
            };
            if !arr.iter().all(|v| v.as_str().is_some()) {
                return Err(fail("Invalid stop option"));
            }
            result.set("stop", JsonValue::Array(arr.to_vec()));
        }
    }

    if let Some(format) = body.get("format") {
        if format.as_str() != Some("json") {
            return Err(fail("Unsupported format"));
        }
        result.set(
            "response_format",
            JsonValue::Object(json_obj([("type", JsonValue::from("json_object"))])),
        );
    }

    Ok(JsonDoc::from_value(JsonValue::Object(result)))
}

/// Convenience projection from Ollama inbound JSON straight to Responses IR JSON + `LossReport`.
pub fn ollama_to_responses(
    kind: OllamaKind,
    doc: &JsonDoc,
    ids: &mut dyn IdGenerator,
    opts: ChatProjectionOptions,
) -> Result<ProjectedResponses, CodecError> {
    check_turn_bytes(doc, opts.limits)?;
    let chat = ollama_to_chat(kind, doc)?;
    project_chat_to_responses(&chat, ids, &opts)
}
