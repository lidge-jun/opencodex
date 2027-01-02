mod decode;
mod encode;
mod fold;
pub mod stream;

use crate::codecs::common::{
    CodecError, CodecLimits, IdGenerator, ProjectedResponses, build_loss_report,
    check_tool_args_bytes, check_turn_bytes, effort_for_thinking_budget, json_obj, obj_arr,
    obj_bool, obj_f64, obj_map, obj_non_empty_str, obj_str, obj_u64, scan_messages_features,
};
use crate::ir::{UpstreamWire, Wire};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub use decode::{
    anthropic_usage_json, decode_messages_json, decode_messages_sse, usage_from_anthropic,
};
pub use encode::{MessagesEncodeOptions, encode_messages_request};
pub use fold::{MessagesFoldedOutcome, anthropic_error_type, fold_messages_json};
pub use stream::{MessagesStreamEncodeOptions, encode_messages_sse};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MessagesProjectionOptions {
    pub limits: CodecLimits,
}

pub fn project_messages_to_responses(
    doc: &JsonDoc,
    ids: &mut dyn IdGenerator,
    opts: &MessagesProjectionOptions,
) -> Result<ProjectedResponses, CodecError> {
    check_turn_bytes(doc, opts.limits)?;
    let root = doc
        .root()
        .as_object()
        .ok_or_else(|| CodecError::invalid_request("request body must be a JSON object"))?;
    let model = obj_non_empty_str(root, "model")
        .ok_or_else(|| CodecError::invalid_request("model is required"))?;
    let messages = obj_arr(root, "messages")
        .filter(|m| !m.is_empty())
        .ok_or_else(|| CodecError::invalid_request("messages must be a non-empty array"))?;

    let mut input: Vec<JsonValue> = Vec::new();
    for raw_msg in messages {
        let msg = raw_msg
            .as_object()
            .ok_or_else(|| CodecError::invalid_request("each message must be an object"))?;
        match obj_str(msg, "role") {
            Some("user") => project_user_message(msg.get("content"), &mut input)?,
            Some("assistant") => {
                project_assistant_message(msg.get("content"), ids, opts.limits, &mut input)?;
            }
            Some("system") => {
                let text = system_content_to_text(msg.get("content"));
                if !text.is_empty() {
                    input.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("message")),
                        ("role", JsonValue::from("developer")),
                        (
                            "content",
                            JsonValue::Array(vec![JsonValue::Object(json_obj([
                                ("type", JsonValue::from("input_text")),
                                ("text", JsonValue::from(text)),
                            ]))]),
                        ),
                    ])));
                }
            }
            _ => {
                return Err(CodecError::invalid_request(
                    "unsupported message role: unsupported",
                ));
            }
        }
    }

    let mut body = json_obj([
        ("model", JsonValue::from(model)),
        ("input", JsonValue::Array(input)),
        ("store", JsonValue::Bool(false)),
        (
            "stream",
            JsonValue::Bool(obj_bool(root, "stream").unwrap_or(false)),
        ),
    ]);

    if let Some(instructions) = project_system(root.get("system")) {
        body.set("instructions", JsonValue::from(instructions));
    }

    let tools = project_tools(obj_arr(root, "tools"));
    if !tools.is_empty() {
        body.set("tools", JsonValue::Array(tools));
    }
    apply_messages_settings(root, &mut body)?;

    let projected_doc = JsonDoc::from_value(JsonValue::Object(body));
    check_turn_bytes(&projected_doc, opts.limits)?;
    let features = scan_messages_features(root);
    let loss = build_loss_report(
        Wire::Messages,
        UpstreamWire::Responses,
        &features,
        Vec::new(),
    );

    Ok(ProjectedResponses {
        doc: projected_doc,
        loss,
    })
}

fn project_system(val: Option<&JsonValue>) -> Option<String> {
    let text = system_content_to_text(val);
    if text.is_empty() { None } else { Some(text) }
}

