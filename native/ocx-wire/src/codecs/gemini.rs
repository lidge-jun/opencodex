mod decode;

use std::collections::{BTreeMap, BTreeSet};

use crate::codecs::common::{
    CodecError, CodecLimits, EncodedWireRequest, IdGenerator, StopReasonClass, build_loss_report,
    check_tool_args_bytes, check_turn_bytes, classify_stop_reason, json_obj, namespaced_tool_name,
    obj_u64, parse_data_url, preserve_or_generate_id,
};
use crate::ir::{
    AllowedToolsMode, AssistantPart, AudioFormat, ContentPart, Message, MessageContent,
    ParsedRequest, ProtocolFeature, TextFormatType, ToolChoice, UpstreamWire, Usage, Wire,
};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub use decode::{GeminiDecodeOptions, decode_gemini_json, decode_gemini_sse};

const GEMINI_EMPTY_PLACEHOLDER: &str = "(empty)";
const GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER: &str = "(empty tool output)";
const GEMINI_MISSING_TOOL_RESULT: &str = "[missing tool_result for this tool_use in history]";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum GeminiMode {
    #[default]
    AiStudio,
    Vertex,
    CloudCodeAssist,
}

impl GeminiMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::AiStudio => "Gemini API",
            Self::Vertex => "Vertex AI",
            Self::CloudCodeAssist => "Antigravity",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GeminiEncodeOptions {
    pub mode: GeminiMode,
    pub include_thoughts: bool,
    pub nest_tool_result_images: bool,
    pub validated_tool_calling: bool,
    pub session_id: Option<String>,
    pub limits: CodecLimits,
}

pub fn classify_gemini_finish_reason(finish_reason: &str) -> StopReasonClass {
    classify_stop_reason(finish_reason)
}

pub fn usage_from_gemini(raw: Option<&JsonObject>) -> Option<Usage> {
    let u = raw?;
    let prompt = obj_u64(u, "promptTokenCount");
    let tool_prompt = obj_u64(u, "toolUsePromptTokenCount");
    let candidates = obj_u64(u, "candidatesTokenCount");
    let thoughts = obj_u64(u, "thoughtsTokenCount");
    let cached = obj_u64(u, "cachedContentTokenCount");
    if prompt.is_none()
        && tool_prompt.is_none()
        && candidates.is_none()
        && thoughts.is_none()
        && cached.is_none()
    {
        return None;
    }
    let input_tokens = prompt.unwrap_or(0).saturating_add(tool_prompt.unwrap_or(0));
    let output_tokens = candidates
        .unwrap_or(0)
        .saturating_add(thoughts.unwrap_or(0));
    Some(Usage {
        input_tokens,
        output_tokens,
        total_tokens: Some(input_tokens.saturating_add(output_tokens)),
        cached_input_tokens: cached,
        reasoning_output_tokens: thoughts,
        upstream_reported: true,
        ..Usage::default()
    })
}

