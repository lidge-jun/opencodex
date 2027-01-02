use std::collections::BTreeMap;

use crate::codecs::common::{CodecError, CodecLimits, json_obj, obj_u64};
use crate::codecs::gemini_client::{MAX_GEMINI_TOOL_CALLS, normalized_extra_content_signature};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

fn gemini_usage_metadata(value: Option<&JsonValue>) -> Option<JsonObject> {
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
    let mut out = json_obj([
        ("promptTokenCount", JsonValue::from(p)),
        (
            "candidatesTokenCount",
            JsonValue::from(c.saturating_sub(thoughts)),
        ),
        ("totalTokenCount", JsonValue::from(p.saturating_add(c))),
    ]);
    if thoughts > 0 {
        out.set("thoughtsTokenCount", JsonValue::from(thoughts));
    }
    if cached > 0 {
        out.set("cachedContentTokenCount", JsonValue::from(cached));
    }
    Some(out)
}

fn gemini_finish_reason(value: Option<&JsonValue>) -> Option<&'static str> {
    match value.and_then(JsonValue::as_str)? {
        "stop" | "tool_calls" | "function_call" => Some("STOP"),
        "length" => Some("MAX_TOKENS"),
        "content_filter" => Some("SAFETY"),
        _ => None,
    }
}

fn candidate_obj(parts: Vec<JsonValue>, reason: Option<&str>) -> JsonValue {
    let mut out = json_obj([(
        "content",
        JsonValue::Object(json_obj([
            ("role", JsonValue::from("model")),
            ("parts", JsonValue::Array(parts)),
        ])),
    )]);
    if let Some(r) = reason {
        out.set("finishReason", JsonValue::from(r));
    }
    out.set("index", JsonValue::from(0u64));
    JsonValue::Object(out)
}