fn system_content_to_text(val: Option<&JsonValue>) -> String {
    let Some(val) = val else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        return s.to_owned();
    }
    let Some(arr) = val.as_array() else {
        return String::new();
    };
    let mut parts = Vec::new();
    for raw in arr {
        if let Some(b) = raw.as_object()
            && obj_str(b, "type") == Some("text")
            && let Some(t) = obj_str(b, "text")
        {
            parts.push(t);
        }
    }
    parts.join("\n\n")
}

fn image_block_to_input_image(block: &JsonObject) -> Result<Option<JsonValue>, CodecError> {
    let Some(source) = obj_map(block, "source") else {
        return Ok(None);
    };
    match obj_str(source, "type") {
        Some("file") => Err(CodecError::invalid_request(
            "File-backed images require native Anthropic passthrough; use base64 or URL images on translated routes.",
        )),
        Some("base64") => {
            let Some(data) = obj_str(source, "data") else {
                return Ok(None);
            };
            let media = obj_non_empty_str(source, "media_type").unwrap_or("image/png");
            Ok(Some(JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_image")),
                (
                    "image_url",
                    JsonValue::from(format!("data:{media};base64,{data}")),
                ),
            ]))))
        }
        Some("url") => Ok(obj_str(source, "url").map(|u| {
            JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_image")),
                ("image_url", JsonValue::from(u)),
            ]))
        })),
        _ => Ok(None),
    }
}

fn document_block_to_input_part(block: &JsonObject) -> JsonValue {
    let title = obj_non_empty_str(block, "title");
    if let Some(source) = obj_map(block, "source")
        && obj_str(source, "type") == Some("base64")
        && let Some(data) = obj_non_empty_str(source, "data")
    {
        let media = obj_non_empty_str(source, "media_type").unwrap_or("application/octet-stream");
        let mut obj = json_obj([
            ("type", JsonValue::from("input_file")),
            (
                "file_data",
                JsonValue::from(format!("data:{media};base64,{data}")),
            ),
        ]);
        if let Some(t) = title {
            obj.set("filename", JsonValue::from(t));
        }
        return JsonValue::Object(obj);
    }
    let marker = match title {
        Some(t) => format!("[document: {t}]"),
        None => "[document]".to_owned(),
    };
    JsonValue::Object(json_obj([
        ("type", JsonValue::from("input_text")),
        ("text", JsonValue::from(marker)),
    ]))
}

fn project_user_message(
    val: Option<&JsonValue>,
    input: &mut Vec<JsonValue>,
) -> Result<(), CodecError> {
    let Some(val) = val else {
        return Ok(());
    };
    if let Some(s) = val.as_str() {
        if !s.is_empty() {
            input.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("message")),
                ("role", JsonValue::from("user")),
                (
                    "content",
                    JsonValue::Array(vec![JsonValue::Object(json_obj([
                        ("type", JsonValue::from("input_text")),
                        ("text", JsonValue::from(s)),
                    ]))]),
                ),
            ])));
        }
        return Ok(());
    }
    let Some(blocks) = val.as_array() else {
        return Ok(());
    };
    let mut pending: Vec<JsonValue> = Vec::new();
    let flush_user = |input: &mut Vec<JsonValue>, pending: &mut Vec<JsonValue>| {
        if pending.is_empty() {
            return;
        }
        input.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("message")),
            ("role", JsonValue::from("user")),
            ("content", JsonValue::Array(std::mem::take(pending))),
        ])));
    };

    for raw in blocks {
        let Some(b) = raw.as_object() else {
            continue;
        };
        match obj_str(b, "type") {
            Some("text") => {
                if let Some(t) = obj_str(b, "text") {
                    pending.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("input_text")),
                        ("text", JsonValue::from(t)),
                    ])));
                }
            }
            Some("image") => {
                if let Some(img) = image_block_to_input_image(b)? {
                    pending.push(img);
                }
            }
            Some("document") => pending.push(document_block_to_input_part(b)),
            Some("tool_result") => {
                flush_user(input, &mut pending);
                let call_id = obj_non_empty_str(b, "tool_use_id").ok_or_else(|| {
                    CodecError::invalid_request("tool_result requires tool_use_id")
                })?;
                let output = project_tool_result_output(b)?;
                input.push(JsonValue::Object(json_obj([
                    ("type", JsonValue::from("function_call_output")),
                    ("call_id", JsonValue::from(call_id)),
                    ("output", output),
                ])));
            }
            _ => {}
        }
    }
    flush_user(input, &mut pending);
    Ok(())
}

