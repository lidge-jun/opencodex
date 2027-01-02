use std::collections::BTreeSet;

use crate::codecs::common::{
    CodecError, CodecLimits, EncodedWireRequest, IdGenerator, build_loss_report,
    check_tool_args_bytes, check_turn_bytes, json_obj, namespaced_tool_name, obj_str,
    parse_data_url, preserve_or_generate_id,
};
use crate::ir::{
    AllowedToolsMode, AssistantPart, ContentPart, Message, MessageContent, ParsedRequest,
    ProtocolFeature, TextFormatType, ToolChoice, UpstreamWire, Wire,
};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessagesEncodeOptions {
    pub default_max_tokens: u64,
    pub wire_model_override: Option<String>,
    pub limits: CodecLimits,
}

impl Default for MessagesEncodeOptions {
    fn default() -> Self {
        Self {
            default_max_tokens: 8192,
            wire_model_override: None,
            limits: CodecLimits::default(),
        }
    }
}

fn push_role_blocks(
    wire_messages: &mut Vec<(String, Vec<JsonValue>)>,
    role: &str,
    mut blocks: Vec<JsonValue>,
) {
    if blocks.is_empty() {
        return;
    }
    if let Some((last_role, last_blocks)) = wire_messages.last_mut()
        && last_role == role
    {
        last_blocks.append(&mut blocks);
        return;
    }
    wire_messages.push((role.to_owned(), blocks));
}

fn encode_assistant_blocks(
    content: &[AssistantPart],
    ids: &mut dyn IdGenerator,
    limits: CodecLimits,
) -> Result<Vec<JsonValue>, CodecError> {
    let mut blocks = Vec::new();
    for part in content {
        match part {
            AssistantPart::Thinking {
                thinking,
                signature,
                redacted,
                ..
            } => {
                for red in redacted {
                    if let Some(d) = red.as_str() {
                        blocks.push(JsonValue::Object(json_obj([
                            ("type", JsonValue::from("redacted_thinking")),
                            ("data", JsonValue::from(d)),
                        ])));
                    }
                }
                if !thinking.is_empty() || signature.is_some() {
                    let mut tb = json_obj([
                        ("type", JsonValue::from("thinking")),
                        ("thinking", JsonValue::from(thinking.as_str())),
                    ]);
                    if let Some(sig) = signature.as_ref().and_then(|s| s.as_str()) {
                        tb.set("signature", JsonValue::from(sig));
                    }
                    blocks.push(JsonValue::Object(tb));
                }
            }
            AssistantPart::Text { text } => {
                if !text.is_empty() {
                    blocks.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("text")),
                        ("text", JsonValue::from(text.as_str())),
                    ])));
                }
            }
            AssistantPart::ToolCall(tc) => {
                let call_id = preserve_or_generate_id(
                    if tc.id.is_empty() { None } else { Some(&tc.id) },
                    "toolu_",
                    ids,
                );
                let wire_name = namespaced_tool_name(tc.namespace.as_deref(), &tc.name);
                let input_json = JsonValue::Object(tc.arguments.clone());
                check_tool_args_bytes(&call_id, input_json.to_json_string().len(), limits)?;
                blocks.push(JsonValue::Object(json_obj([
                    ("type", JsonValue::from("tool_use")),
                    ("id", JsonValue::from(call_id)),
                    ("name", JsonValue::from(wire_name)),
                    ("input", input_json),
                ])));
            }
        }
    }
    Ok(blocks)
}

fn encode_tool_result_block(
    tool_call_id: &str,
    content: &MessageContent,
    is_error: bool,
    features: &mut BTreeSet<ProtocolFeature>,
) -> JsonValue {
    let mut tr = json_obj([
        ("type", JsonValue::from("tool_result")),
        ("tool_use_id", JsonValue::from(tool_call_id)),
    ]);
    match content {
        MessageContent::Text(s) => {
            tr.set("content", JsonValue::from(s.as_str()));
        }
        MessageContent::Parts(parts) => {
            let blocks = encode_anthropic_parts(parts, features);
            tr.set("content", JsonValue::Array(blocks));
        }
    }
    if is_error {
        tr.set("is_error", JsonValue::Bool(true));
    }
    JsonValue::Object(tr)
}

