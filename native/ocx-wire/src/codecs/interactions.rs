mod input;
pub mod response;
pub mod stream;

use std::collections::BTreeSet;

use crate::codecs::chat::{ChatProjectionOptions, project_chat_to_responses};
use crate::codecs::common::{
    CodecError, IdGenerator, ProjectedResponses, check_turn_bytes, json_obj,
};
use crate::codecs::gemini_client::normalize_gemini_schema;
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

use input::{InputState, project_input_messages, system_instruction_text};
pub use response::{
    InteractionAnswer, InteractionCall, InteractionMeta, chat_completion_answer,
    interaction_assistant_message, interaction_resource, interaction_usage,
};
pub use stream::{
    InteractionsSseEvent, InteractionsStreamState, consume_interactions_chat_chunk,
    encode_interactions_sse_events, interactions_stream_answer, interactions_stream_failure,
    interactions_stream_terminal,
};

const INTERACTIONS_ERROR_CODE: &str = "invalid_interactions_request";
const UNSUPPORTED_FIELDS: &[&str] = &[
    "webhook_config",
    "environment",
    "agent_config",
    "safety_settings",
];

pub(crate) fn fail(message: &str) -> CodecError {
    CodecError::invalid_request_coded(INTERACTIONS_ERROR_CODE, message)
}

pub(crate) fn require_object<'a>(
    value: Option<&'a JsonValue>,
    label: &str,
) -> Result<&'a JsonObject, CodecError> {
    value
        .and_then(JsonValue::as_object)
        .ok_or_else(|| fail(&format!("Invalid {label}")))
}

pub(crate) fn require_array<'a>(
    value: Option<&'a JsonValue>,
    label: &str,
) -> Result<&'a [JsonValue], CodecError> {
    value
        .and_then(JsonValue::as_array)
        .ok_or_else(|| fail(&format!("Invalid {label}")))
}

pub(crate) fn require_text<'a>(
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

fn normalize_schema_interactions(value: &JsonValue) -> Result<JsonValue, CodecError> {
    normalize_gemini_schema(value, 0).map_err(|err| match err {
        CodecError::InvalidRequest { message, .. } => fail(&message),
        other => other,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct InteractionsRequestPlan {
    pub model: String,
    pub stream: bool,
    pub store: bool,
    pub previous_interaction_id: Option<String>,
    pub unmatched_result_ids: Vec<String>,
    pub system_messages: Vec<JsonValue>,
    pub input_messages: Vec<JsonValue>,
    pub input_steps: Vec<JsonValue>,
    pub chat: JsonObject,
}

impl InteractionsRequestPlan {
    pub fn into_chat_doc(&self, messages: Vec<JsonValue>) -> JsonDoc {
        let mut chat = self.chat.clone();
        chat.set("messages", JsonValue::Array(messages));
        JsonDoc::from_value(JsonValue::Object(chat))
    }
}

fn project_function_tools(value: &JsonValue) -> Result<Vec<JsonValue>, CodecError> {
    let mut out = Vec::new();
    for raw in require_array(Some(value), "tools")? {
        let tool = require_object(Some(raw), "tool")?;
        let kind = require_text(tool.get("type"), "tool type", false)?;
        if kind != "function" {
            return Err(fail(&format!("unsupported tool type: {kind}")));
        }
        let name = require_text(tool.get("name"), "function name", true)?;
        let desc = match tool.get("description") {
            None => None,
            Some(v) => Some(require_text(Some(v), "function description", false)?),
        };
        let default_schema = JsonValue::Object(json_obj([
            ("type", JsonValue::from("object")),
            ("properties", JsonValue::Object(JsonObject::new())),
        ]));
        let params = tool
            .get("parameters")
            .filter(|v| !v.is_null())
            .unwrap_or(&default_schema);
        require_object(Some(params), "function parameters")?;
        let mut fn_obj = json_obj([("name", JsonValue::from(name))]);
        if let Some(d) = desc {
            fn_obj.set("description", JsonValue::from(d));
        }
        fn_obj.set("parameters", normalize_schema_interactions(params)?);
        out.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("function")),
            ("function", JsonValue::Object(fn_obj)),
        ])));
    }
    Ok(out)
}