fn project_tool_result_output(block: &JsonObject) -> Result<JsonValue, CodecError> {
    let is_error = obj_bool(block, "is_error") == Some(true);
    match block.get("content") {
        Some(JsonValue::String(s)) => {
            let text = s.as_str().unwrap_or("");
            Ok(JsonValue::from(if is_error {
                format!("[tool error] {text}")
            } else {
                text.to_owned()
            }))
        }
        Some(JsonValue::Array(items)) => {
            let mut out: Vec<JsonValue> = Vec::new();
            for raw in items {
                let Some(item) = raw.as_object() else {
                    continue;
                };
                match obj_str(item, "type") {
                    Some("text") => {
                        if let Some(t) = obj_str(item, "text") {
                            out.push(JsonValue::Object(json_obj([
                                ("type", JsonValue::from("input_text")),
                                ("text", JsonValue::from(t)),
                            ])));
                        }
                    }
                    Some("tool_reference") => {
                        if let Some(name) = obj_non_empty_str(item, "tool_name") {
                            let needs_nl =
                                out.last()
                                    .and_then(JsonValue::as_object)
                                    .is_some_and(|prev| {
                                        obj_str(prev, "type") == Some("input_text")
                                            && obj_str(prev, "text")
                                                .is_some_and(|t| !t.ends_with('\n'))
                                    });
                            let lead = if needs_nl { "\n" } else { "" };
                            out.push(JsonValue::Object(json_obj([
                                ("type", JsonValue::from("input_text")),
                                (
                                    "text",
                                    JsonValue::from(format!("{lead}Tool loaded: {name}\n")),
                                ),
                            ])));
                        }
                    }
                    Some("image") => {
                        if let Some(img) = image_block_to_input_image(item)? {
                            out.push(img);
                        }
                    }
                    Some("document") => {
                        let marker = match obj_non_empty_str(item, "title") {
                            Some(t) => format!("[document: {t}]"),
                            None => "[document]".to_owned(),
                        };
                        out.push(JsonValue::Object(json_obj([
                            ("type", JsonValue::from("input_text")),
                            ("text", JsonValue::from(marker)),
                        ])));
                    }
                    _ => {}
                }
            }
            if is_error {
                out.insert(
                    0,
                    JsonValue::Object(json_obj([
                        ("type", JsonValue::from("input_text")),
                        ("text", JsonValue::from("[tool error]")),
                    ])),
                );
            }
            if out.is_empty() {
                Ok(JsonValue::from(if is_error { "[tool error]" } else { "" }))
            } else {
                Ok(JsonValue::Array(out))
            }
        }
        _ => Ok(JsonValue::from(if is_error { "[tool error]" } else { "" })),
    }
}

