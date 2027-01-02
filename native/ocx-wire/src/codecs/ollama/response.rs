use std::collections::BTreeMap;

use crate::codecs::common::{CodecError, json_obj, obj_u64};
use crate::codecs::ollama::OllamaKind;
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

fn ollama_usage_fields(value: Option<&JsonValue>, out: &mut JsonObject) {
    let Some(u) = value.and_then(JsonValue::as_object) else {
        return;
    };
    if let Some(prompt) = obj_u64(u, "prompt_tokens") {
        out.set("prompt_eval_count", JsonValue::from(prompt));
    }
    if let Some(completion) = obj_u64(u, "completion_tokens") {
        out.set("eval_count", JsonValue::from(completion));
    }
}

fn ollama_finish(value: Option<&JsonValue>) -> Option<&'static str> {
    match value.and_then(JsonValue::as_str)? {
        "stop" => Some("stop"),
        "tool_calls" => Some("tool_calls"),
        "length" => Some("length"),
        _ => None,
    }
}

fn native_error_doc() -> JsonDoc {
    JsonDoc::from_value(JsonValue::Object(json_obj([(
        "error",
        JsonValue::from("Chat completion did not finish successfully"),
    )])))
}

fn convert_native_calls(calls: &JsonValue) -> Result<Vec<JsonValue>, String> {
    let Some(arr) = calls.as_array() else {
        return Err("Invalid Chat tool calls".to_owned());
    };
    let mut out = Vec::with_capacity(arr.len());
    for (i, raw) in arr.iter().enumerate() {
        let Some(call) = raw.as_object() else {
            return Err("Invalid response tool call".to_owned());
        };
        let Some(func) = call.get("function").and_then(JsonValue::as_object) else {
            return Err("Invalid response tool function".to_owned());
        };
        let Some(name) = func
            .get("name")
            .and_then(JsonValue::as_str)
            .filter(|s| !s.trim().is_empty())
        else {
            return Err("Invalid response tool name".to_owned());
        };
        let args_val = match func.get("arguments") {
            Some(JsonValue::String(s)) => {
                let text = s
                    .as_str()
                    .ok_or_else(|| "Invalid Chat tool arguments".to_owned())?;
                JsonDoc::parse_str(text)
                    .map_err(|_| "Invalid Chat tool arguments".to_owned())?
                    .root()
                    .clone()
            }
            Some(other) => other.clone(),
            None => return Err("Invalid response tool arguments".to_owned()),
        };
        if !args_val.is_object() {
            return Err("Invalid response tool arguments".to_owned());
        }
        let id = match call.get("id").and_then(JsonValue::as_str) {
            Some(s) if !s.is_empty() => s.to_owned(),
            _ => format!("call_ollama_response_{i}"),
        };
        out.push(JsonValue::Object(json_obj([
            ("id", JsonValue::from(id)),
            (
                "function",
                JsonValue::Object(json_obj([
                    ("name", JsonValue::from(name)),
                    ("arguments", args_val),
                ])),
            ),
        ])));
    }
    Ok(out)
}

fn build_record_payload(
    kind: OllamaKind,
    model: &str,
    created_at: &str,
    text: &str,
    calls: Option<Vec<JsonValue>>,
    done: bool,
) -> JsonObject {
    let mut out = json_obj([
        ("model", JsonValue::from(model)),
        ("created_at", JsonValue::from(created_at)),
    ]);
    match kind {
        OllamaKind::Chat => {
            let mut msg = json_obj([
                ("role", JsonValue::from("assistant")),
                ("content", JsonValue::from(text)),
            ]);
            if let Some(c) = calls
                && !c.is_empty()
            {
                msg.set("tool_calls", JsonValue::Array(c));
            }
            out.set("message", JsonValue::Object(msg));
        }
        OllamaKind::Generate => {
            out.set("response", JsonValue::from(text));
        }
    }
    out.set("done", JsonValue::Bool(done));
    out
}