pub fn encode_gemini_request(
    req: &ParsedRequest,
    ids: &mut dyn IdGenerator,
    opts: &GeminiEncodeOptions,
) -> Result<EncodedWireRequest, CodecError> {
    let mut features = BTreeSet::new();
    let mut body = JsonObject::new();

    if !req.context.system_prompt.is_empty() {
        let joined = req.context.system_prompt.join("\n\n");
        if !joined.is_empty() {
            body.set(
                "systemInstruction",
                JsonValue::Object(json_obj([(
                    "parts",
                    JsonValue::Array(vec![JsonValue::Object(json_obj([(
                        "text",
                        JsonValue::from(joined),
                    )]))]),
                )])),
            );
        }
    }

    let mut contents: Vec<JsonValue> = Vec::new();
    let mut i = 0;
    while i < req.context.messages.len() {
        match &req.context.messages[i] {
            Message::User { content, .. } | Message::Developer { content, .. } => {
                let parts = encode_gemini_user_parts(content, &mut features);
                contents.push(JsonValue::Object(json_obj([
                    ("role", JsonValue::from("user")),
                    ("parts", JsonValue::Array(parts)),
                ])));
            }
            Message::Assistant { content, .. } => {
                let mut parts: Vec<JsonValue> = Vec::new();
                let mut calls: Vec<(String, String)> = Vec::new();
                for p in content {
                    match p {
                        AssistantPart::Text { text } => {
                            if !text.is_empty() {
                                parts.push(JsonValue::Object(json_obj([(
                                    "text",
                                    JsonValue::from(text.as_str()),
                                )])));
                            }
                        }
                        AssistantPart::Thinking { .. } => {}
                        AssistantPart::ToolCall(tc) => {
                            let call_id = preserve_or_generate_id(
                                if tc.id.is_empty() { None } else { Some(&tc.id) },
                                "call_",
                                ids,
                            );
                            let wire_name = namespaced_tool_name(tc.namespace.as_deref(), &tc.name);
                            let args_val = JsonValue::Object(tc.arguments.clone());
                            check_tool_args_bytes(
                                &call_id,
                                args_val.to_json_string().len(),
                                opts.limits,
                            )?;
                            let fc = json_obj([
                                ("id", JsonValue::from(call_id.as_str())),
                                ("name", JsonValue::from(wire_name.as_str())),
                                ("args", args_val),
                            ]);
                            let mut part = json_obj([("functionCall", JsonValue::Object(fc))]);
                            if let Some(sig) = tc
                                .provider_metadata
                                .as_ref()
                                .and_then(|m| m.google.as_ref())
                                .and_then(|g| g.thought_signature.as_deref())
                                .or_else(|| tc.thought_signature.as_ref().and_then(|o| o.as_str()))
                                && !sig.is_empty()
                            {
                                part.set("thoughtSignature", JsonValue::from(sig));
                            }
                            calls.push((call_id, wire_name));
                            parts.push(JsonValue::Object(part));
                        }
                    }
                }
                if !parts.is_empty() {
                    contents.push(JsonValue::Object(json_obj([
                        ("role", JsonValue::from("model")),
                        ("parts", JsonValue::Array(parts)),
                    ])));
                }
                if !calls.is_empty() {
                    i = append_tool_response_batch(
                        req,
                        i,
                        &calls,
                        opts.nest_tool_result_images,
                        &mut features,
                        &mut contents,
                    );
                    continue;
                }
            }
            Message::ToolResult {
                tool_call_id,
                tool_name,
                content,
                ..
            } => {
                let parts = gemini_orphan_parts(tool_call_id, tool_name, content, &mut features);
                contents.push(JsonValue::Object(json_obj([
                    ("role", JsonValue::from("user")),
                    ("parts", JsonValue::Array(parts)),
                ])));
            }
        }
        i += 1;
    }

    body.set("contents", JsonValue::Array(contents));

    if !req.context.tools.is_empty() {
        features.insert(ProtocolFeature::RequestTools);
        let decls: Vec<JsonValue> = req
            .context
            .tools
            .iter()
            .map(|t| {
                let wire_name = namespaced_tool_name(t.namespace.as_deref(), &t.name);
                let mut d = json_obj([
                    ("name", JsonValue::from(wire_name)),
                    ("parameters", JsonValue::Object(t.parameters.clone())),
                ]);
                if !t.description.is_empty() {
                    d.set("description", JsonValue::from(t.description.as_str()));
                }
                JsonValue::Object(d)
            })
            .collect();
        body.set(
            "tools",
            JsonValue::Array(vec![JsonValue::Object(json_obj([(
                "functionDeclarations",
                JsonValue::Array(decls),
            )]))]),
        );

        if let Some(tc) = &req.options.tool_choice {
            body.set(
                "toolConfig",
                encode_gemini_tool_config(tc, opts.validated_tool_calling),
            );
        } else if opts.validated_tool_calling {
            body.set(
                "toolConfig",
                JsonValue::Object(json_obj([(
                    "functionCallingConfig",
                    JsonValue::Object(json_obj([("mode", JsonValue::from("VALIDATED"))])),
                )])),
            );
        }
    }

    let gen_cfg = encode_gemini_generation_config(req, opts, &mut features)?;
    if !gen_cfg.is_empty() {
        body.set("generationConfig", JsonValue::Object(gen_cfg));
    }

    if let Some(sid) = opts.session_id.as_deref().filter(|s| !s.is_empty()) {
        body.set("sessionId", JsonValue::from(sid));
    }

    let doc = JsonDoc::from_value(JsonValue::Object(body));
    check_turn_bytes(&doc, opts.limits)?;
    let loss = build_loss_report(Wire::Responses, UpstreamWire::Other, &features, Vec::new());
    Ok(EncodedWireRequest { doc, loss })
}

