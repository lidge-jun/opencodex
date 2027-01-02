use std::collections::BTreeMap;

use crate::codecs::common::{CodecError, CodecLimits, json_obj, obj_u64};
use crate::codecs::gemini_client::MAX_GEMINI_TOOL_CALLS;
use crate::codecs::interactions::response::{
    InteractionAnswer, InteractionCall, InteractionMeta, call_signature, interaction_status,
    interaction_usage, parse_call_arguments,
};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, PartialEq)]
pub struct InteractionsSseEvent {
    pub event: String,
    pub data: JsonObject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpenStep {
    Thought,
    ModelOutput,
}

#[derive(Debug, Clone, Default)]
struct StreamTool {
    id: Option<String>,
    name: String,
    arguments: String,
    signature: Option<String>,
}

#[derive(Debug, Clone)]
pub struct InteractionsStreamState {
    pub meta: InteractionMeta,
    pub limits: CodecLimits,
    created: bool,
    index: i64,
    open: Option<OpenStep>,
    retain_answer: bool,
    retained_reasoning: String,
    retained_content: String,
    retained_calls: Vec<InteractionCall>,
    finish_reason: Option<JsonValue>,
    usage: Option<JsonObject>,
    tools: BTreeMap<usize, StreamTool>,
    tools_emitted: bool,
    retained_bytes: usize,
    tool_retained_bytes: usize,
}

impl InteractionsStreamState {
    pub fn new(meta: InteractionMeta, limits: CodecLimits, retain_answer: bool) -> Self {
        Self {
            meta,
            limits,
            created: false,
            index: -1,
            open: None,
            retain_answer,
            retained_reasoning: String::new(),
            retained_content: String::new(),
            retained_calls: Vec::new(),
            finish_reason: None,
            usage: None,
            tools: BTreeMap::new(),
            tools_emitted: false,
            retained_bytes: 0,
            tool_retained_bytes: 0,
        }
    }

    fn charge_retained(&mut self, added: usize, is_tool: bool) -> Result<(), CodecError> {
        let next = self.retained_bytes.saturating_add(added);
        if next > self.limits.max_turn_bytes {
            return Err(CodecError::TurnBytesExceeded {
                actual: next,
                limit: self.limits.max_turn_bytes,
            });
        }
        self.retained_bytes = next;
        if is_tool {
            self.tool_retained_bytes = self.tool_retained_bytes.saturating_add(added);
        }
        Ok(())
    }

    fn release_tool_retained(&mut self) {
        self.retained_bytes = self.retained_bytes.saturating_sub(self.tool_retained_bytes);
        self.tool_retained_bytes = 0;
    }

    fn make_sse(event: &str, mut data: JsonObject) -> InteractionsSseEvent {
        data.set("event_type", JsonValue::from(event));
        InteractionsSseEvent {
            event: event.to_owned(),
            data,
        }
    }

    fn ensure_created(&mut self, events: &mut Vec<InteractionsSseEvent>) {
        if self.created {
            return;
        }
        self.created = true;
        events.push(Self::make_sse(
            "interaction.created",
            json_obj([(
                "interaction",
                JsonValue::Object(json_obj([
                    ("id", JsonValue::from(self.meta.id.as_str())),
                    ("object", JsonValue::from("interaction")),
                    ("status", JsonValue::from("in_progress")),
                    ("model", JsonValue::from(self.meta.model.as_str())),
                    ("created", JsonValue::from(self.meta.created.as_str())),
                    ("updated", JsonValue::from(self.meta.created.as_str())),
                ])),
            )]),
        ));
    }

    fn close_step(&mut self, events: &mut Vec<InteractionsSseEvent>) {
        if self.open.take().is_some() {
            events.push(Self::make_sse(
                "step.stop",
                json_obj([("index", JsonValue::from(self.index))]),
            ));
        }
    }