/// Encodes a complete buffered Chat Completions response into an Ollama native response.
pub fn ollama_buffered_response(
    kind: OllamaKind,
    model: &str,
    chat_response: &JsonDoc,
    created_at: &str,
) -> JsonDoc {
    let Some(body) = chat_response.root().as_object() else {
        return native_error_doc();
    };
    let Some(choices) = body.get("choices").and_then(JsonValue::as_array) else {
        return native_error_doc();
    };
    if choices.len() != 1 {
        return native_error_doc();
    }
    let Some(choice) = choices[0].as_object() else {
        return native_error_doc();
    };
    let Some(reason) = ollama_finish(choice.get("finish_reason")) else {
        return native_error_doc();
    };
    let Some(msg) = choice.get("message").and_then(JsonValue::as_object) else {
        return native_error_doc();
    };
    let text = match msg.get("content") {
        None | Some(JsonValue::Null) => "",
        Some(JsonValue::String(s)) => match s.as_str() {
            Some(v) => v,
            None => return native_error_doc(),
        },
        Some(_) => return native_error_doc(),
    };
    let calls = match msg.get("tool_calls") {
        None => None,
        Some(raw_calls) => match convert_native_calls(raw_calls) {
            Ok(c) => Some(c),
            Err(_) => return native_error_doc(),
        },
    };
    if kind == OllamaKind::Generate && calls.as_ref().is_some_and(|c| !c.is_empty()) {
        return native_error_doc();
    }
    let mut out = build_record_payload(kind, model, created_at, text, calls, true);
    out.set("done_reason", JsonValue::from(reason));
    ollama_usage_fields(body.get("usage"), &mut out);
    JsonDoc::from_value(JsonValue::Object(out))
}

#[derive(Debug, Clone, Default)]
struct StreamTool {
    id: Option<String>,
    name: String,
    arguments: String,
}

#[derive(Debug, Clone)]
pub struct OllamaStreamState {
    pub kind: OllamaKind,
    pub model: String,
    pub created_at: String,
    finish_reason: Option<JsonValue>,
    usage: JsonObject,
    tools: BTreeMap<usize, StreamTool>,
    tools_emitted: bool,
}

impl OllamaStreamState {
    pub fn new(kind: OllamaKind, model: impl Into<String>, created_at: impl Into<String>) -> Self {
        Self {
            kind,
            model: model.into(),
            created_at: created_at.into(),
            finish_reason: None,
            usage: JsonObject::new(),
            tools: BTreeMap::new(),
            tools_emitted: false,
        }
    }
}