fn append_tool_response_batch(
    req: &ParsedRequest,
    assistant_idx: usize,
    calls: &[(String, String)],
    nest_images: bool,
    features: &mut BTreeSet<ProtocolFeature>,
    contents: &mut Vec<JsonValue>,
) -> usize {
    let call_ids: BTreeSet<&str> = calls.iter().map(|(id, _)| id.as_str()).collect();
    let mut results_by_id: BTreeMap<&str, (&MessageContent, bool)> = BTreeMap::new();
    let mut orphans: Vec<(&str, &str, &MessageContent)> = Vec::new();
    let mut j = assistant_idx + 1;
    while j < req.context.messages.len() {
        if let Message::ToolResult {
            tool_call_id,
            tool_name,
            content,
            is_error,
            ..
        } = &req.context.messages[j]
        {
            if call_ids.contains(tool_call_id.as_str())
                && !results_by_id.contains_key(tool_call_id.as_str())
            {
                results_by_id.insert(tool_call_id.as_str(), (content, *is_error));
            } else {
                orphans.push((tool_call_id.as_str(), tool_name.as_str(), content));
            }
            j += 1;
        } else {
            break;
        }
    }
    let mut response_parts: Vec<JsonValue> = Vec::new();
    for (call_id, wire_name) in calls {
        if let Some((res_content, is_error)) = results_by_id.get(call_id.as_str()) {
            let text = gemini_tool_result_text(res_content);
            let resp_obj = if *is_error {
                json_obj([("error", JsonValue::from(text))])
            } else {
                json_obj([("result", JsonValue::from(text))])
            };
            let images = gemini_tool_result_images(res_content, features);
            let mut fr = json_obj([
                ("name", JsonValue::from(wire_name.as_str())),
                ("response", JsonValue::Object(resp_obj)),
                ("id", JsonValue::from(call_id.as_str())),
            ]);
            if nest_images && !images.is_empty() {
                fr.set("parts", JsonValue::Array(images));
                response_parts.push(JsonValue::Object(json_obj([(
                    "functionResponse",
                    JsonValue::Object(fr),
                )])));
            } else {
                response_parts.push(JsonValue::Object(json_obj([(
                    "functionResponse",
                    JsonValue::Object(fr),
                )])));
                response_parts.extend(images);
            }
        } else {
            response_parts.push(JsonValue::Object(json_obj([(
                "functionResponse",
                JsonValue::Object(json_obj([
                    ("name", JsonValue::from(wire_name.as_str())),
                    (
                        "response",
                        JsonValue::Object(json_obj([(
                            "result",
                            JsonValue::from(GEMINI_MISSING_TOOL_RESULT),
                        )])),
                    ),
                    ("id", JsonValue::from(call_id.as_str())),
                ])),
            )])));
        }
    }
    contents.push(JsonValue::Object(json_obj([
        ("role", JsonValue::from("user")),
        ("parts", JsonValue::Array(response_parts)),
    ])));
    if !orphans.is_empty() {
        let orphan_parts: Vec<JsonValue> = orphans
            .into_iter()
            .flat_map(|(cid, name, content)| gemini_orphan_parts(cid, name, content, features))
            .collect();
        contents.push(JsonValue::Object(json_obj([
            ("role", JsonValue::from("user")),
            ("parts", JsonValue::Array(orphan_parts)),
        ])));
    }
    j
}

