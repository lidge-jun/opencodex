mod stream;
mod tools_options;

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::codecs::common::{
    CodecError, CodecLimits, build_loss_report, check_tool_args_bytes, check_turn_bytes, json_obj,
    obj_arr, obj_bool, obj_map, obj_non_empty_str, obj_str, parse_data_url,
    parse_or_repair_tool_arguments, scan_responses_features,
};
use crate::ir::{
    AssistantPart, AudioFormat, ContentPart, Context, GoogleToolCallMetadata, LossReport, Message,
    MessageContent, MessagePhase, Opaque, ParsedRequest, ProviderOpaqueToolCallMetadata, ToolCall,
    UpstreamWire, Wire,
};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub use stream::{normalize_responses_json, normalize_responses_sse, parse_responses_usage};
use tools_options::{parse_options, parse_text_format, parse_tool_choice, parse_tools};

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedResponsesRequest {
    pub request: ParsedRequest,
    pub raw_doc: Arc<JsonDoc>,
    pub loss: LossReport,
}

pub fn parse_responses_request(
    doc: Arc<JsonDoc>,
    limits: CodecLimits,
) -> Result<ParsedResponsesRequest, CodecError> {
    check_turn_bytes(&doc, limits)?;
    let root = doc.root().as_object().ok_or_else(|| {
        CodecError::invalid_request("responses request body must be a JSON object")
    })?;

    let model_id = obj_non_empty_str(root, "model")
        .ok_or_else(|| CodecError::invalid_request("responses parse error: model is required"))?
        .to_owned();
    let previous_response_id = obj_non_empty_str(root, "previous_response_id").map(str::to_owned);
    let stream = obj_bool(root, "stream").unwrap_or(false);

    let mut system_prompt = Vec::new();
    if let Some(instructions) = obj_non_empty_str(root, "instructions") {
        system_prompt.push(instructions.to_owned());
    }

    let (tools, web_search_sidecar, image_gen_sidecar, custom_namespaces) =
        parse_tools(obj_arr(root, "tools"));

    let mut messages = Vec::new();
    let mut compaction_request = false;
    parse_input(
        root.get("input"),
        &model_id,
        &custom_namespaces,
        limits,
        &mut system_prompt,
        &mut messages,
        &mut compaction_request,
    )?;

    let (tool_choice, explicit_root, explicit_client) =
        parse_tool_choice(root.get("tool_choice"), &tools)?;
    let text_format = parse_text_format(root.get("text"));
    let structured_output = text_format.is_some();
    let options = parse_options(
        root,
        tool_choice,
        explicit_root,
        explicit_client,
        text_format,
    );

    let context = Context {
        system_prompt,
        proxy_system_prompt: Vec::new(),
        messages,
        tools,
    };

    // Always construct via `from_client` so client-supplied `_*` JSON fields can never forge TurnFacts.
    let mut request =
        ParsedRequest::from_client(model_id, previous_response_id, context, stream, options);
    {
        let facts = request.facts_mut();
        facts.ingress.raw_body = Some((*doc).clone());
        facts.ingress.structured_output = structured_output;
        facts.compaction.compaction_request = compaction_request;
        facts.sidecar.web_search = web_search_sidecar;
        facts.sidecar.image_generation = image_gen_sidecar;
    }

    let features = scan_responses_features(root);
    let loss = build_loss_report(
        Wire::Responses,
        UpstreamWire::Responses,
        &features,
        Vec::new(),
    );

    Ok(ParsedResponsesRequest {
        request,
        raw_doc: doc,
        loss,
    })
}

