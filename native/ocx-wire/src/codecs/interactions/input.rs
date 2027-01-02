use std::collections::BTreeSet;

use crate::codecs::base64::is_valid_gemini_base64;
use crate::codecs::common::{CodecError, json_obj};
use crate::codecs::gemini_client::MAX_GEMINI_TOOL_CALLS;
use crate::codecs::interactions::{fail, require_array, require_object, require_text};
use crate::json_doc::{JsonObject, JsonValue};

fn project_content_part(raw: &JsonValue) -> Result<JsonValue, CodecError> {
    let item = require_object(Some(raw), "content")?;
    let kind =
        if item.get("type").is_none() && item.get("text").and_then(JsonValue::as_str).is_some() {
            "text"
        } else {
            require_text(item.get("type"), "content type", false)?
        };
    if kind == "text" {
        return Ok(JsonValue::Object(json_obj([
            ("type", JsonValue::from("text")),
            (
                "text",
                JsonValue::from(require_text(item.get("text"), "text content", false)?),
            ),
        ])));
    }
    if kind == "image" {
        if item.get("data").is_none() {
            return Err(fail("unsupported content: image without inline data"));
        }
        let mime = require_text(
            item.get("mime_type")
                .filter(|v| !v.is_null())
                .or_else(|| item.get("mimeType").filter(|v| !v.is_null())),
            "image mime_type",
            true,
        )?
        .to_lowercase();
        let valid_mime = mime.strip_prefix("image/").is_some_and(|rest| {
            !rest.is_empty()
                && rest.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'+' | b'-')
                })
        });
        if !valid_mime {
            return Err(fail("unsupported content: image mime_type"));
        }
        let data = require_text(item.get("data"), "image data", true)?;
        if !is_valid_gemini_base64(data) {
            return Err(fail("Invalid image data encoding"));
        }
        return Ok(JsonValue::Object(json_obj([
            ("type", JsonValue::from("image_url")),
            (
                "image_url",
                JsonValue::Object(json_obj([(
                    "url",
                    JsonValue::from(format!("data:{mime};base64,{data}")),
                )])),
            ),
        ])));
    }
    Err(fail(&format!("unsupported content type: {kind}")))
}

fn user_content_value(parts: Vec<JsonValue>) -> JsonValue {
    let has_non_text = parts
        .iter()
        .any(|p| p.as_object().and_then(|o| o.get("type")?.as_str()) != Some("text"));
    if has_non_text {
        JsonValue::Array(parts)
    } else {
        let joined: Vec<&str> = parts
            .iter()
            .filter_map(|p| p.as_object().and_then(|o| o.get("text")?.as_str()))
            .collect();
        JsonValue::from(joined.join("\n"))
    }
}

fn project_content_list(value: &JsonValue, label: &str) -> Result<Vec<JsonValue>, CodecError> {
    if let Some(s) = value.as_str() {
        return Ok(vec![JsonValue::Object(json_obj([
            ("type", JsonValue::from("text")),
            ("text", JsonValue::from(s)),
        ]))]);
    }
    if value.is_object() {
        return Ok(vec![project_content_part(value)?]);
    }
    let arr = require_array(Some(value), label)?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        out.push(project_content_part(item)?);
    }
    Ok(out)
}

fn project_content_text(value: &JsonValue, label: &str) -> Result<String, CodecError> {
    let parts = project_content_list(value, label)?;
    let mut out = String::new();
    for part in parts {
        let obj = part.as_object();
        if obj.and_then(|o| o.get("type")?.as_str()) != Some("text") {
            return Err(fail(&format!("unsupported content in {label}")));
        }
        if let Some(t) = obj.and_then(|o| o.get("text")?.as_str()) {
            out.push_str(t);
        }
    }
    Ok(out)
}

pub(crate) fn system_instruction_text(value: &JsonValue) -> Result<String, CodecError> {
    if let Some(s) = value.as_str() {
        return Ok(s.to_owned());
    }
    let source = require_object(Some(value), "system_instruction")?;
    if let Some(s) = source.get("text").and_then(JsonValue::as_str) {
        return Ok(s.to_owned());
    }
    if let Some(parts) = source.get("parts") {
        let mut texts = Vec::new();
        for raw in require_array(Some(parts), "system_instruction parts")? {
            let p = require_object(Some(raw), "system_instruction part")?;
            texts.push(require_text(
                p.get("text"),
                "system_instruction text",
                false,
            )?);
        }
        return Ok(texts.join("\n"));
    }
    Err(fail("Invalid system_instruction"))
}