pub fn encode_messages_request(
    req: &ParsedRequest,
    ids: &mut dyn IdGenerator,
    opts: &MessagesEncodeOptions,
) -> Result<EncodedWireRequest, CodecError> {
    let mut features = BTreeSet::new();
    let mut wire_messages: Vec<(String, Vec<JsonValue>)> = Vec::new();

    for msg in &req.context.messages {
        match msg {
            Message::User { content, .. } | Message::Developer { content, .. } => {
                let blocks = encode_anthropic_user_content(content, &mut features);
                push_role_blocks(&mut wire_messages, "user", blocks);
            }
            Message::Assistant { content, .. } => {
                let blocks = encode_assistant_blocks(content, ids, opts.limits)?;
                push_role_blocks(&mut wire_messages, "assistant", blocks);
            }
            Message::ToolResult {
                tool_call_id,
                content,
                is_error,
                ..
            } => {
                let tr = encode_tool_result_block(tool_call_id, content, *is_error, &mut features);
                push_role_blocks(&mut wire_messages, "user", vec![tr]);
            }
        }
    }

    let messages_json: Vec<JsonValue> = wire_messages
        .into_iter()
        .map(|(role, content)| {
            JsonValue::Object(json_obj([
                ("role", JsonValue::from(role)),
                ("content", JsonValue::Array(content)),
            ]))
        })
        .collect();

    let model = opts.wire_model_override.as_deref().unwrap_or(&req.model_id);
    let max_tokens = req
        .options
        .max_output_tokens
        .unwrap_or(opts.default_max_tokens);

    let mut body = json_obj([
        ("model", JsonValue::from(model)),
        ("max_tokens", JsonValue::from(max_tokens)),
        ("messages", JsonValue::Array(messages_json)),
        ("stream", JsonValue::Bool(req.stream)),
    ]);

    encode_messages_system_and_tools(req, &mut body, &mut features);
    encode_messages_options(req, &mut body, &mut features);

    let doc = JsonDoc::from_value(JsonValue::Object(body));
    check_turn_bytes(&doc, opts.limits)?;
    let loss = build_loss_report(
        Wire::Responses,
        UpstreamWire::Messages,
        &features,
        Vec::new(),
    );
    Ok(EncodedWireRequest { doc, loss })
}

fn encode_messages_system_and_tools(
    req: &ParsedRequest,
    body: &mut JsonObject,
    features: &mut BTreeSet<ProtocolFeature>,
) {
    if !req.context.system_prompt.is_empty() {
        let sys_blocks: Vec<JsonValue> = req
            .context
            .system_prompt
            .iter()
            .filter(|s| !s.is_empty())
            .map(|s| {
                JsonValue::Object(json_obj([
                    ("type", JsonValue::from("text")),
                    ("text", JsonValue::from(s.as_str())),
                ]))
            })
            .collect();
        if !sys_blocks.is_empty() {
            body.set("system", JsonValue::Array(sys_blocks));
        }
    }

    let has_tools = !req.context.tools.is_empty();
    if has_tools {
        features.insert(ProtocolFeature::RequestTools);
        let tools_json: Vec<JsonValue> = req
            .context
            .tools
            .iter()
            .map(|t| {
                let wire_name = namespaced_tool_name(t.namespace.as_deref(), &t.name);
                let mut tool = json_obj([
                    ("name", JsonValue::from(wire_name)),
                    ("input_schema", JsonValue::Object(t.parameters.clone())),
                ]);
                if !t.description.is_empty() {
                    tool.set("description", JsonValue::from(t.description.as_str()));
                }
                JsonValue::Object(tool)
            })
            .collect();
        body.set("tools", JsonValue::Array(tools_json));
    }

    let mut tool_choice_obj: Option<JsonObject> = None;
    if let Some(tc) = &req.options.tool_choice {
        if has_tools || matches!(tc, ToolChoice::None) {
            tool_choice_obj = Some(match tc {
                ToolChoice::Auto => json_obj([("type", JsonValue::from("auto"))]),
                ToolChoice::None => json_obj([("type", JsonValue::from("none"))]),
                ToolChoice::Required => json_obj([("type", JsonValue::from("any"))]),
                ToolChoice::Named { name, .. } => json_obj([
                    ("type", JsonValue::from("tool")),
                    ("name", JsonValue::from(name.as_str())),
                ]),
                ToolChoice::AllowedTools { mode, .. } => json_obj([(
                    "type",
                    JsonValue::from(if *mode == AllowedToolsMode::Required {
                        "any"
                    } else {
                        "auto"
                    }),
                )]),
            });
        }
    } else if has_tools && req.options.parallel_tool_calls == Some(false) {
        tool_choice_obj = Some(json_obj([("type", JsonValue::from("auto"))]));
    }
    if let Some(mut tc) = tool_choice_obj {
        if req.options.parallel_tool_calls == Some(false) && obj_str(&tc, "type") != Some("none") {
            tc.set("disable_parallel_tool_use", JsonValue::Bool(true));
        }
        body.set("tool_choice", JsonValue::Object(tc));
    }
}