fn parse_input(
    input: Option<&JsonValue>,
    model_id: &str,
    custom_namespaces: &BTreeMap<String, String>,
    limits: CodecLimits,
    system_prompt: &mut Vec<String>,
    messages: &mut Vec<Message>,
    compaction_request: &mut bool,
) -> Result<(), CodecError> {
    let Some(input) = input else {
        return Ok(());
    };
    if let Some(text) = input.as_str() {
        messages.push(Message::User {
            content: MessageContent::Text(text.to_owned()),
            timestamp: 0,
        });
        return Ok(());
    }
    let Some(items) = input.as_array() else {
        return Err(CodecError::invalid_request(
            "responses parse error: input must be a string or array",
        ));
    };

    let mut pending_reasoning: Vec<AssistantPart> = Vec::new();
    for raw in items {
        let Some(item) = raw.as_object() else {
            continue;
        };
        let item_type = obj_str(item, "type").or_else(|| {
            if item.contains_key("role") {
                Some("message")
            } else {
                None
            }
        });
        match item_type {
            Some("message") => {
                parse_message_item(
                    item,
                    model_id,
                    system_prompt,
                    messages,
                    &mut pending_reasoning,
                );
            }
            Some("reasoning") => {
                if let Some(part) = parse_reasoning_item(item) {
                    pending_reasoning.push(part);
                }
            }
            Some("function_call") => {
                let call_id = obj_str(item, "call_id").unwrap_or("").to_owned();
                let name = obj_str(item, "name").unwrap_or("").to_owned();
                let arguments =
                    parse_or_repair_tool_arguments(&call_id, obj_str(item, "arguments"), limits)?;
                let thought_sig = obj_map(item, "extra_content")
                    .and_then(|e| obj_map(e, "google"))
                    .and_then(|g| obj_non_empty_str(g, "thought_signature"));
                let provider_metadata = thought_sig.map(|sig| ProviderOpaqueToolCallMetadata {
                    google: Some(GoogleToolCallMetadata {
                        thought_signature: Some(sig.to_owned()),
                    }),
                });
                let call = ToolCall {
                    id: call_id,
                    name,
                    arguments,
                    custom_wire_name: None,
                    thought_signature: thought_sig.map(Opaque::text),
                    provider_metadata,
                    namespace: obj_non_empty_str(item, "namespace")
                        .filter(|ns| *ns != "functions")
                        .map(str::to_owned),
                };
                let holder =
                    ensure_assistant_with_reasoning(messages, model_id, &mut pending_reasoning);
                holder.push(AssistantPart::ToolCall(call));
            }
            Some("custom_tool_call") => {
                let call_id = obj_str(item, "call_id").unwrap_or("").to_owned();
                let name = obj_str(item, "name").unwrap_or("").to_owned();
                let raw_input = obj_str(item, "input").unwrap_or("");
                check_tool_args_bytes(&call_id, raw_input.len(), limits)?;
                let arguments = json_obj([("input", JsonValue::from(raw_input))]);
                let ns = obj_non_empty_str(item, "namespace")
                    .filter(|n| *n != "functions")
                    .map(str::to_owned)
                    .or_else(|| custom_namespaces.get(&name).cloned());
                let call = ToolCall {
                    id: call_id,
                    name: name.clone(),
                    arguments,
                    custom_wire_name: Some(name),
                    thought_signature: None,
                    provider_metadata: None,
                    namespace: ns,
                };
                let holder =
                    ensure_assistant_with_reasoning(messages, model_id, &mut pending_reasoning);
                holder.push(AssistantPart::ToolCall(call));
            }
            Some("function_call_output" | "custom_tool_call_output") => {
                let call_id = obj_str(item, "call_id").unwrap_or("").to_owned();
                if !pending_reasoning.is_empty() && !call_id.is_empty() {
                    attach_pending_reasoning_to_call_owner(
                        messages,
                        &call_id,
                        &mut pending_reasoning,
                    );
                }
                pending_reasoning.clear();
                let (tool_name, tool_namespace) = find_tool_by_id(messages, &call_id);
                let (content, contains_encrypted_content) =
                    parse_tool_result_output(item.get("output"));
                let is_error = match &content {
                    MessageContent::Text(s) => s.starts_with("[tool error]"),
                    MessageContent::Parts(parts) => parts.first().is_some_and(|p| match p {
                        ContentPart::Text { text } => text.starts_with("[tool error]"),
                        _ => false,
                    }),
                };
                messages.push(Message::ToolResult {
                    tool_call_id: call_id,
                    tool_name,
                    tool_namespace,
                    content,
                    contains_encrypted_content,
                    is_error,
                    timestamp: 0,
                });
            }
            Some("compaction_trigger") => {
                *compaction_request = true;
            }
            _ => {}
        }
    }

    if !pending_reasoning.is_empty() {
        let _ = ensure_assistant_with_reasoning(messages, model_id, &mut pending_reasoning);
    }

    Ok(())
}

fn ensure_assistant_with_reasoning<'a>(
    messages: &'a mut Vec<Message>,
    model_id: &str,
    pending_reasoning: &mut Vec<AssistantPart>,
) -> &'a mut Vec<AssistantPart> {
    if !matches!(messages.last(), Some(Message::Assistant { .. })) {
        messages.push(Message::Assistant {
            content: Vec::new(),
            phase: None,
            model: Some(model_id.to_owned()),
            timestamp: 0,
            kiro_redacted_reasoning: None,
        });
    }
    let Some(Message::Assistant { content, .. }) = messages.last_mut() else {
        unreachable!();
    };
    content.append(pending_reasoning);
    content
}

fn attach_pending_reasoning_to_call_owner(
    messages: &mut [Message],
    call_id: &str,
    pending_reasoning: &mut Vec<AssistantPart>,
) {
    for msg in messages.iter_mut().rev() {
        if let Message::Assistant { content, .. } = msg
            && content
                .iter()
                .any(|p| matches!(p, AssistantPart::ToolCall(tc) if tc.id == call_id))
        {
            let mut combined = std::mem::take(pending_reasoning);
            combined.append(content);
            *content = combined;
            return;
        }
    }
}