    fn open_step(&mut self, step: OpenStep, events: &mut Vec<InteractionsSseEvent>) {
        if self.open == Some(step) {
            return;
        }
        self.close_step(events);
        self.index += 1;
        self.open = Some(step);
        let step_type = match step {
            OpenStep::Thought => "thought",
            OpenStep::ModelOutput => "model_output",
        };
        events.push(Self::make_sse(
            "step.start",
            json_obj([
                ("index", JsonValue::from(self.index)),
                (
                    "step",
                    JsonValue::Object(json_obj([("type", JsonValue::from(step_type))])),
                ),
            ]),
        ));
    }
}

/// Consumes one parsed Chat Completions SSE chunk into Interactions SSE events.
pub fn consume_interactions_chat_chunk(
    state: &mut InteractionsStreamState,
    chunk: &JsonDoc,
) -> Result<Vec<InteractionsSseEvent>, CodecError> {
    let body = chunk
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat chunk"))?;
    if body.get("error").is_some() {
        return Err(CodecError::invalid_stream_shape("Chat stream error"));
    }
    let mut events = Vec::new();
    state.ensure_created(&mut events);
    if let Some(u) = body.get("usage")
        && !u.is_null()
    {
        state.usage = interaction_usage(Some(u));
    }
    let choices = body
        .get("choices")
        .and_then(JsonValue::as_array)
        .filter(|c| c.len() <= 1)
        .ok_or_else(|| CodecError::invalid_stream_shape("Invalid Chat chunk choices"))?;
    if choices.is_empty() {
        return Ok(events);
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
            state.open_step(OpenStep::Thought, &mut events);
            if state.retain_answer {
                state.charge_retained(value.len(), false)?;
                state.retained_reasoning.push_str(value);
            }
            events.push(InteractionsStreamState::make_sse(
                "step.delta",
                json_obj([
                    ("index", JsonValue::from(state.index)),
                    (
                        "delta",
                        JsonValue::Object(json_obj([
                            ("type", JsonValue::from("thought_summary")),
                            (
                                "content",
                                JsonValue::Object(json_obj([
                                    ("type", JsonValue::from("text")),
                                    ("text", JsonValue::from(value)),
                                ])),
                            ),
                        ])),
                    ),
                ]),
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
            state.open_step(OpenStep::ModelOutput, &mut events);
            if state.retain_answer {
                state.charge_retained(value.len(), false)?;
                state.retained_content.push_str(value);
            }
            events.push(InteractionsStreamState::make_sse(
                "step.delta",
                json_obj([
                    ("index", JsonValue::from(state.index)),
                    (
                        "delta",
                        JsonValue::Object(json_obj([
                            ("type", JsonValue::from("text")),
                            ("text", JsonValue::from(value)),
                        ])),
                    ),
                ]),
            ));
        }
    }

    if let Some(raw_calls) = delta.get("tool_calls") {
        if state.tools_emitted {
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
            let mut added_bytes: usize = 0;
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
                    added_bytes = added_bytes.saturating_add(id.len());
                    current.id = Some(id.to_owned());
                }
            }
            if let Some(sig) = call_signature(call)
                && current.signature.as_deref() != Some(sig.as_str())
            {
                let prev_len = current.signature.as_ref().map_or(0, String::len);
                added_bytes = added_bytes.saturating_add(sig.len().saturating_sub(prev_len));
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
                    added_bytes = added_bytes.saturating_add(name.len());
                }
                if let Some(raw_args) = func.get("arguments") {
                    let args = raw_args.as_str().ok_or_else(|| {
                        CodecError::invalid_stream_shape("Invalid tool arguments")
                    })?;
                    current.arguments.push_str(args);
                    added_bytes = added_bytes.saturating_add(args.len());
                    if current.arguments.len() > state.limits.max_tool_call_args_bytes {
                        return Err(CodecError::ToolCallArgsBytesExceeded {
                            call_id: index.to_string(),
                            actual: current.arguments.len(),
                            limit: state.limits.max_tool_call_args_bytes,
                        });
                    }
                }
            }
            state.charge_retained(added_bytes, true)?;
        }
    }

    if let Some(fr) = choice.get("finish_reason")
        && !fr.is_null()
    {
        state.finish_reason = Some(fr.clone());
        if !state.tools.is_empty() {
            let mut validated = Vec::with_capacity(state.tools.len());
            for (&index, tool) in &state.tools {
                let args = parse_call_arguments(Some(&JsonValue::from(tool.arguments.as_str())))?;
                let id = tool
                    .id
                    .clone()
                    .unwrap_or_else(|| format!("call_interaction_{index}"));
                if tool.name.trim().is_empty() {
                    return Err(CodecError::invalid_stream_shape("Invalid tool name"));
                }
                validated.push((id, tool.name.clone(), args, tool.signature.clone()));
            }
            state.close_step(&mut events);
            for (id, name, args, signature) in validated {
                if let Some(sig) = &signature {
                    state.index += 1;
                    events.push(InteractionsStreamState::make_sse(
                        "step.start",
                        json_obj([
                            ("index", JsonValue::from(state.index)),
                            (
                                "step",
                                JsonValue::Object(json_obj([("type", JsonValue::from("thought"))])),
                            ),
                        ]),
                    ));
                    events.push(InteractionsStreamState::make_sse(
                        "step.delta",
                        json_obj([
                            ("index", JsonValue::from(state.index)),
                            (
                                "delta",
                                JsonValue::Object(json_obj([
                                    ("type", JsonValue::from("thought_signature")),
                                    ("signature", JsonValue::from(sig.as_str())),
                                ])),
                            ),
                        ]),
                    ));
                    events.push(InteractionsStreamState::make_sse(
                        "step.stop",
                        json_obj([("index", JsonValue::from(state.index))]),
                    ));
                }
                state.index += 1;
                events.push(InteractionsStreamState::make_sse(
                    "step.start",
                    json_obj([
                        ("index", JsonValue::from(state.index)),
                        (
                            "step",
                            JsonValue::Object(json_obj([
                                ("type", JsonValue::from("function_call")),
                                ("id", JsonValue::from(id.as_str())),
                                ("name", JsonValue::from(name.as_str())),
                                ("arguments", JsonValue::Object(JsonObject::new())),
                            ])),
                        ),
                    ]),
                ));
                let wire_args = JsonValue::Object(args.clone()).to_json_string();
                events.push(InteractionsStreamState::make_sse(
                    "step.delta",
                    json_obj([
                        ("index", JsonValue::from(state.index)),
                        (
                            "delta",
                            JsonValue::Object(json_obj([
                                ("type", JsonValue::from("arguments_delta")),
                                ("arguments", JsonValue::from(wire_args)),
                            ])),
                        ),
                    ]),
                ));
                events.push(InteractionsStreamState::make_sse(
                    "step.stop",
                    json_obj([("index", JsonValue::from(state.index))]),
                ));
                if state.retain_answer {
                    state.retained_calls.push(InteractionCall {
                        id,
                        name,
                        arguments: args,
                        signature,
                    });
                }
            }
            state.tools.clear();
            state.release_tool_retained();
            state.tools_emitted = true;
        }
    }

    Ok(events)
}

