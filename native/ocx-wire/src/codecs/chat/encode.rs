use std::collections::BTreeSet;

use crate::codecs::common::{
    CodecError, CodecLimits, EncodedWireRequest, IdGenerator, build_loss_report,
    check_tool_args_bytes, check_turn_bytes, json_obj, namespaced_tool_name,
    preserve_or_generate_id,
};
use crate::ir::{
    AllowedToolsMode, AssistantPart, AudioFormat, ContentPart, Message, MessageContent,
    ParsedRequest, ProtocolFeature, TextFormatType, ToolChoice, UpstreamWire, Wire,
};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChatEncodeOptions {
    pub preserve_reasoning_content: bool,
    pub preserve_google_thought_signature: bool,
    pub wire_model_override: Option<String>,
    pub limits: CodecLimits,
}

#[derive(Default)]
struct ChatMessageBuilder {
    messages: Vec<JsonValue>,
    pending_calls: Vec<String>,
    deferred_barriers: Vec<JsonValue>,
    deferred_tool_images: Vec<JsonValue>,
    features: BTreeSet<ProtocolFeature>,
}

impl ChatMessageBuilder {
    fn flush_pending_missing(&mut self) {
        for missing_id in self.pending_calls.drain(..) {
            self.messages.push(JsonValue::Object(json_obj([
                ("role", JsonValue::from("tool")),
                ("tool_call_id", JsonValue::from(missing_id)),
                (
                    "content",
                    JsonValue::from("[missing tool result for this tool_call in history]"),
                ),
            ])));
        }
        self.messages.append(&mut self.deferred_tool_images);
        self.messages.append(&mut self.deferred_barriers);
    }

    fn push_assistant(
        &mut self,
        content: &[AssistantPart],
        ids: &mut dyn IdGenerator,
        opts: &ChatEncodeOptions,
    ) -> Result<(), CodecError> {
        self.flush_pending_missing();
        let mut text_parts = Vec::new();
        let mut thinking_parts = Vec::new();
        let mut tool_calls_json = Vec::new();

        for part in content {
            match part {
                AssistantPart::Text { text } if !text.is_empty() => {
                    text_parts.push(text.as_str());
                }
                AssistantPart::Thinking { thinking, .. } if !thinking.is_empty() => {
                    thinking_parts.push(thinking.as_str());
                }
                AssistantPart::ToolCall(tc) => {
                    let call_id = preserve_or_generate_id(
                        if tc.id.is_empty() { None } else { Some(&tc.id) },
                        "call_ocx_minted_",
                        ids,
                    );
                    let wire_name = namespaced_tool_name(tc.namespace.as_deref(), &tc.name);
                    let args_json = JsonValue::Object(tc.arguments.clone()).to_json_string();
                    check_tool_args_bytes(&call_id, args_json.len(), opts.limits)?;
                    let mut call_obj = json_obj([
                        ("id", JsonValue::from(call_id.as_str())),
                        ("type", JsonValue::from("function")),
                        (
                            "function",
                            JsonValue::Object(json_obj([
                                ("name", JsonValue::from(wire_name)),
                                ("arguments", JsonValue::from(args_json)),
                            ])),
                        ),
                    ]);
                    if opts.preserve_google_thought_signature
                        && let Some(sig) = tc
                            .provider_metadata
                            .as_ref()
                            .and_then(|m| m.google.as_ref())
                            .and_then(|g| g.thought_signature.as_deref())
                            .or_else(|| tc.thought_signature.as_ref().and_then(|o| o.as_str()))
                    {
                        call_obj.set(
                            "extra_content",
                            JsonValue::Object(json_obj([(
                                "google",
                                JsonValue::Object(json_obj([(
                                    "thought_signature",
                                    JsonValue::from(sig),
                                )])),
                            )])),
                        );
                    }
                    self.pending_calls.push(call_id);
                    tool_calls_json.push(JsonValue::Object(call_obj));
                }
                _ => {}
            }
        }

        let mut asst = json_obj([
            ("role", JsonValue::from("assistant")),
            ("content", JsonValue::from(text_parts.join(""))),
        ]);
        if opts.preserve_reasoning_content && !thinking_parts.is_empty() {
            asst.set(
                "reasoning_content",
                JsonValue::from(thinking_parts.join("")),
            );
        }
        if !tool_calls_json.is_empty() {
            asst.set("tool_calls", JsonValue::Array(tool_calls_json));
        }
        self.messages.push(JsonValue::Object(asst));
        Ok(())
    }