fn project_assistant_message(
    val: Option<&JsonValue>,
    ids: &mut dyn IdGenerator,
    limits: CodecLimits,
    input: &mut Vec<JsonValue>,
) -> Result<(), CodecError> {
    let Some(val) = val else {
        return Ok(());
    };
    if let Some(s) = val.as_str() {
        if !s.is_empty() {
            input.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("message")),
                ("role", JsonValue::from("assistant")),
                (
                    "content",
                    JsonValue::Array(vec![JsonValue::Object(json_obj([
                        ("type", JsonValue::from("output_text")),
                        ("text", JsonValue::from(s)),
                    ]))]),
                ),
            ])));
        }
        return Ok(());
    }
    let Some(blocks) = val.as_array() else {
        return Ok(());
    };

    let mut pending_text: Vec<JsonValue> = Vec::new();
    let flush_text = |input: &mut Vec<JsonValue>, pending: &mut Vec<JsonValue>| {
        if pending.is_empty() {
            return;
        }
        input.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("message")),
            ("role", JsonValue::from("assistant")),
            ("content", JsonValue::Array(std::mem::take(pending))),
        ])));
    };

    for raw in blocks {
        let Some(b) = raw.as_object() else {
            continue;
        };
        match obj_str(b, "type") {
            Some("text") => {
                if let Some(t) = obj_str(b, "text") {
                    pending_text.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("output_text")),
                        ("text", JsonValue::from(t)),
                    ])));
                }
            }
            Some("tool_use") => {
                flush_text(input, &mut pending_text);
                let id = obj_non_empty_str(b, "id")
                    .ok_or_else(|| CodecError::invalid_request("tool_use requires id and name"))?;
                let name = obj_non_empty_str(b, "name")
                    .ok_or_else(|| CodecError::invalid_request("tool_use requires id and name"))?;
                let args = b
                    .get("input")
                    .map(JsonValue::to_json_string)
                    .unwrap_or_else(|| "{}".to_owned());
                check_tool_args_bytes(id, args.len(), limits)?;
                input.push(JsonValue::Object(json_obj([
                    ("type", JsonValue::from("function_call")),
                    ("call_id", JsonValue::from(id)),
                    ("name", JsonValue::from(name)),
                    ("arguments", JsonValue::from(args)),
                ])));
            }
            Some("thinking") => {
                flush_text(input, &mut pending_text);
                let thinking = obj_str(b, "thinking").unwrap_or("");
                let signature = obj_non_empty_str(b, "signature");
                if thinking.is_empty() && signature.is_none() {
                    continue;
                }
                let summary = if thinking.is_empty() {
                    Vec::new()
                } else {
                    vec![JsonValue::Object(json_obj([
                        ("type", JsonValue::from("summary_text")),
                        ("text", JsonValue::from(thinking)),
                    ]))]
                };
                let mut item = json_obj([
                    ("type", JsonValue::from("reasoning")),
                    ("id", JsonValue::from(ids.next_id("rs_"))),
                    ("summary", JsonValue::Array(summary)),
                ]);
                if let Some(sig) = signature {
                    item.set("encrypted_content", JsonValue::from(sig));
                }
                input.push(JsonValue::Object(item));
            }
            Some("redacted_thinking") => {
                flush_text(input, &mut pending_text);
                if let Some(data) = obj_non_empty_str(b, "data") {
                    input.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("reasoning")),
                        ("id", JsonValue::from(ids.next_id("rs_"))),
                        ("summary", JsonValue::Array(Vec::new())),
                        ("encrypted_content", JsonValue::from(data)),
                    ])));
                }
            }
            _ => {}
        }
    }
    flush_text(input, &mut pending_text);
    Ok(())
}

fn project_tools(raw_tools: Option<&[JsonValue]>) -> Vec<JsonValue> {
    let Some(raw_tools) = raw_tools else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw in raw_tools {
        let Some(t) = raw.as_object() else {
            continue;
        };
        if obj_str(t, "type").unwrap_or("").starts_with("web_search") {
            out.push(JsonValue::Object(json_obj([(
                "type",
                JsonValue::from("web_search"),
            )])));
            continue;
        }
        if let Some(name) = obj_non_empty_str(t, "name")
            && let Some(schema) = obj_map(t, "input_schema")
        {
            let mut tool = json_obj([
                ("type", JsonValue::from("function")),
                ("name", JsonValue::from(name)),
            ]);
            if let Some(desc) = obj_str(t, "description") {
                tool.set("description", JsonValue::from(desc));
            }
            tool.set("parameters", JsonValue::Object(schema.clone()));
            tool.set(
                "strict",
                JsonValue::Bool(obj_bool(t, "strict").unwrap_or(false)),
            );
            if let Some(callers) = obj_arr(t, "allowed_callers") {
                let filtered: Vec<JsonValue> = callers
                    .iter()
                    .filter_map(JsonValue::as_str)
                    .map(JsonValue::from)
                    .collect();
                tool.set("allowed_callers", JsonValue::Array(filtered));
            }
            out.push(JsonValue::Object(tool));
        }
    }
    out
}