fn project_tool_choice(value: &JsonValue) -> Result<Option<JsonValue>, CodecError> {
    if let Some(s) = value.as_str() {
        return match s {
            "auto" | "validated" => Ok(None),
            "any" => Ok(Some(JsonValue::from("required"))),
            "none" => Ok(Some(JsonValue::from("none"))),
            _ => Err(fail("Unsupported tool_choice")),
        };
    }
    let outer = require_object(Some(value), "tool_choice")?;
    let allowed = require_object(outer.get("allowed_tools"), "tool_choice allowed_tools")?;
    let mode = match allowed.get("mode") {
        None => "auto",
        Some(v) => require_text(Some(v), "allowed_tools mode", false)?,
    };
    let mut entries = Vec::new();
    if let Some(raw_tools) = allowed.get("tools") {
        for raw_name in require_array(Some(raw_tools), "allowed_tools tools")? {
            let name = require_text(Some(raw_name), "allowed tool name", true)?;
            entries.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("function")),
                (
                    "function",
                    JsonValue::Object(json_obj([("name", JsonValue::from(name))])),
                ),
            ])));
        }
    }
    match mode {
        "none" => Ok(Some(JsonValue::from("none"))),
        "auto" | "validated" => {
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
        "any" => {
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
        _ => Err(fail("Unsupported tool_choice mode")),
    }
}

fn apply_generation_config<'a>(
    raw: Option<&'a JsonValue>,
    chat: &mut JsonObject,
) -> Result<Option<&'a JsonValue>, CodecError> {
    let Some(raw_cfg) = raw else {
        return Ok(None);
    };
    let config = require_object(Some(raw_cfg), "generation_config")?;
    for key in ["temperature", "top_p"] {
        if let Some(v) = config.get(key) {
            chat.set(key, JsonValue::Number(require_finite(Some(v), key)?));
        }
    }
    if let Some(seed) = config.get("seed") {
        let Some(n) = seed
            .as_f64()
            .filter(|n| n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        else {
            return Err(fail("Invalid seed"));
        };
        chat.set("seed", JsonValue::Number(n));
    }
    if let Some(stops) = config.get("stop_sequences") {
        let mut out = Vec::new();
        for stop in require_array(Some(stops), "stop_sequences")? {
            out.push(JsonValue::from(require_text(
                Some(stop),
                "stop sequence",
                false,
            )?));
        }
        chat.set("stop", JsonValue::Array(out));
    }
    if let Some(max) = config.get("max_output_tokens") {
        let Some(n) = max.as_f64().filter(|n| {
            n.is_finite() && n.fract() == 0.0 && *n >= 1.0 && *n <= 9_007_199_254_740_991.0
        }) else {
            return Err(fail("Invalid max_output_tokens"));
        };
        chat.set("max_tokens", JsonValue::Number(n));
    }
    if let Some(raw_level) = config.get("thinking_level") {
        let level = require_text(Some(raw_level), "thinking_level", false)?.to_lowercase();
        if !matches!(
            level.as_str(),
            "minimal" | "low" | "medium" | "high" | "xhigh"
        ) {
            return Err(fail("Invalid thinking_level"));
        }
        chat.set("reasoning_effort", JsonValue::from(level));
    }
    if let Some(raw_sum) = config.get("thinking_summaries") {
        let sum = require_text(Some(raw_sum), "thinking_summaries", false)?;
        if sum != "auto" && sum != "none" {
            return Err(fail("Invalid thinking_summaries"));
        }
        chat.set("include_reasoning", JsonValue::Bool(sum == "auto"));
    }
    Ok(config.get("tool_choice"))
}