    fn push_tool_result(&mut self, tool_call_id: &str, content: &MessageContent) {
        let (text, img_parts) = split_tool_result_content(content);
        self.messages.push(JsonValue::Object(json_obj([
            ("role", JsonValue::from("tool")),
            ("tool_call_id", JsonValue::from(tool_call_id)),
            ("content", JsonValue::from(text)),
        ])));
        if !img_parts.is_empty() {
            self.features.insert(ProtocolFeature::RequestImages);
            self.deferred_tool_images.push(JsonValue::Object(json_obj([
                ("role", JsonValue::from("user")),
                ("content", JsonValue::Array(img_parts)),
            ])));
        }
        if let Some(pos) = self.pending_calls.iter().position(|id| id == tool_call_id) {
            self.pending_calls.remove(pos);
        }
        if self.pending_calls.is_empty() {
            self.messages.append(&mut self.deferred_tool_images);
            self.messages.append(&mut self.deferred_barriers);
        }
    }
}

pub fn encode_chat_request(
    req: &ParsedRequest,
    ids: &mut dyn IdGenerator,
    opts: &ChatEncodeOptions,
) -> Result<EncodedWireRequest, CodecError> {
    let mut builder = ChatMessageBuilder::default();

    if !req.context.system_prompt.is_empty() {
        builder.messages.push(JsonValue::Object(json_obj([
            ("role", JsonValue::from("system")),
            (
                "content",
                JsonValue::from(req.context.system_prompt.join("\n\n")),
            ),
        ])));
    }

    for msg in &req.context.messages {
        match msg {
            Message::User { content, .. } | Message::Developer { content, .. } => {
                let role = if matches!(msg, Message::Developer { .. }) {
                    "developer"
                } else {
                    "user"
                };
                let wire_content = encode_chat_user_content(content, &mut builder.features);
                let item = JsonValue::Object(json_obj([
                    ("role", JsonValue::from(role)),
                    ("content", wire_content),
                ]));
                if !builder.pending_calls.is_empty() {
                    builder.deferred_barriers.push(item);
                } else {
                    builder.messages.push(item);
                }
            }
            Message::Assistant { content, .. } => builder.push_assistant(content, ids, opts)?,
            Message::ToolResult {
                tool_call_id,
                content,
                ..
            } => builder.push_tool_result(tool_call_id, content),
        }
    }
    builder.flush_pending_missing();

    let model = opts.wire_model_override.as_deref().unwrap_or(&req.model_id);
    let mut body = json_obj([
        ("model", JsonValue::from(model)),
        ("messages", JsonValue::Array(builder.messages)),
        ("stream", JsonValue::Bool(req.stream)),
    ]);
    if req.stream {
        body.set(
            "stream_options",
            JsonValue::Object(json_obj([("include_usage", JsonValue::Bool(true))])),
        );
    }

    encode_chat_tools_and_options(req, &mut body, &mut builder.features);

    let doc = JsonDoc::from_value(JsonValue::Object(body));
    check_turn_bytes(&doc, opts.limits)?;
    let loss = build_loss_report(
        Wire::Responses,
        UpstreamWire::Chat,
        &builder.features,
        Vec::new(),
    );
    Ok(EncodedWireRequest { doc, loss })
}