fn is_content_item(value: &JsonValue) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if let Some(kind) = obj.get("type").and_then(JsonValue::as_str) {
        return matches!(kind, "text" | "image" | "audio" | "video" | "document");
    }
    obj.get("type").is_none()
        && obj.get("role").is_none()
        && obj.get("text").and_then(JsonValue::as_str).is_some()
}

#[derive(Default)]
struct PendingAssistant {
    content: String,
    calls: Vec<JsonValue>,
}

#[derive(Default)]
pub(crate) struct InputState {
    pub system: Vec<JsonValue>,
    pub messages: Vec<JsonValue>,
    pub steps: Vec<JsonValue>,
    assistant: Option<PendingAssistant>,
    pending_signature: Option<String>,
    calls: BTreeSet<String>,
    pub unmatched: Vec<String>,
    call_count: usize,
}

impl InputState {
    fn flush_assistant(&mut self) {
        let Some(pending) = self.assistant.take() else {
            return;
        };
        if pending.content.is_empty() && pending.calls.is_empty() {
            return;
        }
        let content_val = if pending.content.is_empty() {
            JsonValue::Null
        } else {
            JsonValue::from(pending.content)
        };
        let mut msg = json_obj([
            ("role", JsonValue::from("assistant")),
            ("content", content_val),
        ]);
        if !pending.calls.is_empty() {
            msg.set("tool_calls", JsonValue::Array(pending.calls));
        }
        self.messages.push(JsonValue::Object(msg));
    }

    fn assistant_mut(&mut self) -> &mut PendingAssistant {
        self.assistant.get_or_insert_with(PendingAssistant::default)
    }