fn find_tool_by_id(messages: &[Message], call_id: &str) -> (String, Option<String>) {
    for msg in messages.iter().rev() {
        if let Message::Assistant { content, .. } = msg {
            for part in content {
                if let AssistantPart::ToolCall(tc) = part
                    && tc.id == call_id
                {
                    return (tc.name.clone(), tc.namespace.clone());
                }
            }
        }
    }
    (String::new(), None)
}

fn parse_message_item(
    item: &JsonObject,
    model_id: &str,
    system_prompt: &mut Vec<String>,
    messages: &mut Vec<Message>,
    pending_reasoning: &mut Vec<AssistantPart>,
) {
    match obj_str(item, "role").unwrap_or("") {
        "system" => {
            pending_reasoning.clear();
            let text = flatten_message_text(item.get("content"));
            if !text.is_empty() {
                system_prompt.push(text);
            }
        }
        "developer" => {
            pending_reasoning.clear();
            messages.push(Message::Developer {
                content: parse_input_content(item.get("content")),
                timestamp: 0,
            });
        }
        "user" => {
            pending_reasoning.clear();
            messages.push(Message::User {
                content: parse_input_content(item.get("content")),
                timestamp: 0,
            });
        }
        "assistant" => {
            let phase = match obj_str(item, "phase") {
                Some("commentary") => Some(MessagePhase::Commentary),
                Some("final_answer") => Some(MessagePhase::FinalAnswer),
                _ => None,
            };
            let mut parts = std::mem::take(pending_reasoning);
            parts.extend(parse_output_content(item.get("content")));
            if !parts.is_empty() {
                messages.push(Message::Assistant {
                    content: parts,
                    phase,
                    model: Some(model_id.to_owned()),
                    timestamp: 0,
                    kiro_redacted_reasoning: None,
                });
            }
        }
        _ => {}
    }
}

fn parse_reasoning_item(item: &JsonObject) -> Option<AssistantPart> {
    let mut text = String::new();
    for key in ["summary", "content"] {
        if !text.is_empty() {
            break;
        }
        if let Some(blocks) = obj_arr(item, key) {
            for block in blocks {
                if let Some(b) = block.as_object()
                    && let Some(t) = obj_str(b, "text")
                {
                    text.push_str(t);
                }
            }
        }
    }
    let encrypted = obj_non_empty_str(item, "encrypted_content").map(Opaque::text);
    let item_id = obj_non_empty_str(item, "id").map(str::to_owned);
    if text.is_empty() && encrypted.is_none() {
        return None;
    }
    Some(AssistantPart::Thinking {
        thinking: text,
        signature: encrypted,
        item_id,
        redacted: Vec::new(),
    })
}