fn encode_chat_tools_and_options(
    req: &ParsedRequest,
    body: &mut JsonObject,
    features: &mut BTreeSet<ProtocolFeature>,
) {
    if !req.context.tools.is_empty() {
        features.insert(ProtocolFeature::RequestTools);
        let tools_json: Vec<JsonValue> = req
            .context
            .tools
            .iter()
            .map(|t| {
                let wire_name = namespaced_tool_name(t.namespace.as_deref(), &t.name);
                let mut fn_obj = json_obj([
                    ("name", JsonValue::from(wire_name)),
                    ("parameters", JsonValue::Object(t.parameters.clone())),
                ]);
                if !t.description.is_empty() {
                    fn_obj.set("description", JsonValue::from(t.description.as_str()));
                }
                if let Some(strict) = t.strict {
                    fn_obj.set("strict", JsonValue::Bool(strict));
                }
                JsonValue::Object(json_obj([
                    ("type", JsonValue::from("function")),
                    ("function", JsonValue::Object(fn_obj)),
                ]))
            })
            .collect();
        body.set("tools", JsonValue::Array(tools_json));
        if let Some(ptc) = req.options.parallel_tool_calls {
            body.set("parallel_tool_calls", JsonValue::Bool(ptc));
        }
    }

    if let Some(tc) = &req.options.tool_choice {
        body.set("tool_choice", encode_chat_tool_choice(tc));
    }
    if let Some(max) = req.options.max_output_tokens {
        body.set("max_tokens", JsonValue::from(max));
    }
    if let Some(t) = req.options.temperature {
        body.set("temperature", JsonValue::from(t));
    }
    if let Some(p) = req.options.top_p {
        body.set("top_p", JsonValue::from(p));
    }
    if !req.options.stop_sequences.is_empty() {
        body.set(
            "stop",
            JsonValue::Array(
                req.options
                    .stop_sequences
                    .iter()
                    .map(|s| JsonValue::from(s.as_str()))
                    .collect(),
            ),
        );
    }
    if let Some(pp) = req.options.presence_penalty {
        body.set("presence_penalty", JsonValue::from(pp));
    }
    if let Some(fp) = req.options.frequency_penalty {
        body.set("frequency_penalty", JsonValue::from(fp));
    }
    if let Some(pck) = &req.options.prompt_cache_key {
        body.set("prompt_cache_key", JsonValue::from(pck.as_str()));
    }
    if let Some(tier) = &req.options.service_tier {
        body.set("service_tier", JsonValue::from(tier.as_str()));
    }
    if let Some(tf) = &req.options.text_format {
        features.insert(ProtocolFeature::RequestResponseFormat);
        let rf = match tf.format_type {
            TextFormatType::JsonObject => json_obj([("type", JsonValue::from("json_object"))]),
            TextFormatType::JsonSchema => {
                let mut js = json_obj([(
                    "name",
                    JsonValue::from(tf.name.as_deref().unwrap_or("response")),
                )]);
                if let Some(d) = &tf.description {
                    js.set("description", JsonValue::from(d.as_str()));
                }
                if let Some(s) = &tf.schema {
                    js.set("schema", JsonValue::Object(s.clone()));
                }
                if let Some(strict) = tf.strict {
                    js.set("strict", JsonValue::Bool(strict));
                }
                json_obj([
                    ("type", JsonValue::from("json_schema")),
                    ("json_schema", JsonValue::Object(js)),
                ])
            }
        };
        body.set("response_format", JsonValue::Object(rf));
    }
}