fn apply_messages_settings(root: &JsonObject, body: &mut JsonObject) -> Result<(), CodecError> {
    if let Some(tc) = obj_map(root, "tool_choice") {
        match obj_str(tc, "type") {
            Some("auto") => {
                body.set("tool_choice", JsonValue::from("auto"));
            }
            Some("none") => {
                body.set("tool_choice", JsonValue::from("none"));
            }
            Some("any") => {
                body.set("tool_choice", JsonValue::from("required"));
            }
            Some("tool") => {
                let name = obj_non_empty_str(tc, "name")
                    .ok_or_else(|| CodecError::invalid_request("tool_choice.tool requires name"))?;
                body.set(
                    "tool_choice",
                    JsonValue::Object(json_obj([
                        ("type", JsonValue::from("function")),
                        ("name", JsonValue::from(name)),
                    ])),
                );
            }
            _ => {}
        }
        if obj_bool(tc, "disable_parallel_tool_use") == Some(true) {
            body.set("parallel_tool_calls", JsonValue::Bool(false));
        }
    }

    if let Some(max) = obj_u64(root, "max_tokens") {
        body.set("max_output_tokens", JsonValue::from(max));
    }
    if let Some(t) = obj_f64(root, "temperature") {
        body.set("temperature", JsonValue::from(t));
    }
    if let Some(p) = obj_f64(root, "top_p") {
        body.set("top_p", JsonValue::from(p));
    }
    if let Some(stops) = obj_arr(root, "stop_sequences") {
        let filtered: Vec<JsonValue> = stops
            .iter()
            .filter_map(JsonValue::as_str)
            .map(JsonValue::from)
            .collect();
        if !filtered.is_empty() {
            body.set("stop", JsonValue::Array(filtered));
        }
    }

    let output_config = obj_map(root, "output_config");
    if let Some(fmt) = output_config.and_then(|oc| obj_map(oc, "format"))
        && obj_str(fmt, "type") == Some("json_schema")
        && let Some(schema) = obj_map(fmt, "schema")
    {
        body.set(
            "text",
            JsonValue::Object(json_obj([(
                "format",
                JsonValue::Object(json_obj([
                    ("type", JsonValue::from("json_schema")),
                    ("name", JsonValue::from("response")),
                    ("schema", JsonValue::Object(schema.clone())),
                ])),
            )])),
        );
    }

    let thinking = obj_map(root, "thinking");
    let oc_effort = output_config.and_then(|oc| obj_non_empty_str(oc, "effort"));
    if thinking.and_then(|t| obj_str(t, "type")) == Some("disabled") {
        body.set(
            "reasoning",
            JsonValue::Object(json_obj([
                ("effort", JsonValue::from("none")),
                ("enabled", JsonValue::Bool(false)),
            ])),
        );
    } else if thinking.is_some() || oc_effort.is_some() {
        let summary = if thinking.and_then(|t| obj_str(t, "display")) == Some("omitted") {
            "none"
        } else {
            "auto"
        };
        let mut r = json_obj([("summary", JsonValue::from(summary))]);
        if thinking.and_then(|t| obj_str(t, "type")) == Some("enabled") {
            r.set("enabled", JsonValue::Bool(true));
        }
        if let Some(effort) = oc_effort {
            r.set("effort", JsonValue::from(effort));
        } else if let Some(budget) = thinking
            .filter(|t| obj_str(t, "type") == Some("enabled"))
            .and_then(|t| obj_u64(t, "budget_tokens"))
        {
            r.set(
                "effort",
                JsonValue::from(effort_for_thinking_budget(budget)),
            );
        }
        body.set("reasoning", JsonValue::Object(r));
        body.set(
            "include",
            JsonValue::Array(vec![JsonValue::from("reasoning.encrypted_content")]),
        );
    }

    Ok(())
}