fn encode_gemini_user_parts(
    content: &MessageContent,
    features: &mut BTreeSet<ProtocolFeature>,
) -> Vec<JsonValue> {
    match content {
        MessageContent::Text(s) => vec![JsonValue::Object(json_obj([(
            "text",
            JsonValue::from(if s.is_empty() {
                GEMINI_EMPTY_PLACEHOLDER
            } else {
                s.as_str()
            }),
        )]))],
        MessageContent::Parts(parts) => {
            let mut out = Vec::new();
            for p in parts {
                match p {
                    ContentPart::Text { text } => {
                        if !text.is_empty() {
                            out.push(JsonValue::Object(json_obj([(
                                "text",
                                JsonValue::from(text.as_str()),
                            )])));
                        }
                    }
                    ContentPart::Image { image_url, .. } => {
                        features.insert(ProtocolFeature::RequestImages);
                        if let Some((mime, data)) = parse_data_url(image_url) {
                            out.push(JsonValue::Object(json_obj([(
                                "inline_data",
                                JsonValue::Object(json_obj([
                                    ("mime_type", JsonValue::from(mime)),
                                    ("data", JsonValue::from(data)),
                                ])),
                            )])));
                        } else {
                            out.push(JsonValue::Object(json_obj([(
                                "text",
                                JsonValue::from(format!("[image: {image_url}]")),
                            )])));
                        }
                    }
                    ContentPart::Video {
                        video_url,
                        processing,
                    } => {
                        let mut part = if let Some((mime, data)) = parse_data_url(video_url) {
                            json_obj([(
                                "inline_data",
                                JsonValue::Object(json_obj([
                                    ("mime_type", JsonValue::from(mime)),
                                    ("data", JsonValue::from(data)),
                                ])),
                            )])
                        } else {
                            json_obj([(
                                "file_data",
                                JsonValue::Object(json_obj([(
                                    "file_uri",
                                    JsonValue::from(video_url.as_str()),
                                )])),
                            )])
                        };
                        if let Some(proc_mode) = processing {
                            part.set(
                                "media_processing",
                                JsonValue::from(proc_mode.to_ascii_uppercase()),
                            );
                        }
                        out.push(JsonValue::Object(part));
                    }
                    ContentPart::Document {
                        media_type, data, ..
                    } => {
                        features.insert(ProtocolFeature::RequestDocuments);
                        out.push(JsonValue::Object(json_obj([(
                            "inline_data",
                            JsonValue::Object(json_obj([
                                ("mime_type", JsonValue::from(media_type.as_str())),
                                ("data", JsonValue::from(data.as_str())),
                            ])),
                        )])));
                    }
                    ContentPart::Audio { data, format, .. } => {
                        features.insert(ProtocolFeature::RequestAudio);
                        let mime = match format {
                            AudioFormat::Mp3 => "audio/mp3",
                            AudioFormat::Wav => "audio/wav",
                        };
                        out.push(JsonValue::Object(json_obj([(
                            "inline_data",
                            JsonValue::Object(json_obj([
                                ("mime_type", JsonValue::from(mime)),
                                ("data", JsonValue::from(data.as_str())),
                            ])),
                        )])));
                    }
                }
            }
            if out.is_empty() {
                out.push(JsonValue::Object(json_obj([(
                    "text",
                    JsonValue::from(GEMINI_EMPTY_PLACEHOLDER),
                )])));
            }
            out
        }
    }
}

fn gemini_tool_result_text(content: &MessageContent) -> String {
    match content {
        MessageContent::Text(s) => {
            if s.is_empty() {
                GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER.to_owned()
            } else {
                s.clone()
            }
        }
        MessageContent::Parts(parts) => {
            let mut texts = Vec::new();
            for p in parts {
                match p {
                    ContentPart::Text { text } if !text.is_empty() => texts.push(text.as_str()),
                    ContentPart::Document { text, .. } | ContentPart::Audio { text, .. } => {
                        texts.push(text.as_str())
                    }
                    _ => {}
                }
            }
            if texts.is_empty() {
                GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER.to_owned()
            } else {
                texts.join("\n")
            }
        }
    }
}

fn gemini_tool_result_images(
    content: &MessageContent,
    features: &mut BTreeSet<ProtocolFeature>,
) -> Vec<JsonValue> {
    let MessageContent::Parts(parts) = content else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for p in parts {
        if let ContentPart::Image { image_url, .. } = p
            && let Some((mime, data)) = parse_data_url(image_url)
        {
            features.insert(ProtocolFeature::RequestImages);
            out.push(JsonValue::Object(json_obj([(
                "inline_data",
                JsonValue::Object(json_obj([
                    ("mime_type", JsonValue::from(mime)),
                    ("data", JsonValue::from(data)),
                ])),
            )])));
        }
    }
    out
}

fn gemini_orphan_parts(
    call_id: &str,
    tool_name: &str,
    content: &MessageContent,
    features: &mut BTreeSet<ProtocolFeature>,
) -> Vec<JsonValue> {
    let label = if tool_name.is_empty() {
        call_id.to_owned()
    } else {
        format!("{tool_name} ({call_id})")
    };
    let mut parts = vec![JsonValue::Object(json_obj([(
        "text",
        JsonValue::from(format!(
            "[tool_result without adjacent tool_use: {label}]\n{}",
            gemini_tool_result_text(content)
        )),
    )]))];
    parts.extend(gemini_tool_result_images(content, features));
    parts
}