fn project_response_format(value: &JsonValue) -> Result<Option<JsonValue>, CodecError> {
    let format_val = match value.as_array() {
        Some(arr) => {
            if arr.len() != 1 {
                return Err(fail("response_format must name one text format"));
            }
            &arr[0]
        }
        None => value,
    };
    let format = require_object(Some(format_val), "response_format")?;
    let kind = match format.get("type") {
        None => "text",
        Some(v) => require_text(Some(v), "response_format type", false)?,
    };
    if kind != "text" {
        return Err(fail(&format!("unsupported response_format type: {kind}")));
    }
    let mime = match format.get("mime_type") {
        None => None,
        Some(v) => Some(require_text(Some(v), "response_format mime_type", false)?),
    };
    if let Some(m) = mime
        && m != "application/json"
        && m != "text/plain"
    {
        return Err(fail("unsupported response_format mime_type"));
    }
    if mime == Some("text/plain") || (mime.is_none() && format.get("schema").is_none()) {
        return Ok(None);
    }
    let Some(raw_schema) = format.get("schema") else {
        return Ok(Some(JsonValue::Object(json_obj([(
            "type",
            JsonValue::from("json_object"),
        )]))));
    };
    require_object(Some(raw_schema), "response_format schema")?;
    Ok(Some(JsonValue::Object(json_obj([
        ("type", JsonValue::from("json_schema")),
        (
            "json_schema",
            JsonValue::Object(json_obj([
                ("name", JsonValue::from("response")),
                ("schema", normalize_schema_interactions(raw_schema)?),
            ])),
        ),
    ]))))
}

/// Projects a Gemini Interactions API create body onto a Chat Completions request plan.
pub fn interactions_to_chat(doc: &JsonDoc) -> Result<InteractionsRequestPlan, CodecError> {
    let body = require_object(Some(doc.root()), "request")?;
    let has_model = body.get("model").is_some();
    let has_agent = body.get("agent").is_some();
    if has_model == has_agent {
        return Err(fail("request requires exactly one of model or agent"));
    }
    if has_agent {
        return Err(fail(
            "agent interactions require a native Interactions upstream",
        ));
    }
    let raw_model = require_text(body.get("model"), "model", true)?.trim();
    let model = raw_model.strip_prefix("models/").unwrap_or(raw_model);
    if model.is_empty() {
        return Err(fail("Invalid model"));
    }
    let stream = match body.get("stream") {
        None => false,
        Some(JsonValue::Bool(b)) => *b,
        Some(_) => return Err(fail("stream must be a boolean")),
    };
    let store = match body.get("store") {
        None => true,
        Some(JsonValue::Bool(b)) => *b,
        Some(_) => return Err(fail("store must be a boolean")),
    };
    match body.get("background") {
        None | Some(JsonValue::Bool(false)) => {}
        Some(JsonValue::Bool(true)) => {
            return Err(fail("background interactions are not supported"));
        }
        Some(_) => return Err(fail("background must be a boolean")),
    }
    for &field_name in UNSUPPORTED_FIELDS {
        if body.get(field_name).is_some() {
            return Err(fail(&format!("{field_name} is not supported")));
        }
    }
    let previous_interaction_id = match body.get("previous_interaction_id") {
        None => None,
        Some(v) => Some(require_text(Some(v), "previous_interaction_id", true)?.to_owned()),
    };
    if let Some(raw_mods) = body.get("response_modalities") {
        for raw_mod in require_array(Some(raw_mods), "response_modalities")? {
            let m = require_text(Some(raw_mod), "response modality", false)?.to_lowercase();
            if m != "text" {
                return Err(fail("only text output is supported"));
            }
        }
    }
    let Some(raw_input) = body.get("input") else {
        return Err(fail("Invalid input"));
    };

    let mut state = InputState::default();
    if let Some(raw_sys) = body.get("system_instruction") {
        let instruction = system_instruction_text(raw_sys)?;
        if !instruction.is_empty() {
            state.system.push(JsonValue::Object(json_obj([
                ("role", JsonValue::from("system")),
                ("content", JsonValue::from(instruction)),
            ])));
        }
    }
    project_input_messages(raw_input, &mut state)?;

    let mut chat = json_obj([
        ("model", JsonValue::from(model)),
        ("stream", JsonValue::Bool(stream)),
    ]);
    if let Some(raw_tools) = body.get("tools") {
        let tools = project_function_tools(raw_tools)?;
        if !tools.is_empty() {
            chat.set("tools", JsonValue::Array(tools));
        }
    }
    let config_choice = apply_generation_config(body.get("generation_config"), &mut chat)?;
    let choice_source = body
        .get("tool_choice")
        .filter(|v| !v.is_null())
        .or_else(|| config_choice.filter(|v| !v.is_null()));
    if let Some(src) = choice_source
        && chat.get("tools").is_some()
        && let Some(choice) = project_tool_choice(src)?
    {
        chat.set("tool_choice", choice);
    }
    if let Some(raw_fmt) = body.get("response_format")
        && let Some(fmt) = project_response_format(raw_fmt)?
    {
        chat.set("response_format", fmt);
    }

    Ok(InteractionsRequestPlan {
        model: model.to_owned(),
        stream,
        store,
        previous_interaction_id,
        unmatched_result_ids: state.unmatched,
        system_messages: state.system,
        input_messages: state.messages,
        input_steps: state.steps,
        chat,
    })
}