fn encode_messages_options(
    req: &ParsedRequest,
    body: &mut JsonObject,
    features: &mut BTreeSet<ProtocolFeature>,
) {
    let thinking_on = req.options.thinking_enabled == Some(true)
        || req
            .options
            .reasoning
            .as_deref()
            .is_some_and(|e| e != "none" && e != "disabled");
    if thinking_on {
        features.insert(ProtocolFeature::RequestReasoning);
        body.set(
            "thinking",
            JsonValue::Object(json_obj([("type", JsonValue::from("adaptive"))])),
        );
    } else {
        if let Some(t) = req.options.temperature {
            body.set("temperature", JsonValue::from(t));
        }
        if let Some(p) = req.options.top_p {
            body.set("top_p", JsonValue::from(p));
        }
    }

    if !req.options.stop_sequences.is_empty() {
        body.set(
            "stop_sequences",
            JsonValue::Array(
                req.options
                    .stop_sequences
                    .iter()
                    .map(|s| JsonValue::from(s.as_str()))
                    .collect(),
            ),
        );
    }

    let mut output_config = JsonObject::new();
    if let Some(effort) = req
        .options
        .reasoning
        .as_deref()
        .filter(|e| *e != "none" && *e != "disabled")
    {
        output_config.set("effort", JsonValue::from(effort));
    }
    if let Some(tf) = &req.options.text_format
        && tf.format_type == TextFormatType::JsonSchema
        && let Some(schema) = &tf.schema
    {
        features.insert(ProtocolFeature::RequestResponseFormat);
        output_config.set(
            "format",
            JsonValue::Object(json_obj([
                ("type", JsonValue::from("json_schema")),
                ("schema", JsonValue::Object(schema.clone())),
            ])),
        );
    }
    if !output_config.is_empty() {
        body.set("output_config", JsonValue::Object(output_config));
    }
}

fn encode_anthropic_user_content(
    content: &MessageContent,
    features: &mut BTreeSet<ProtocolFeature>,
) -> Vec<JsonValue> {
    match content {
        MessageContent::Text(s) => {
            if s.is_empty() {
                Vec::new()
            } else {
                vec![JsonValue::Object(json_obj([
                    ("type", JsonValue::from("text")),
                    ("text", JsonValue::from(s.as_str())),
                ]))]
            }
        }
        MessageContent::Parts(parts) => encode_anthropic_parts(parts, features),
    }
}

fn encode_anthropic_parts(
    parts: &[ContentPart],
    features: &mut BTreeSet<ProtocolFeature>,
) -> Vec<JsonValue> {
    let mut out = Vec::with_capacity(parts.len());
    for p in parts {
        match p {
            ContentPart::Text { text } => out.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("text")),
                ("text", JsonValue::from(text.as_str())),
            ]))),
            ContentPart::Image { image_url, .. } => {
                features.insert(ProtocolFeature::RequestImages);
                let source = if let Some((mime, data)) = parse_data_url(image_url) {
                    json_obj([
                        ("type", JsonValue::from("base64")),
                        ("media_type", JsonValue::from(mime)),
                        ("data", JsonValue::from(data)),
                    ])
                } else {
                    json_obj([
                        ("type", JsonValue::from("url")),
                        ("url", JsonValue::from(image_url.as_str())),
                    ])
                };
                out.push(JsonValue::Object(json_obj([
                    ("type", JsonValue::from("image")),
                    ("source", JsonValue::Object(source)),
                ])));
            }
            ContentPart::Document {
                media_type,
                data,
                filename,
                ..
            } => {
                features.insert(ProtocolFeature::RequestDocuments);
                let mut doc_obj = json_obj([
                    ("type", JsonValue::from("document")),
                    (
                        "source",
                        JsonValue::Object(json_obj([
                            ("type", JsonValue::from("base64")),
                            ("media_type", JsonValue::from(media_type.as_str())),
                            ("data", JsonValue::from(data.as_str())),
                        ])),
                    ),
                ]);
                if let Some(title) = filename {
                    doc_obj.set("title", JsonValue::from(title.as_str()));
                }
                out.push(JsonValue::Object(doc_obj));
            }
            ContentPart::Video { .. } => out.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("text")),
                ("text", JsonValue::from("[video]")),
            ]))),
            ContentPart::Audio { text, .. } => out.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("text")),
                (
                    "text",
                    JsonValue::from(format!(
                        "{text} (not delivered: this model cannot receive audio)"
                    )),
                ),
            ]))),
        }
    }
    out
}