fn encode_chat_user_content(
    content: &MessageContent,
    features: &mut BTreeSet<ProtocolFeature>,
) -> JsonValue {
    match content {
        MessageContent::Text(s) => JsonValue::from(s.as_str()),
        MessageContent::Parts(parts) => {
            if parts.len() == 1
                && let ContentPart::Text { text } = &parts[0]
            {
                return JsonValue::from(text.as_str());
            }
            let mut out = Vec::with_capacity(parts.len());
            for p in parts {
                match p {
                    ContentPart::Text { text } => out.push(JsonValue::Object(json_obj([
                        ("type", JsonValue::from("text")),
                        ("text", JsonValue::from(text.as_str())),
                    ]))),
                    ContentPart::Image { image_url, detail } => {
                        features.insert(ProtocolFeature::RequestImages);
                        let mut iu = json_obj([("url", JsonValue::from(image_url.as_str()))]);
                        if let Some(d) = detail {
                            iu.set("detail", JsonValue::from(d.as_str()));
                        }
                        out.push(JsonValue::Object(json_obj([
                            ("type", JsonValue::from("image_url")),
                            ("image_url", JsonValue::Object(iu)),
                        ])));
                    }
                    ContentPart::Video {
                        video_url,
                        processing,
                    } => {
                        let mut vu = json_obj([("url", JsonValue::from(video_url.as_str()))]);
                        if let Some(proc_mode) = processing {
                            vu.set("processing", JsonValue::from(proc_mode.as_str()));
                        }
                        out.push(JsonValue::Object(json_obj([
                            ("type", JsonValue::from("video_url")),
                            ("video_url", JsonValue::Object(vu)),
                        ])));
                    }
                    ContentPart::Document {
                        media_type,
                        data,
                        filename,
                        ..
                    } => {
                        features.insert(ProtocolFeature::RequestDocuments);
                        let mut f = json_obj([(
                            "file_data",
                            JsonValue::from(format!("data:{media_type};base64,{data}")),
                        )]);
                        if let Some(name) = filename {
                            f.set("filename", JsonValue::from(name.as_str()));
                        }
                        out.push(JsonValue::Object(json_obj([
                            ("type", JsonValue::from("file")),
                            ("file", JsonValue::Object(f)),
                        ])));
                    }
                    ContentPart::Audio { data, format, .. } => {
                        features.insert(ProtocolFeature::RequestAudio);
                        let fmt = match format {
                            AudioFormat::Mp3 => "mp3",
                            AudioFormat::Wav => "wav",
                        };
                        out.push(JsonValue::Object(json_obj([
                            ("type", JsonValue::from("input_audio")),
                            (
                                "input_audio",
                                JsonValue::Object(json_obj([
                                    ("data", JsonValue::from(data.as_str())),
                                    ("format", JsonValue::from(fmt)),
                                ])),
                            ),
                        ])));
                    }
                }
            }
            JsonValue::Array(out)
        }
    }
}

fn split_tool_result_content(content: &MessageContent) -> (String, Vec<JsonValue>) {
    match content {
        MessageContent::Text(s) => (s.clone(), Vec::new()),
        MessageContent::Parts(parts) => {
            let mut text = Vec::new();
            let mut images = Vec::new();
            for p in parts {
                match p {
                    ContentPart::Text { text: t } => text.push(t.as_str()),
                    ContentPart::Image { image_url, detail } => {
                        let mut iu = json_obj([("url", JsonValue::from(image_url.as_str()))]);
                        if let Some(d) = detail {
                            iu.set("detail", JsonValue::from(d.as_str()));
                        }
                        images.push(JsonValue::Object(json_obj([
                            ("type", JsonValue::from("image_url")),
                            ("image_url", JsonValue::Object(iu)),
                        ])));
                    }
                    ContentPart::Document { text: label, .. }
                    | ContentPart::Audio { text: label, .. } => text.push(label.as_str()),
                    ContentPart::Video { .. } => text.push("[video]"),
                }
            }
            (text.join("\n"), images)
        }
    }
}

fn encode_chat_tool_choice(choice: &ToolChoice) -> JsonValue {
    match choice {
        ToolChoice::Auto => JsonValue::from("auto"),
        ToolChoice::None => JsonValue::from("none"),
        ToolChoice::Required => JsonValue::from("required"),
        ToolChoice::Named { name, .. } => JsonValue::Object(json_obj([
            ("type", JsonValue::from("function")),
            (
                "function",
                JsonValue::Object(json_obj([("name", JsonValue::from(name.as_str()))])),
            ),
        ])),
        ToolChoice::AllowedTools {
            allowed_tools,
            mode,
            ..
        } => {
            if *mode == AllowedToolsMode::Required && allowed_tools.len() == 1 {
                JsonValue::Object(json_obj([
                    ("type", JsonValue::from("function")),
                    (
                        "function",
                        JsonValue::Object(json_obj([(
                            "name",
                            JsonValue::from(allowed_tools[0].as_str()),
                        )])),
                    ),
                ]))
            } else if *mode == AllowedToolsMode::Required {
                JsonValue::from("required")
            } else {
                JsonValue::from("auto")
            }
        }
    }
}