fn encode_gemini_tool_config(choice: &ToolChoice, validated: bool) -> JsonValue {
    let mut fcc = JsonObject::new();
    match choice {
        ToolChoice::Auto => {
            fcc.set(
                "mode",
                JsonValue::from(if validated { "VALIDATED" } else { "AUTO" }),
            );
        }
        ToolChoice::None => {
            fcc.set("mode", JsonValue::from("NONE"));
        }
        ToolChoice::Required => {
            fcc.set("mode", JsonValue::from("ANY"));
        }
        ToolChoice::Named { name, .. } => {
            fcc.set("mode", JsonValue::from("ANY"));
            fcc.set(
                "allowedFunctionNames",
                JsonValue::Array(vec![JsonValue::from(name.as_str())]),
            );
        }
        ToolChoice::AllowedTools {
            allowed_tools,
            mode,
            ..
        } => {
            let mode_str = match mode {
                AllowedToolsMode::Required => "ANY",
                AllowedToolsMode::Auto => {
                    if validated {
                        "VALIDATED"
                    } else {
                        "AUTO"
                    }
                }
            };
            fcc.set("mode", JsonValue::from(mode_str));
            if !allowed_tools.is_empty() {
                fcc.set(
                    "allowedFunctionNames",
                    JsonValue::Array(
                        allowed_tools
                            .iter()
                            .map(|n| JsonValue::from(n.as_str()))
                            .collect(),
                    ),
                );
            }
        }
    }
    JsonValue::Object(json_obj([(
        "functionCallingConfig",
        JsonValue::Object(fcc),
    )]))
}

fn encode_gemini_generation_config(
    req: &ParsedRequest,
    opts: &GeminiEncodeOptions,
    features: &mut BTreeSet<ProtocolFeature>,
) -> Result<JsonObject, CodecError> {
    let mut gc = JsonObject::new();
    if let Some(max) = req.options.max_output_tokens
        && max > 0
    {
        gc.set("maxOutputTokens", JsonValue::from(max));
    }
    if let Some(t) = req.options.temperature
        && t >= 0.0
    {
        gc.set("temperature", JsonValue::from(t.min(2.0)));
    }
    if let Some(p) = req.options.top_p
        && p >= 0.0
    {
        gc.set("topP", JsonValue::from(p.min(1.0)));
    }
    if !req.options.stop_sequences.is_empty() {
        let mut seen = BTreeSet::new();
        let mut stops = Vec::new();
        for s in &req.options.stop_sequences {
            if !s.is_empty() && seen.insert(s.as_str()) && stops.len() < 5 {
                stops.push(JsonValue::from(s.as_str()));
            }
        }
        if !stops.is_empty() {
            gc.set("stopSequences", JsonValue::Array(stops));
        }
    }

    let thinking_level =
        req.options
            .reasoning
            .as_deref()
            .and_then(|raw| match raw.to_ascii_lowercase().as_str() {
                "minimal" => Some("minimal"),
                "low" => Some("low"),
                "medium" => Some("medium"),
                "high" => Some("high"),
                "xhigh" => Some("xhigh"),
                "max" | "ultra" => Some("high"),
                _ => None,
            });
    let include_thoughts = opts.include_thoughts && !req.options.hide_thinking_summary;
    if thinking_level.is_some() || include_thoughts {
        features.insert(ProtocolFeature::RequestReasoning);
        let mut tc = JsonObject::new();
        if let Some(level) = thinking_level {
            tc.set("thinkingLevel", JsonValue::from(level));
        }
        if include_thoughts {
            tc.set("includeThoughts", JsonValue::Bool(true));
        }
        gc.set("thinkingConfig", JsonValue::Object(tc));
    }

    if let Some(tf) = &req.options.text_format {
        features.insert(ProtocolFeature::RequestResponseFormat);
        if tf.format_type == TextFormatType::JsonSchema && tf.schema.is_none() {
            return Err(CodecError::invalid_request(
                "google structured output requires text.format.schema for type json_schema",
            ));
        }
        gc.set("responseMimeType", JsonValue::from("application/json"));
        if tf.format_type == TextFormatType::JsonSchema
            && let Some(schema) = &tf.schema
        {
            gc.set("responseJsonSchema", JsonValue::Object(schema.clone()));
        }
    }

    Ok(gc)
}