    fn apply_step(&mut self, raw: &JsonValue) -> Result<(), CodecError> {
        let step = require_object(Some(raw), "step")?;
        let role = match step.get("role") {
            None => None,
            Some(v) => Some(require_text(Some(v), "role", false)?),
        };
        let kind = if step.get("type").is_none() && role.is_some() {
            "turn"
        } else {
            require_text(step.get("type"), "step type", false)?
        };

        if kind == "turn" {
            let raw_content = step
                .get("content")
                .filter(|v| !v.is_null())
                .or_else(|| step.get("parts").filter(|v| !v.is_null()))
                .ok_or_else(|| fail("Invalid turn content"))?;
            match role {
                Some("user") => {
                    self.flush_assistant();
                    let parts = project_content_list(raw_content, "turn content")?;
                    let step_parts: Vec<JsonValue> = parts
                        .iter()
                        .map(|p| {
                            if p.as_object().and_then(|o| o.get("type")?.as_str()) == Some("text") {
                                p.clone()
                            } else {
                                JsonValue::Object(json_obj([("type", JsonValue::from("image"))]))
                            }
                        })
                        .collect();
                    self.messages.push(JsonValue::Object(json_obj([
                        ("role", JsonValue::from("user")),
                        ("content", user_content_value(parts)),
                    ])));
                    self.steps.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("user_input")),
                        ("content", JsonValue::Array(step_parts)),
                    ])));
                    return Ok(());
                }
                Some("model" | "assistant") => {
                    let text = project_content_text(raw_content, "turn content")?;
                    self.assistant_mut().content.push_str(&text);
                    self.steps.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("model_output")),
                        (
                            "content",
                            JsonValue::Array(vec![JsonValue::Object(json_obj([
                                ("type", JsonValue::from("text")),
                                ("text", JsonValue::from(text)),
                            ]))]),
                        ),
                    ])));
                    return Ok(());
                }
                Some("system" | "developer") => {
                    self.flush_assistant();
                    let text = project_content_text(raw_content, "turn content")?;
                    self.messages.push(JsonValue::Object(json_obj([
                        ("role", JsonValue::from("system")),
                        ("content", JsonValue::from(text)),
                    ])));
                    return Ok(());
                }
                other => {
                    return Err(fail(&format!(
                        "unsupported role: {}",
                        other.unwrap_or("undefined")
                    )));
                }
            }
        }

        if !matches!(
            kind,
            "user_input" | "model_output" | "thought" | "function_call" | "function_result"
        ) {
            return Err(fail(&format!("unsupported step type: {kind}")));
        }
        self.steps.push(JsonValue::Object(step.clone()));

        let empty_arr = JsonValue::Array(Vec::new());
        match kind {
            "user_input" => {
                self.flush_assistant();
                let parts = project_content_list(
                    step.get("content")
                        .filter(|v| !v.is_null())
                        .unwrap_or(&empty_arr),
                    "user_input content",
                )?;
                self.messages.push(JsonValue::Object(json_obj([
                    ("role", JsonValue::from("user")),
                    ("content", user_content_value(parts)),
                ])));
            }
            "model_output" => {
                let text = project_content_text(
                    step.get("content")
                        .filter(|v| !v.is_null())
                        .unwrap_or(&empty_arr),
                    "model_output content",
                )?;
                self.assistant_mut().content.push_str(&text);
            }
            "thought" => {
                if let Some(sig) = step.get("signature") {
                    let s = require_text(Some(sig), "thought signature", true)?;
                    self.pending_signature = Some(s.to_owned());
                }
            }
            "function_call" => {
                self.call_count += 1;
                if self.call_count > MAX_GEMINI_TOOL_CALLS {
                    return Err(fail("Too many function calls"));
                }
                let id = require_text(step.get("id"), "function_call id", true)?;
                if self.calls.contains(id) {
                    return Err(fail("Duplicate function_call id"));
                }
                let name = require_text(step.get("name"), "function_call name", true)?;
                let args = match step.get("arguments") {
                    None => JsonObject::new(),
                    Some(v) => require_object(Some(v), "function_call arguments")?.clone(),
                };
                let sig = self.pending_signature.take();
                self.calls.insert(id.to_owned());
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
                if let Some(s) = sig {
                    call_obj.set(
                        "extra_content",
                        JsonValue::Object(json_obj([(
                            "google",
                            JsonValue::Object(json_obj([(
                                "thought_signature",
                                JsonValue::from(s),
                            )])),
                        )])),
                    );
                }
                self.assistant_mut().calls.push(JsonValue::Object(call_obj));
            }
            "function_result" => {
                self.flush_assistant();
                let call_id = require_text(step.get("call_id"), "function_result call_id", true)?;
                if !self.calls.contains(call_id) {
                    self.unmatched.push(call_id.to_owned());
                }
                let body = match step.get("result") {
                    Some(JsonValue::String(s)) => s
                        .as_str()
                        .ok_or_else(|| fail("Invalid function_result result"))?
                        .to_owned(),
                    Some(v @ JsonValue::Array(_)) => {
                        project_content_text(v, "function_result result")?
                    }
                    Some(v @ JsonValue::Object(_)) => v.to_json_string(),
                    _ => return Err(fail("Invalid function_result result")),
                };
                let is_error = match step.get("is_error") {
                    None => false,
                    Some(JsonValue::Bool(b)) => *b,
                    Some(_) => return Err(fail("Invalid function_result is_error")),
                };
                let content = if is_error {
                    JsonValue::Object(json_obj([("error", JsonValue::from(body))])).to_json_string()
                } else {
                    body
                };
                self.messages.push(JsonValue::Object(json_obj([
                    ("role", JsonValue::from("tool")),
                    ("tool_call_id", JsonValue::from(call_id)),
                    ("content", JsonValue::from(content)),
                ])));
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}

pub(crate) fn project_input_messages(
    input: &JsonValue,
    state: &mut InputState,
) -> Result<(), CodecError> {
    if let Some(s) = input.as_str() {
        state.messages.push(JsonValue::Object(json_obj([
            ("role", JsonValue::from("user")),
            ("content", JsonValue::from(s)),
        ])));
        state.steps.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("user_input")),
            (
                "content",
                JsonValue::Array(vec![JsonValue::Object(json_obj([
                    ("type", JsonValue::from("text")),
                    ("text", JsonValue::from(s)),
                ]))]),
            ),
        ])));
        return Ok(());
    }
    if is_content_item(input) {
        let part = project_content_part(input)?;
        state.messages.push(JsonValue::Object(json_obj([
            ("role", JsonValue::from("user")),
            ("content", user_content_value(vec![part])),
        ])));
        state.steps.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("user_input")),
            ("content", JsonValue::Array(vec![input.clone()])),
        ])));
        return Ok(());
    }
    if input.is_object() {
        state.apply_step(input)?;
        state.flush_assistant();
        return Ok(());
    }
    let items = require_array(Some(input), "input")?;
    if !items.is_empty() && items.iter().all(is_content_item) {
        let mut parts = Vec::with_capacity(items.len());
        for item in items {
            parts.push(project_content_part(item)?);
        }
        state.messages.push(JsonValue::Object(json_obj([
            ("role", JsonValue::from("user")),
            ("content", user_content_value(parts)),
        ])));
        state.steps.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("user_input")),
            ("content", JsonValue::Array(items.to_vec())),
        ])));
        return Ok(());
    }
    for item in items {
        if is_content_item(item) {
            return Err(fail("input mixes content items with steps"));
        }
        state.apply_step(item)?;
    }
    state.flush_assistant();
    Ok(())
}
