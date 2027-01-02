use crate::codecs::common::{CodecError, json_obj, obj_u64};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InteractionMeta {
    pub id: String,
    pub model: String,
    pub created: String,
    pub previous_interaction_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct InteractionCall {
    pub id: String,
    pub name: String,
    pub arguments: JsonObject,
    pub signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct InteractionAnswer {
    pub reasoning: String,
    pub content: String,
    pub calls: Vec<InteractionCall>,
    pub status: String,
    pub usage: Option<JsonObject>,
}

pub(crate) fn interaction_status(finish: Option<&JsonValue>) -> Option<&'static str> {
    match finish?.as_str()? {
        "stop" => Some("completed"),
        "tool_calls" | "function_call" => Some("requires_action"),
        "length" | "content_filter" => Some("incomplete"),
        _ => None,
    }
}

/// Converts OpenAI Chat Completions usage to Gemini Interactions usage (`total_*` keys;
/// `total_output_tokens` excludes `total_thought_tokens`).
pub fn interaction_usage(value: Option<&JsonValue>) -> Option<JsonObject> {
    let u = value?.as_object()?;
    let prompt = obj_u64(u, "prompt_tokens");
    let completion = obj_u64(u, "completion_tokens");
    if prompt.is_none() && completion.is_none() {
        return None;
    }
    let thoughts = u
        .get("completion_tokens_details")
        .and_then(JsonValue::as_object)
        .and_then(|d| obj_u64(d, "reasoning_tokens"))
        .unwrap_or(0);
    let cached = u
        .get("prompt_tokens_details")
        .and_then(JsonValue::as_object)
        .and_then(|d| obj_u64(d, "cached_tokens"))
        .unwrap_or(0);
    let p = prompt.unwrap_or(0);
    let c = completion.unwrap_or(0);
    Some(json_obj([
        ("total_input_tokens", JsonValue::from(p)),
        ("total_cached_tokens", JsonValue::from(cached)),
        (
            "total_output_tokens",
            JsonValue::from(c.saturating_sub(thoughts)),
        ),
        ("total_thought_tokens", JsonValue::from(thoughts)),
        ("total_tokens", JsonValue::from(p.saturating_add(c))),
    ]))
}

pub(crate) fn parse_call_arguments(raw: Option<&JsonValue>) -> Result<JsonObject, CodecError> {
    let val = match raw {
        None | Some(JsonValue::Null) => JsonValue::Object(JsonObject::new()),
        Some(JsonValue::String(s)) => {
            let text = s
                .as_str()
                .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat tool arguments"))?;
            if text.trim().is_empty() {
                JsonValue::Object(JsonObject::new())
            } else {
                JsonDoc::parse_str(text)
                    .map_err(|_| CodecError::invalid_stream_shape("Invalid Chat tool arguments"))?
                    .root()
                    .clone()
            }
        }
        Some(other) => other.clone(),
    };
    match val.as_object() {
        Some(obj) => Ok(obj.clone()),
        None => Err(CodecError::invalid_stream_shape(
            "Invalid Chat tool arguments",
        )),
    }
}

pub(crate) fn call_signature(call: &JsonObject) -> Option<String> {
    let google = call
        .get("extra_content")?
        .as_object()?
        .get("google")?
        .as_object()?;
    let sig = google.get("thought_signature")?.as_str()?;
    (!sig.is_empty()).then(|| sig.to_owned())
}

fn output_steps(answer: &InteractionAnswer) -> Vec<JsonValue> {
    let mut steps = Vec::new();
    if !answer.reasoning.is_empty() {
        steps.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("thought")),
            (
                "summary",
                JsonValue::Array(vec![JsonValue::Object(json_obj([
                    ("type", JsonValue::from("text")),
                    ("text", JsonValue::from(answer.reasoning.as_str())),
                ]))]),
            ),
        ])));
    }
    if !answer.content.is_empty() {
        steps.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("model_output")),
            (
                "content",
                JsonValue::Array(vec![JsonValue::Object(json_obj([
                    ("type", JsonValue::from("text")),
                    ("text", JsonValue::from(answer.content.as_str())),
                ]))]),
            ),
        ])));
    }
    for call in &answer.calls {
        if let Some(sig) = &call.signature {
            steps.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("thought")),
                ("signature", JsonValue::from(sig.as_str())),
            ])));
        }
        steps.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("function_call")),
            ("id", JsonValue::from(call.id.as_str())),
            ("name", JsonValue::from(call.name.as_str())),
            ("arguments", JsonValue::Object(call.arguments.clone())),
        ])));
    }
    steps
}