fn function_call_part(
    id: Option<&str>,
    name: &str,
    arguments_json: Option<&JsonValue>,
    index: usize,
    signature: Option<&str>,
) -> Result<JsonValue, CodecError> {
    let args = match arguments_json {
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
    if !args.is_object() {
        return Err(CodecError::invalid_stream_shape(
            "Invalid Chat tool arguments",
        ));
    }
    let call_id = match id {
        Some(s) if !s.is_empty() => s.to_owned(),
        _ => format!("call_gemini_response_{index}"),
    };
    let mut part = json_obj([(
        "functionCall",
        JsonValue::Object(json_obj([
            ("id", JsonValue::from(call_id)),
            ("name", JsonValue::from(name)),
            ("args", args),
        ])),
    )]);
    if let Some(sig) = signature {
        part.set("thoughtSignature", JsonValue::from(sig));
    }
    Ok(JsonValue::Object(part))
}

/// Encodes a complete Chat Completions response as a Gemini `GenerateContentResponse`.
pub fn chat_to_gemini_response(
    model: &str,
    chat_response: &JsonDoc,
) -> Result<JsonDoc, CodecError> {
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
    let reason = gemini_finish_reason(choice.get("finish_reason")).ok_or_else(|| {
        CodecError::invalid_stream_shape("Chat completion did not finish successfully")
    })?;
    let message = choice
        .get("message")
        .and_then(JsonValue::as_object)
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat message"))?;

    let mut parts = Vec::new();
    let thought = message
        .get("reasoning_content")
        .filter(|v| !v.is_null())
        .or_else(|| message.get("reasoning"))
        .and_then(JsonValue::as_str);
    if let Some(t) = thought
        && !t.is_empty()
    {
        parts.push(JsonValue::Object(json_obj([
            ("text", JsonValue::from(t)),
            ("thought", JsonValue::Bool(true)),
        ])));
    }
    if let Some(raw_content) = message.get("content")
        && !raw_content.is_null()
    {
        let content = raw_content
            .as_str()
            .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat content"))?;
        if !content.is_empty() {
            parts.push(JsonValue::Object(json_obj([(
                "text",
                JsonValue::from(content),
            )])));
        }
    }
    if let Some(raw_calls) = message.get("tool_calls") {
        let arr = raw_calls
            .as_array()
            .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat tool calls"))?;
        for (i, raw) in arr.iter().enumerate() {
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
            let sig = normalized_extra_content_signature(call.get("extra_content"));
            parts.push(function_call_part(
                call.get("id").and_then(JsonValue::as_str),
                name,
                func.get("arguments"),
                i,
                sig.as_deref(),
            )?);
        }
    }
    if parts.is_empty() {
        parts.push(JsonValue::Object(json_obj([("text", JsonValue::from(""))])));
    }
    let mut out = json_obj([(
        "candidates",
        JsonValue::Array(vec![candidate_obj(parts, Some(reason))]),
    )]);
    if let Some(usage) = gemini_usage_metadata(body.get("usage")) {
        out.set("usageMetadata", JsonValue::Object(usage));
    }
    out.set("modelVersion", JsonValue::from(model));
    Ok(JsonDoc::from_value(JsonValue::Object(out)))
}

#[derive(Debug, Clone, Default)]
struct StreamTool {
    id: Option<String>,
    name: String,
    arguments: String,
    signature: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GeminiClientStreamState {
    pub model: String,
    pub limits: CodecLimits,
    finish_reason: Option<JsonValue>,
    usage: Option<JsonObject>,
    tools: BTreeMap<usize, StreamTool>,
    tools_emitted: bool,
    closed: bool,
    retained_bytes: usize,
}

impl GeminiClientStreamState {
    pub fn new(model: impl Into<String>, limits: CodecLimits) -> Self {
        Self {
            model: model.into(),
            limits,
            finish_reason: None,
            usage: None,
            tools: BTreeMap::new(),
            tools_emitted: false,
            closed: false,
            retained_bytes: 0,
        }
    }

    pub fn dispose_tools(&mut self) {
        self.tools.clear();
        self.retained_bytes = 0;
        self.closed = true;
    }

    fn charge_bytes(
        &mut self,
        call_id: &str,
        added: usize,
        call_args_len: usize,
    ) -> Result<(), CodecError> {
        if call_args_len > self.limits.max_tool_call_args_bytes {
            return Err(CodecError::ToolCallArgsBytesExceeded {
                call_id: call_id.to_owned(),
                actual: call_args_len,
                limit: self.limits.max_tool_call_args_bytes,
            });
        }
        self.retained_bytes = self.retained_bytes.saturating_add(added);
        if self.retained_bytes > self.limits.max_turn_bytes {
            return Err(CodecError::TurnBytesExceeded {
                actual: self.retained_bytes,
                limit: self.limits.max_turn_bytes,
            });
        }
        Ok(())
    }
}

fn stream_chunk_doc(model: &str, parts: Vec<JsonValue>) -> JsonDoc {
    JsonDoc::from_value(JsonValue::Object(json_obj([
        (
            "candidates",
            JsonValue::Array(vec![candidate_obj(parts, None)]),
        ),
        ("modelVersion", JsonValue::from(model)),
    ])))
}

/// Consumes one parsed Chat Completions SSE chunk into zero or more Gemini stream chunks.
pub fn consume_gemini_chat_chunk(
    state: &mut GeminiClientStreamState,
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
        state.usage = gemini_usage_metadata(Some(u));
    }
    let choices = body
        .get("choices")
        .and_then(JsonValue::as_array)
        .filter(|c| c.len() <= 1)
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat chunk choices"))?;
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
    let thought = delta
        .get("reasoning_content")
        .filter(|v| !v.is_null())
        .or_else(|| delta.get("reasoning"));
    if let Some(raw_thought) = thought
        && !raw_thought.is_null()
    {
        let value = raw_thought
            .as_str()
            .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat reasoning"))?;
        if !value.is_empty() {
            records.push(stream_chunk_doc(
                &state.model,
                vec![JsonValue::Object(json_obj([
                    ("text", JsonValue::from(value)),
                    ("thought", JsonValue::Bool(true)),
                ]))],
            ));
        }
    }
    if let Some(raw_content) = delta.get("content")
        && !raw_content.is_null()
    {
        let value = raw_content
            .as_str()
            .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat content"))?;
        if !value.is_empty() {
            records.push(stream_chunk_doc(
                &state.model,
                vec![JsonValue::Object(json_obj([(
                    "text",
                    JsonValue::from(value),
                )]))],
            ));
        }
    }
    if let Some(raw_calls) = delta.get("tool_calls") {
        if state.tools_emitted || state.closed {
            return Err(CodecError::invalid_stream_shape("Invalid Chat tool delta"));
        }
        let arr = raw_calls
            .as_array()
            .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat tool delta"))?;
        for raw in arr {
            let call = raw
                .as_object()
                .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool delta"))?;
            let index = obj_u64(call, "index")
                .and_then(|v| usize::try_from(v).ok())
                .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool index"))?;
            if !state.tools.contains_key(&index) && state.tools.len() >= MAX_GEMINI_TOOL_CALLS {
                return Err(CodecError::invalid_stream_shape("Too many tool calls"));
            }
            let call_id_label = index.to_string();
            let mut delta_bytes: usize = 0;
            let current = state.tools.entry(index).or_default();
            if let Some(raw_id) = call.get("id") {
                let id = raw_id
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| CodecError::invalid_stream_shape("Invalid tool id"))?;
                if current.id.as_deref().is_some_and(|prev| prev != id) {
                    return Err(CodecError::invalid_stream_shape("Conflicting tool id"));
                }
                if current.id.is_none() {
                    delta_bytes = delta_bytes.saturating_add(id.len());
                    current.id = Some(id.to_owned());
                }
            }
            if let Some(sig) = normalized_extra_content_signature(call.get("extra_content"))
                && current.signature.as_deref() != Some(sig.as_str())
            {
                let prev_len = current.signature.as_ref().map_or(0, String::len);
                delta_bytes = delta_bytes.saturating_add(sig.len().saturating_sub(prev_len));
                current.signature = Some(sig);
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
                    delta_bytes = delta_bytes.saturating_add(name.len());
                }
                if let Some(raw_args) = func.get("arguments") {
                    let args = raw_args.as_str().ok_or_else(|| {
                        CodecError::invalid_stream_shape("Invalid tool arguments")
                    })?;
                    current.arguments.push_str(args);
                    delta_bytes = delta_bytes.saturating_add(args.len());
                }
            }
            let args_len = current.arguments.len();
            state.charge_bytes(&call_id_label, delta_bytes, args_len)?;
        }
    }
    if let Some(fr) = choice.get("finish_reason")
        && !fr.is_null()
    {
        state.finish_reason = Some(fr.clone());
        if !state.tools.is_empty() {
            let mut parts = Vec::with_capacity(state.tools.len());
            for (&index, tool) in &state.tools {
                if tool.name.trim().is_empty() {
                    return Err(CodecError::invalid_stream_shape("Invalid tool name"));
                }
                parts.push(function_call_part(
                    tool.id.as_deref(),
                    &tool.name,
                    Some(&JsonValue::from(tool.arguments.as_str())),
                    index,
                    tool.signature.as_deref(),
                )?);
            }
            records.push(stream_chunk_doc(&state.model, parts));
            state.tools_emitted = true;
            state.dispose_tools();
        }
    }

    Ok(records)
}

/// Emits the closing Gemini chunk with `finishReason` and `usageMetadata` after settlement.
pub fn gemini_stream_terminal(state: &GeminiClientStreamState) -> Option<JsonDoc> {
    let reason = gemini_finish_reason(state.finish_reason.as_ref())?;
    if !state.tools.is_empty() && !state.tools_emitted {
        return None;
    }
    let mut out = json_obj([(
        "candidates",
        JsonValue::Array(vec![candidate_obj(
            vec![JsonValue::Object(json_obj([("text", JsonValue::from(""))]))],
            Some(reason),
        )]),
    )]);
    if let Some(usage) = &state.usage {
        out.set("usageMetadata", JsonValue::Object(usage.clone()));
    }
    out.set("modelVersion", JsonValue::from(state.model.as_str()));
    Some(JsonDoc::from_value(JsonValue::Object(out)))
}