/// Convenience projection from Gemini Interactions JSON straight to Responses IR JSON + `LossReport`.
pub fn interactions_to_responses(
    doc: &JsonDoc,
    history: &[JsonValue],
    ids: &mut dyn IdGenerator,
    opts: ChatProjectionOptions,
) -> Result<ProjectedResponses, CodecError> {
    check_turn_bytes(doc, opts.limits)?;
    let plan = interactions_to_chat(doc)?;
    let chained = if history.is_empty() {
        if !plan.unmatched_result_ids.is_empty() {
            return Err(fail("Unmatched function_result call_id"));
        }
        plan.input_messages.clone()
    } else {
        chain_interaction_input(history, &plan)
            .ok_or_else(|| fail("Unmatched function_result call_id"))?
    };
    let mut messages =
        Vec::with_capacity(plan.system_messages.len() + history.len() + chained.len());
    messages.extend(plan.system_messages.iter().cloned());
    messages.extend(history.iter().cloned());
    messages.extend(chained);
    let chat_doc = plan.into_chat_doc(messages);
    project_chat_to_responses(&chat_doc, ids, &opts)
}

fn message_tool_call_ids(message: Option<&JsonValue>) -> Vec<String> {
    let Some(obj) = message.and_then(JsonValue::as_object) else {
        return Vec::new();
    };
    if obj.get("role").and_then(JsonValue::as_str) != Some("assistant") {
        return Vec::new();
    }
    let Some(calls) = obj.get("tool_calls").and_then(JsonValue::as_array) else {
        return Vec::new();
    };
    calls
        .iter()
        .filter_map(|c| c.as_object()?.get("id")?.as_str().map(str::to_owned))
        .collect()
}

/// Call IDs of the history's last assistant turn that no later tool message answered.
pub fn pending_interaction_call_ids(history: &[JsonValue]) -> BTreeSet<String> {
    let Some(last) = history
        .iter()
        .rposition(|m| m.as_object().and_then(|o| o.get("role")?.as_str()) == Some("assistant"))
    else {
        return BTreeSet::new();
    };
    let mut pending: BTreeSet<String> = message_tool_call_ids(history.get(last))
        .into_iter()
        .collect();
    for msg in &history[last + 1..] {
        if let Some(obj) = msg.as_object()
            && obj.get("role").and_then(JsonValue::as_str) == Some("tool")
            && let Some(id) = obj.get("tool_call_id").and_then(JsonValue::as_str)
        {
            pending.remove(id);
        }
    }
    pending
}

/// Continues a stored interaction history with chained input messages.
pub fn chain_interaction_input(
    history: &[JsonValue],
    plan: &InteractionsRequestPlan,
) -> Option<Vec<JsonValue>> {
    let pending = pending_interaction_call_ids(history);
    let mut slice: &[JsonValue] = &plan.input_messages;
    if let Some(first) = slice.first() {
        let resent = message_tool_call_ids(Some(first));
        let has_content = first
            .as_object()
            .and_then(|o| o.get("content"))
            .is_some_and(|c| !c.is_null() && c.as_str() != Some(""));
        if !resent.is_empty() && !has_content && resent.iter().all(|id| pending.contains(id)) {
            slice = &slice[1..];
        }
    }
    if plan.unmatched_result_ids.is_empty() {
        return Some(slice.to_vec());
    }
    let mut leading = BTreeSet::new();
    for msg in slice {
        let Some(obj) = msg.as_object() else {
            break;
        };
        if obj.get("role").and_then(JsonValue::as_str) != Some("tool") {
            break;
        }
        if let Some(id) = obj.get("tool_call_id").and_then(JsonValue::as_str) {
            leading.insert(id);
        }
    }
    let all_valid = plan
        .unmatched_result_ids
        .iter()
        .all(|id| pending.contains(id) && leading.contains(id.as_str()));
    all_valid.then(|| slice.to_vec())
}