pub fn interaction_assistant_message(answer: &InteractionAnswer) -> Option<JsonValue> {
    if answer.content.is_empty() && answer.calls.is_empty() {
        return None;
    }
    let content_val = if answer.content.is_empty() {
        JsonValue::Null
    } else {
        JsonValue::from(answer.content.as_str())
    };
    let mut msg = json_obj([
        ("role", JsonValue::from("assistant")),
        ("content", content_val),
    ]);
    if !answer.calls.is_empty() {
        let calls: Vec<JsonValue> = answer
            .calls
            .iter()
            .map(|c| {
                let mut obj = json_obj([
                    ("id", JsonValue::from(c.id.as_str())),
                    ("type", JsonValue::from("function")),
                    (
                        "function",
                        JsonValue::Object(json_obj([
                            ("name", JsonValue::from(c.name.as_str())),
                            (
                                "arguments",
                                JsonValue::from(
                                    JsonValue::Object(c.arguments.clone()).to_json_string(),
                                ),
                            ),
                        ])),
                    ),
                ]);
                if let Some(sig) = &c.signature {
                    obj.set(
                        "extra_content",
                        JsonValue::Object(json_obj([(
                            "google",
                            JsonValue::Object(json_obj([(
                                "thought_signature",
                                JsonValue::from(sig.as_str()),
                            )])),
                        )])),
                    );
                }
                JsonValue::Object(obj)
            })
            .collect();
        msg.set("tool_calls", JsonValue::Array(calls));
    }
    Some(JsonValue::Object(msg))
}

pub fn interaction_resource(
    meta: &InteractionMeta,
    answer: &InteractionAnswer,
    updated: Option<&str>,
) -> JsonDoc {
    let mut out = json_obj([
        ("id", JsonValue::from(meta.id.as_str())),
        ("object", JsonValue::from("interaction")),
        ("status", JsonValue::from(answer.status.as_str())),
        ("created", JsonValue::from(meta.created.as_str())),
        ("updated", JsonValue::from(updated.unwrap_or(&meta.created))),
        ("model", JsonValue::from(meta.model.as_str())),
    ]);
    if let Some(prev) = &meta.previous_interaction_id {
        out.set("previous_interaction_id", JsonValue::from(prev.as_str()));
    }
    out.set("steps", JsonValue::Array(output_steps(answer)));
    if let Some(usage) = &answer.usage {
        out.set("usage", JsonValue::Object(usage.clone()));
    }
    JsonDoc::from_value(JsonValue::Object(out))
}

/// Converts a complete buffered Chat Completions response into an `InteractionAnswer`.
pub fn chat_completion_answer(chat_response: &JsonDoc) -> Result<InteractionAnswer, CodecError> {
    let body = chat_response
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat response"))?;
    let choices = body
        .get("choices")
        .and_then(JsonValue::as_array)
        .filter(|c| c.len() == 1)
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat choices"))?;
    let choice = choices[0]
        .as_object()
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat choice"))?;
    let status = interaction_status(choice.get("finish_reason")).ok_or_else(|| {
        CodecError::invalid_stream_shape("Chat completion did not finish successfully")
    })?;
    let message = choice
        .get("message")
        .and_then(JsonValue::as_object)
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat message"))?;
    let reasoning = message
        .get("reasoning_content")
        .filter(|v| !v.is_null())
        .or_else(|| message.get("reasoning"))
        .and_then(JsonValue::as_str)
        .unwrap_or("")
        .to_owned();
    let content = match message.get("content") {
        None | Some(JsonValue::Null) => String::new(),
        Some(JsonValue::String(s)) => s
            .as_str()
            .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat content"))?
            .to_owned(),
        Some(_) => return Err(CodecError::invalid_stream_shape("Invalid Chat content")),
    };

    let mut calls = Vec::new();
    if let Some(raw_calls) = message.get("tool_calls") {
        let arr = raw_calls
            .as_array()
            .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat tool calls"))?;
        for (index, raw) in arr.iter().enumerate() {
            let call = raw
                .as_object()
                .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat tool call"))?;
            let func = call
                .get("function")
                .and_then(JsonValue::as_object)
                .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat tool function"))?;
            let name = func
                .get("name")
                .and_then(JsonValue::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool name"))?;
            let id = match call.get("id").and_then(JsonValue::as_str) {
                Some(s) if !s.is_empty() => s.to_owned(),
                _ => format!("call_interaction_{index}"),
            };
            calls.push(InteractionCall {
                id,
                name: name.to_owned(),
                arguments: parse_call_arguments(func.get("arguments"))?,
                signature: call_signature(call),
            });
        }
    }

    Ok(InteractionAnswer {
        reasoning,
        content,
        calls,
        status: status.to_owned(),
        usage: interaction_usage(body.get("usage")),
    })
}