fn flatten_message_text(val: Option<&JsonValue>) -> String {
    match parse_input_content(val) {
        MessageContent::Text(s) => s,
        MessageContent::Parts(parts) => parts
            .into_iter()
            .filter_map(|p| match p {
                ContentPart::Text { text } | ContentPart::Document { text, .. } => Some(text),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

fn parse_input_content(val: Option<&JsonValue>) -> MessageContent {
    let Some(val) = val else {
        return MessageContent::Parts(Vec::new());
    };
    if let Some(s) = val.as_str() {
        return MessageContent::Text(s.to_owned());
    }
    let Some(arr) = val.as_array() else {
        return MessageContent::Parts(Vec::new());
    };
    let mut parts = Vec::new();
    for raw in arr {
        let Some(b) = raw.as_object() else {
            continue;
        };
        match obj_str(b, "type") {
            Some("input_text" | "text") => {
                if let Some(t) = obj_str(b, "text") {
                    parts.push(ContentPart::Text { text: t.to_owned() });
                }
            }
            Some("input_image") => {
                if let Some(url) = obj_non_empty_str(b, "image_url") {
                    let detail = obj_non_empty_str(b, "detail").map(|d| {
                        if d == "original" {
                            "high".to_owned()
                        } else {
                            d.to_owned()
                        }
                    });
                    parts.push(ContentPart::Image {
                        image_url: url.to_owned(),
                        detail,
                    });
                } else if let Some(fid) = obj_non_empty_str(b, "file_id") {
                    parts.push(ContentPart::Text {
                        text: format!("[image: {fid}]"),
                    });
                }
            }
            Some("input_video") => {
                if let Some(url) = obj_non_empty_str(b, "video_url") {
                    parts.push(ContentPart::Video {
                        video_url: url.to_owned(),
                        processing: obj_non_empty_str(b, "processing").map(str::to_owned),
                    });
                }
            }
            Some("input_file") => {
                let filename = obj_non_empty_str(b, "filename").map(str::to_owned);
                if let Some(fid) = obj_non_empty_str(b, "file_id") {
                    parts.push(ContentPart::Text {
                        text: format!("[file: {fid}]"),
                    });
                } else if let Some(data_url) = obj_non_empty_str(b, "file_data") {
                    let label = filename
                        .as_deref()
                        .map(|f| format!("[file: {f}]"))
                        .unwrap_or_else(|| "[file: inline data]".to_owned());
                    if let Some((mime, b64)) = parse_data_url(data_url) {
                        parts.push(ContentPart::Document {
                            text: label,
                            media_type: mime.to_owned(),
                            data: b64.to_owned(),
                            filename,
                        });
                    } else {
                        parts.push(ContentPart::Text { text: label });
                    }
                }
            }
            Some("input_audio") => {
                if let Some(audio_url) = obj_non_empty_str(b, "audio_url") {
                    let fmt_str = obj_non_empty_str(b, "format");
                    if let Some((mime, b64)) = parse_data_url(audio_url) {
                        let format = if mime.contains("wav") || fmt_str == Some("wav") {
                            Some(AudioFormat::Wav)
                        } else if mime.contains("mp3")
                            || mime.contains("mpeg")
                            || fmt_str == Some("mp3")
                        {
                            Some(AudioFormat::Mp3)
                        } else {
                            None
                        };
                        if let Some(format) = format {
                            parts.push(ContentPart::Audio {
                                data: b64.to_owned(),
                                format,
                                text: "[audio]".to_owned(),
                            });
                            continue;
                        }
                    }
                    parts.push(ContentPart::Text {
                        text: "[audio]".to_owned(),
                    });
                }
            }
            _ => {}
        }
    }
    if parts.len() == 1
        && let ContentPart::Text { text } = &parts[0]
    {
        return MessageContent::Text(text.clone());
    }
    MessageContent::Parts(parts)
}

fn parse_output_content(val: Option<&JsonValue>) -> Vec<AssistantPart> {
    let Some(val) = val else {
        return Vec::new();
    };
    if let Some(s) = val.as_str() {
        return if s.is_empty() {
            Vec::new()
        } else {
            vec![AssistantPart::Text { text: s.to_owned() }]
        };
    }
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw in arr {
        let Some(b) = raw.as_object() else {
            continue;
        };
        match obj_str(b, "type") {
            Some("output_text" | "text") => {
                if let Some(t) = obj_str(b, "text") {
                    out.push(AssistantPart::Text { text: t.to_owned() });
                }
            }
            Some("refusal") => {
                if let Some(r) = obj_str(b, "refusal") {
                    out.push(AssistantPart::Text {
                        text: format!("[refusal: {r}]"),
                    });
                }
            }
            _ => {}
        }
    }
    out
}

fn parse_tool_result_output(val: Option<&JsonValue>) -> (MessageContent, bool) {
    let Some(val) = val else {
        return (MessageContent::Text(String::new()), false);
    };
    if let Some(s) = val.as_str() {
        return (MessageContent::Text(s.to_owned()), false);
    }
    let Some(arr) = val.as_array() else {
        return (MessageContent::Text(String::new()), false);
    };
    let mut parts = Vec::new();
    let mut has_media = false;
    let mut encrypted = false;
    for raw in arr {
        let Some(b) = raw.as_object() else {
            continue;
        };
        match obj_str(b, "type") {
            Some("output_text" | "text" | "input_text") => {
                if let Some(t) = obj_str(b, "text") {
                    parts.push(ContentPart::Text { text: t.to_owned() });
                }
            }
            Some("refusal") => {
                if let Some(r) = obj_str(b, "refusal") {
                    parts.push(ContentPart::Text {
                        text: format!("[refusal: {r}]"),
                    });
                }
            }
            Some("input_image") => {
                if let Some(url) = obj_non_empty_str(b, "image_url") {
                    let detail = obj_non_empty_str(b, "detail").map(|d| {
                        if d == "original" {
                            "high".to_owned()
                        } else {
                            d.to_owned()
                        }
                    });
                    parts.push(ContentPart::Image {
                        image_url: url.to_owned(),
                        detail,
                    });
                    has_media = true;
                }
            }
            Some("encrypted_content") => {
                encrypted = true;
                parts.push(ContentPart::Text {
                    text: "[encrypted content omitted]".to_owned(),
                });
            }
            _ => {}
        }
    }
    if !has_media {
        let joined: String = parts
            .into_iter()
            .filter_map(|p| match p {
                ContentPart::Text { text } => Some(text),
                _ => None,
            })
            .collect();
        (MessageContent::Text(joined), encrypted)
    } else {
        (MessageContent::Parts(parts), encrypted)
    }
}