pub fn interactions_stream_answer(state: &InteractionsStreamState) -> Option<InteractionAnswer> {
    let status = interaction_status(state.finish_reason.as_ref())?;
    if !state.tools.is_empty() && !state.tools_emitted {
        return None;
    }
    Some(InteractionAnswer {
        reasoning: state.retained_reasoning.clone(),
        content: state.retained_content.clone(),
        calls: state.retained_calls.clone(),
        status: status.to_owned(),
        usage: state.usage.clone(),
    })
}

pub fn interactions_stream_terminal(
    state: &mut InteractionsStreamState,
    status: &str,
    usage: Option<&JsonObject>,
    updated: Option<&str>,
) -> Vec<InteractionsSseEvent> {
    let mut events = Vec::new();
    state.ensure_created(&mut events);
    state.close_step(&mut events);
    let mut interaction = json_obj([
        ("id", JsonValue::from(state.meta.id.as_str())),
        ("object", JsonValue::from("interaction")),
        ("status", JsonValue::from(status)),
        ("model", JsonValue::from(state.meta.model.as_str())),
        ("created", JsonValue::from(state.meta.created.as_str())),
        (
            "updated",
            JsonValue::from(updated.unwrap_or(&state.meta.created)),
        ),
    ]);
    if let Some(u) = usage {
        interaction.set("usage", JsonValue::Object(u.clone()));
    }
    events.push(InteractionsStreamState::make_sse(
        "interaction.completed",
        json_obj([("interaction", JsonValue::Object(interaction))]),
    ));
    events
}

fn interactions_error_code(status: u16) -> &'static str {
    match status {
        400 | 413 => "invalid_argument",
        401 => "unauthenticated",
        403 => "permission_denied",
        404 => "not_found",
        429 => "resource_exhausted",
        499 => "cancelled",
        501 => "unimplemented",
        503 => "unavailable",
        504 => "deadline_exceeded",
        _ => "internal",
    }
}

pub fn interactions_stream_failure(
    state: &mut InteractionsStreamState,
    status: u16,
    message: &str,
) -> Vec<InteractionsSseEvent> {
    let mut events = Vec::new();
    state.ensure_created(&mut events);
    events.push(InteractionsStreamState::make_sse(
        "error",
        json_obj([(
            "error",
            JsonValue::Object(json_obj([
                ("code", JsonValue::from(interactions_error_code(status))),
                ("message", JsonValue::from(message)),
            ])),
        )]),
    ));
    events
}

pub fn encode_interactions_sse_events(events: &[InteractionsSseEvent]) -> String {
    let mut out = String::new();
    for ev in events {
        out.push_str("event: ");
        out.push_str(&ev.event);
        out.push_str("\ndata: ");
        out.push_str(&JsonValue::Object(ev.data.clone()).to_json_string());
        out.push_str("\n\n");
    }
    out
}