/// Consumes one parsed Chat Completions SSE chunk into zero or more Ollama NDJSON records.
pub fn consume_ollama_chat_chunk(
    state: &mut OllamaStreamState,
    chunk: &JsonDoc,
) -> Result<Vec<JsonDoc>, CodecError> {
    let body = chunk
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat chunk"))?;
    if body.get("error").is_some() {
        return Err(CodecError::invalid_stream_shape("Chat stream error"));
    }
    if let Some(u) = body.get("usage")
        && !u.is_null()
    {
        let mut next_usage = JsonObject::new();
        ollama_usage_fields(Some(u), &mut next_usage);
        state.usage = next_usage;
    }
    let Some(choices) = body.get("choices").and_then(JsonValue::as_array) else {
        return Err(CodecError::invalid_stream_shape(
            "Invalid Chat chunk choices",
        ));
    };
    if choices.len() > 1 {
        return Err(CodecError::invalid_stream_shape(
            "Invalid Chat chunk choices",
        ));
    }
    if choices.is_empty() {
        return Ok(Vec::new());
    }
    let choice = choices[0]
        .as_object()
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat choice"))?;
    let delta = choice
        .get("delta")
        .and_then(JsonValue::as_object)
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat delta"))?;
    if state.finish_reason.is_some() {
        return Err(CodecError::invalid_stream_shape("Chat chunk after finish"));
    }

    let mut records = Vec::new();
    if let Some(raw_content) = delta.get("content")
        && !raw_content.is_null()
    {
        let text = raw_content
            .as_str()
            .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat content"))?;
        if !text.is_empty() {
            let rec = build_record_payload(
                state.kind,
                &state.model,
                &state.created_at,
                text,
                None,
                false,
            );
            records.push(JsonDoc::from_value(JsonValue::Object(rec)));
        }
    }

    if let Some(raw_calls) = delta.get("tool_calls") {
        if state.kind != OllamaKind::Chat || state.tools_emitted {
            return Err(CodecError::invalid_stream_shape("Invalid Chat tool delta"));
        }
        let Some(arr) = raw_calls.as_array() else {
            return Err(CodecError::invalid_stream_shape("Invalid Chat tool delta"));
        };
        for raw in arr {
            let call = raw
                .as_object()
                .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool delta"))?;
            let index = obj_u64(call, "index")
                .and_then(|v| usize::try_from(v).ok())
                .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool index"))?;
            let current = state.tools.entry(index).or_default();
            if let Some(raw_id) = call.get("id") {
                let id = raw_id
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool id"))?;
                if current.id.as_deref().is_some_and(|prev| prev != id) {
                    return Err(CodecError::invalid_stream_shape("Conflicting tool id"));
                }
                current.id = Some(id.to_owned());
            }
            if let Some(raw_fn) = call.get("function") {
                let func = raw_fn
                    .as_object()
                    .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool function"))?;
                if let Some(raw_name) = func.get("name") {
                    let name = raw_name
                        .as_str()
                        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool name"))?;
                    current.name.push_str(name);
                }
                if let Some(raw_args) = func.get("arguments") {
                    let args = raw_args.as_str().ok_or_else(|| {
                        CodecError::invalid_stream_shape("Invalid tool arguments")
                    })?;
                    current.arguments.push_str(args);
                }
            }
        }
    }

    if let Some(fr) = choice.get("finish_reason")
        && !fr.is_null()
    {
        state.finish_reason = Some(fr.clone());
        if fr.as_str() == Some("tool_calls") && !state.tools.is_empty() {
            let mut raw_calls = Vec::with_capacity(state.tools.len());
            for (&index, tool) in &state.tools {
                let id = tool
                    .id
                    .clone()
                    .unwrap_or_else(|| format!("call_ollama_response_{index}"));
                raw_calls.push(JsonValue::Object(json_obj([
                    ("id", JsonValue::from(id)),
                    (
                        "function",
                        JsonValue::Object(json_obj([
                            ("name", JsonValue::from(tool.name.as_str())),
                            ("arguments", JsonValue::from(tool.arguments.as_str())),
                        ])),
                    ),
                ])));
            }
            let converted = convert_native_calls(&JsonValue::Array(raw_calls))
                .map_err(CodecError::invalid_stream_shape)?;
            let rec = build_record_payload(
                state.kind,
                &state.model,
                &state.created_at,
                "",
                Some(converted),
                false,
            );
            records.push(JsonDoc::from_value(JsonValue::Object(rec)));
            state.tools_emitted = true;
        }
    }

    Ok(records)
}

/// Emits the terminal Ollama NDJSON record after successful upstream settlement.
pub fn ollama_stream_terminal(state: &OllamaStreamState) -> JsonDoc {
    let Some(reason) = ollama_finish(state.finish_reason.as_ref()) else {
        return native_error_doc();
    };
    if !state.tools.is_empty() && !state.tools_emitted {
        return native_error_doc();
    }
    let mut out = build_record_payload(state.kind, &state.model, &state.created_at, "", None, true);
    out.set("done_reason", JsonValue::from(reason));
    for (k, v) in state.usage.iter() {
        out.set(k.into_owned(), v.clone());
    }
    JsonDoc::from_value(JsonValue::Object(out))
}
