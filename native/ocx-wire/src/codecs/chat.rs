mod decode;
mod encode;
mod settings;
pub mod stream;

use std::collections::{BTreeMap, BTreeSet};

use crate::codecs::common::{
    CodecError, CodecLimits, IdGenerator, ProjectedResponses, build_loss_report,
    check_tool_args_bytes, check_turn_bytes, json_obj, obj_arr, obj_bool, obj_map,
    obj_non_empty_str, obj_str, preserve_or_generate_id, scan_chat_features,
};
use crate::ir::{UpstreamWire, Wire};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub use decode::{chat_usage_json, decode_chat_json, decode_chat_sse, usage_from_chat};
pub use encode::{ChatEncodeOptions, encode_chat_request};
use settings::{apply_chat_settings, project_legacy_functions, project_tools};
pub use stream::{ChatFoldedOutcome, ChatStreamEncodeOptions, encode_chat_sse, fold_chat_json};

const ANTHROPIC_REASONING_DETAIL_FORMAT: &str = "anthropic-claude-v1";
const OCX_REASONING_PREFIX: &str = "ocxr1:";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ChatProjectionOptions {
    pub accept_anthropic_reasoning_signatures: bool,
    pub allow_inline_audio: bool,
    pub limits: CodecLimits,
}

#[derive(Default)]
struct ChatProjectState {
    system_parts: Vec<String>,
    input: Vec<JsonValue>,
    known_name_by_call_id: BTreeMap<String, String>,
    legacy_awaiting: Vec<(String, String)>,
    legacy_seq: u32,
    awaiting_tool_result: BTreeSet<String>,
    held_instructions: Vec<String>,
}

impl ChatProjectState {
    fn flush_held(&mut self) {
        if self.held_instructions.is_empty() {
            return;
        }
        let joined = self.held_instructions.join("\n\n");
        self.held_instructions.clear();
        self.input.push(developer_instruction_item(&joined));
    }

    fn project_message(
        &mut self,
        msg: &JsonObject,
        ids: &mut dyn IdGenerator,
        opts: &ChatProjectionOptions,
    ) -> Result<(), CodecError> {
        match obj_str(msg, "role").unwrap_or("") {
            "system" | "developer" => self.project_system_or_developer(msg),
            "user" => self.project_user(msg, opts),
            "assistant" => self.project_assistant(msg, ids, opts),
            "function" => self.project_legacy_function_result(msg),
            "tool" => self.project_tool_result(msg),
            _ => Ok(()),
        }
    }

    fn project_system_or_developer(&mut self, msg: &JsonObject) -> Result<(), CodecError> {
        let text = content_to_text(msg.get("content")).trim().to_owned();
        if text.is_empty() {
            return Ok(());
        }
        if self.input.is_empty() {
            self.system_parts.push(text);
        } else if !self.awaiting_tool_result.is_empty() {
            self.held_instructions.push(text);
        } else {
            self.input.push(developer_instruction_item(&text));
        }
        Ok(())
    }

    fn project_user(
        &mut self,
        msg: &JsonObject,
        opts: &ChatProjectionOptions,
    ) -> Result<(), CodecError> {
        self.flush_held();
        self.awaiting_tool_result.clear();
        self.legacy_awaiting.clear();
        let blocks = user_content_to_blocks(msg.get("content"), opts.allow_inline_audio)?;
        if !blocks.is_empty() {
            self.input.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("message")),
                ("role", JsonValue::from("user")),
                ("content", JsonValue::Array(blocks)),
            ])));
        }
        Ok(())
    }

    fn project_assistant(
        &mut self,
        msg: &JsonObject,
        ids: &mut dyn IdGenerator,
        opts: &ChatProjectionOptions,
    ) -> Result<(), CodecError> {
        self.flush_held();
        self.awaiting_tool_result.clear();
        self.legacy_awaiting.clear();

        if opts.accept_anthropic_reasoning_signatures
            && let Some(signed_items) = signed_reasoning_input_items(msg.get("reasoning_details"))
        {
            self.input.extend(signed_items);
        } else if let Some(reasoning_text) = assistant_reasoning_text(msg) {
            self.input.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("reasoning")),
                (
                    "summary",
                    JsonValue::Array(vec![JsonValue::Object(json_obj([
                        ("type", JsonValue::from("summary_text")),
                        ("text", JsonValue::from(reasoning_text.as_str())),
                    ]))]),
                ),
                (
                    "content",
                    JsonValue::Array(vec![JsonValue::Object(json_obj([
                        ("type", JsonValue::from("reasoning_text")),
                        ("text", JsonValue::from(reasoning_text.as_str())),
                    ]))]),
                ),
            ])));
        }

        let blocks = assistant_content_to_blocks(msg.get("content"));
        if !blocks.is_empty() {
            self.input.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("message")),
                ("role", JsonValue::from("assistant")),
                ("content", JsonValue::Array(blocks)),
            ])));
        }
        if let Some(tool_calls) = obj_arr(msg, "tool_calls") {
            project_tool_calls(
                tool_calls,
                ids,
                opts.limits,
                &mut self.input,
                &mut self.known_name_by_call_id,
                &mut self.awaiting_tool_result,
            )?;
        }
        if let Some(fn_call) = msg.get("function_call")
            && !fn_call.is_null()
        {
            self.project_legacy_function_call(fn_call, opts.limits)?;
        }
        Ok(())
    }

    fn project_legacy_function_call(
        &mut self,
        fn_call: &JsonValue,
        limits: CodecLimits,
    ) -> Result<(), CodecError> {
        let Some(fc_obj) = fn_call.as_object() else {
            return Err(CodecError::invalid_request(
                "assistant function_call requires a name",
            ));
        };
        let name = obj_non_empty_str(fc_obj, "name").ok_or_else(|| {
            CodecError::invalid_request("assistant function_call requires a name")
        })?;
        let args = serialize_arguments(fc_obj.get("arguments"));
        self.legacy_seq += 1;
        let call_id = format!("call_legacy_{:04}", self.legacy_seq);
        check_tool_args_bytes(&call_id, args.len(), limits)?;
        self.known_name_by_call_id
            .insert(call_id.clone(), name.to_owned());
        self.awaiting_tool_result.insert(call_id.clone());
        self.legacy_awaiting
            .push((call_id.clone(), name.to_owned()));
        self.input.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("function_call")),
            ("call_id", JsonValue::from(call_id)),
            ("name", JsonValue::from(name)),
            ("arguments", JsonValue::from(args)),
        ])));
        Ok(())
    }

    fn project_legacy_function_result(&mut self, msg: &JsonObject) -> Result<(), CodecError> {
        if obj_arr(msg, "content").is_some_and(|arr| {
            arr.iter()
                .any(|p| p.as_object().and_then(chat_image_url).is_some())
        }) {
            return Err(CodecError::invalid_request(
                "Legacy function-result image translation is not implemented. Use tool_calls and role:tool with tool_call_id.",
            ));
        }
        let name = obj_non_empty_str(msg, "name")
            .ok_or_else(|| CodecError::invalid_request("function messages require a name"))?;
        let pos = self
            .legacy_awaiting
            .iter()
            .position(|(_, n)| n == name)
            .ok_or_else(|| {
                CodecError::invalid_request(format!(
                    "function result has no pending call named {name}"
                ))
            })?;
        let (call_id, _) = self.legacy_awaiting.remove(pos);
        let output = content_to_text(msg.get("content"));
        self.input.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("function_call_output")),
            ("call_id", JsonValue::from(call_id.as_str())),
            ("output", JsonValue::from(output)),
        ])));
        self.awaiting_tool_result.remove(&call_id);
        if self.awaiting_tool_result.is_empty() {
            self.flush_held();
        }
        Ok(())
    }

    fn project_tool_result(&mut self, msg: &JsonObject) -> Result<(), CodecError> {
        let call_id = obj_non_empty_str(msg, "tool_call_id")
            .or_else(|| obj_non_empty_str(msg, "tool_use_id"))
            .ok_or_else(|| CodecError::invalid_request("tool messages require tool_call_id"))?;
        let blocks = user_content_to_blocks(msg.get("content"), false)?;
        let has_image = blocks
            .iter()
            .any(|b| b.as_object().and_then(|o| obj_str(o, "type")) == Some("input_image"));
        let output = if has_image {
            let filtered: Vec<JsonValue> = blocks
                .into_iter()
                .filter(|b| {
                    matches!(
                        b.as_object().and_then(|o| obj_str(o, "type")),
                        Some("input_text" | "input_image")
                    )
                })
                .collect();
            JsonValue::Array(filtered)
        } else {
            JsonValue::from(content_to_text(msg.get("content")))
        };
        self.input.push(JsonValue::Object(json_obj([
            ("type", JsonValue::from("function_call_output")),
            ("call_id", JsonValue::from(call_id)),
            ("output", output),
        ])));
        self.awaiting_tool_result.remove(call_id);
        if self.awaiting_tool_result.is_empty() {
            self.flush_held();
        }
        Ok(())
    }
}

pub fn project_chat_to_responses(
    doc: &JsonDoc,
    ids: &mut dyn IdGenerator,
    opts: &ChatProjectionOptions,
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

    let mut state = ChatProjectState::default();
    for raw_msg in messages {
        if let Some(msg) = raw_msg.as_object() {
            state.project_message(msg, ids, opts)?;
        }
    }
    state.flush_held();

    if state.input.is_empty() && state.system_parts.is_empty() {
        return Err(CodecError::invalid_request(
            "messages must include at least one user/assistant/tool turn",
        ));
    }

    let mut body = json_obj([
        ("model", JsonValue::from(model)),
        ("input", JsonValue::Array(state.input)),
        (
            "stream",
            JsonValue::Bool(obj_bool(root, "stream").unwrap_or(false)),
        ),
        ("store", JsonValue::Bool(false)),
    ]);
    if !state.system_parts.is_empty() {
        body.set(
            "instructions",
            JsonValue::from(state.system_parts.join("\n\n")),
        );
    }

    let mut tools_out = project_tools(obj_arr(root, "tools"));
    if let Some(legacy_fns) = root.get("functions") {
        tools_out.extend(project_legacy_functions(legacy_fns)?);
    }
    if !tools_out.is_empty() {
        body.set("tools", JsonValue::Array(tools_out));
    }
    apply_chat_settings(root, &mut body)?;

    let projected_doc = JsonDoc::from_value(JsonValue::Object(body));
    check_turn_bytes(&projected_doc, opts.limits)?;
    let features = scan_chat_features(root);
    let loss = build_loss_report(Wire::Chat, UpstreamWire::Responses, &features, Vec::new());

    Ok(ProjectedResponses {
        doc: projected_doc,
        loss,
    })
}

fn developer_instruction_item(text: &str) -> JsonValue {
    JsonValue::Object(json_obj([
        ("type", JsonValue::from("message")),
        ("role", JsonValue::from("developer")),
        (
            "content",
            JsonValue::Array(vec![JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_text")),
                ("text", JsonValue::from(text)),
            ]))]),
        ),
    ]))
}

fn is_likely_anthropic_thinking_signature(sig: &str) -> bool {
    if sig.len() < 16 {
        return false;
    }
    let lower = sig.to_ascii_lowercase();
    for prefix in [
        "fc",
        "call",
        "msg",
        "rs",
        "resp",
        "reasoning",
        "item",
        "ws",
        "tool",
        "func",
        "function",
    ] {
        if let Some(rest) = lower.strip_prefix(prefix)
            && (rest.starts_with('-') || rest.starts_with('_'))
        {
            return false;
        }
    }
    sig.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'_' | b'=' | b'-'))
}

fn encode_base64_std(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn encode_reasoning_envelope(sig: Option<&str>, red: &[String]) -> String {
    let mut env = JsonObject::new();
    if let Some(s) = sig {
        env.set("sig", JsonValue::from(s));
    }
    if !red.is_empty() {
        env.set(
            "red",
            JsonValue::Array(red.iter().map(|d| JsonValue::from(d.as_str())).collect()),
        );
    }
    let json = JsonValue::Object(env).to_json_string();
    format!(
        "{OCX_REASONING_PREFIX}{}",
        encode_base64_std(json.as_bytes())
    )
}

fn reasoning_input_item(text: &str, sig: Option<&str>, red: &[String]) -> JsonValue {
    let mut item = json_obj([
        ("type", JsonValue::from("reasoning")),
        (
            "summary",
            if text.is_empty() {
                JsonValue::Array(Vec::new())
            } else {
                JsonValue::Array(vec![JsonValue::Object(json_obj([
                    ("type", JsonValue::from("summary_text")),
                    ("text", JsonValue::from(text)),
                ]))])
            },
        ),
    ]);
    if !text.is_empty() {
        item.set(
            "content",
            JsonValue::Array(vec![JsonValue::Object(json_obj([
                ("type", JsonValue::from("reasoning_text")),
                ("text", JsonValue::from(text)),
            ]))]),
        );
    }
    item.set(
        "encrypted_content",
        JsonValue::from(encode_reasoning_envelope(sig, red)),
    );
    JsonValue::Object(item)
}

fn signed_reasoning_input_items(val: Option<&JsonValue>) -> Option<Vec<JsonValue>> {
    let details = val?.as_array()?;
    if details.is_empty() {
        return None;
    }
    let mut items = Vec::new();
    let mut redacted: Vec<String> = Vec::new();
    for raw in details {
        let obj = raw.as_object()?;
        match obj_str(obj, "type") {
            Some("reasoning.encrypted") => {
                if obj_str(obj, "format") != Some(ANTHROPIC_REASONING_DETAIL_FORMAT) {
                    return None;
                }
                let data = obj_non_empty_str(obj, "data")?;
                redacted.push(data.to_owned());
            }
            Some("reasoning.text") => {
                if let Some(fmt) = obj.get("format")
                    && fmt.as_str() != Some(ANTHROPIC_REASONING_DETAIL_FORMAT)
                {
                    return None;
                }
                let text = obj_str(obj, "text")?;
                let sig = obj_str(obj, "signature")?;
                if !is_likely_anthropic_thinking_signature(sig) {
                    return None;
                }
                items.push(reasoning_input_item(text, Some(sig), &redacted));
                redacted.clear();
            }
            _ => return None,
        }
    }
    if !redacted.is_empty() {
        items.push(reasoning_input_item("", None, &redacted));
    }
    Some(items)
}

fn content_to_text(val: Option<&JsonValue>) -> String {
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
        if let Some(s) = raw.as_str() {
            parts.push(s);
        } else if let Some(obj) = raw.as_object()
            && matches!(
                obj_str(obj, "type"),
                Some("text" | "input_text" | "output_text")
            )
            && let Some(t) = obj_str(obj, "text")
        {
            parts.push(t);
        }
    }
    parts.join("\n")
}

fn chat_image_url(part: &JsonObject) -> Option<(String, Option<String>)> {
    match obj_str(part, "type") {
        Some("image_url") => {
            if let Some(url) = obj_non_empty_str(part, "image_url") {
                return Some((
                    url.to_owned(),
                    obj_non_empty_str(part, "detail").map(str::to_owned),
                ));
            }
            let inner = obj_map(part, "image_url")?;
            Some((
                obj_non_empty_str(inner, "url")?.to_owned(),
                obj_non_empty_str(inner, "detail").map(str::to_owned),
            ))
        }
        Some("input_image") => Some((
            obj_non_empty_str(part, "image_url")?.to_owned(),
            obj_non_empty_str(part, "detail").map(str::to_owned),
        )),
        _ => None,
    }
}

fn user_content_to_blocks(
    val: Option<&JsonValue>,
    allow_inline_audio: bool,
) -> Result<Vec<JsonValue>, CodecError> {
    let Some(val) = val else {
        return Ok(Vec::new());
    };
    if let Some(s) = val.as_str() {
        return Ok(if s.is_empty() {
            Vec::new()
        } else {
            vec![JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_text")),
                ("text", JsonValue::from(s)),
            ]))]
        });
    }
    let Some(arr) = val.as_array() else {
        return Ok(Vec::new());
    };
    let mut blocks = Vec::new();
    for raw in arr {
        if let Some(s) = raw.as_str() {
            if !s.is_empty() {
                blocks.push(JsonValue::Object(json_obj([
                    ("type", JsonValue::from("input_text")),
                    ("text", JsonValue::from(s)),
                ])));
            }
            continue;
        }
        let Some(p) = raw.as_object() else {
            continue;
        };
        if let Some(block) = project_user_content_part(p, allow_inline_audio)? {
            blocks.push(block);
        }
    }
    Ok(blocks)
}

fn project_user_content_part(
    p: &JsonObject,
    allow_inline_audio: bool,
) -> Result<Option<JsonValue>, CodecError> {
    if matches!(
        obj_str(p, "type"),
        Some("text" | "input_text" | "output_text")
    ) && let Some(t) = obj_str(p, "text")
    {
        return Ok(Some(JsonValue::Object(json_obj([
            ("type", JsonValue::from("input_text")),
            ("text", JsonValue::from(t)),
        ]))));
    }
    if let Some((url, detail)) = chat_image_url(p) {
        let mut img = json_obj([
            ("type", JsonValue::from("input_image")),
            ("image_url", JsonValue::from(url)),
        ]);
        if let Some(d) = detail.as_deref()
            && matches!(d, "auto" | "low" | "high")
        {
            img.set("detail", JsonValue::from(d));
        }
        return Ok(Some(JsonValue::Object(img)));
    }
    if obj_str(p, "type") == Some("video_url") {
        let (url, proc_mode) = if let Some(u) = obj_non_empty_str(p, "video_url") {
            (Some(u), None)
        } else if let Some(vo) = obj_map(p, "video_url") {
            (
                obj_non_empty_str(vo, "url"),
                obj_non_empty_str(vo, "processing"),
            )
        } else {
            (None, None)
        };
        if let Some(url) = url {
            let mut v = json_obj([
                ("type", JsonValue::from("input_video")),
                ("video_url", JsonValue::from(url)),
            ]);
            if let Some(mode) = proc_mode {
                v.set("processing", JsonValue::from(mode));
            }
            return Ok(Some(JsonValue::Object(v)));
        }
    }
    if matches!(obj_str(p, "type"), Some("file" | "input_file")) {
        let inner = obj_map(p, "file").unwrap_or(p);
        if let Some(data) = obj_non_empty_str(inner, "file_data") {
            let mut f = json_obj([
                ("type", JsonValue::from("input_file")),
                ("file_data", JsonValue::from(data)),
            ]);
            if let Some(name) = obj_non_empty_str(inner, "filename") {
                f.set("filename", JsonValue::from(name));
            }
            return Ok(Some(JsonValue::Object(f)));
        }
    }
    if obj_str(p, "type") == Some("input_audio") {
        if !allow_inline_audio {
            return Err(CodecError::unsupported_modality(
                "Chat Completions audio input is not enabled for this route",
            ));
        }
        if let Some(audio) = obj_map(p, "input_audio")
            && let Some(data) = obj_non_empty_str(audio, "data")
            && let Some(fmt) = obj_non_empty_str(audio, "format")
        {
            let mime = if fmt == "mp3" {
                "audio/mpeg"
            } else {
                "audio/wav"
            };
            return Ok(Some(JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_audio")),
                (
                    "audio_url",
                    JsonValue::from(format!("data:{mime};base64,{data}")),
                ),
                ("format", JsonValue::from(fmt)),
            ]))));
        }
    }
    Ok(None)
}

fn assistant_reasoning_text(msg: &JsonObject) -> Option<String> {
    if let Some(rc) = obj_non_empty_str(msg, "reasoning_content") {
        return Some(rc.to_owned());
    }
    if let Some(details) = obj_arr(msg, "reasoning_details") {
        let mut combined = String::new();
        for item in details {
            if let Some(o) = item.as_object()
                && let Some(t) = obj_non_empty_str(o, "text")
            {
                combined.push_str(t);
            }
        }
        if !combined.is_empty() {
            return Some(combined);
        }
    }
    None
}

fn assistant_content_to_blocks(val: Option<&JsonValue>) -> Vec<JsonValue> {
    let Some(val) = val else {
        return Vec::new();
    };
    if let Some(s) = val.as_str() {
        return if s.is_empty() {
            Vec::new()
        } else {
            vec![JsonValue::Object(json_obj([
                ("type", JsonValue::from("output_text")),
                ("text", JsonValue::from(s)),
            ]))]
        };
    }
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw in arr {
        if let Some(s) = raw.as_str() {
            if !s.is_empty() {
                out.push(JsonValue::Object(json_obj([
                    ("type", JsonValue::from("output_text")),
                    ("text", JsonValue::from(s)),
                ])));
            }
        } else if let Some(o) = raw.as_object()
            && matches!(obj_str(o, "type"), Some("text" | "output_text"))
            && let Some(t) = obj_str(o, "text")
        {
            out.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("output_text")),
                ("text", JsonValue::from(t)),
            ])));
        }
    }
    out
}

fn serialize_arguments(val: Option<&JsonValue>) -> String {
    match val {
        Some(JsonValue::String(s)) => s.as_str().unwrap_or("{}").to_owned(),
        Some(other) if !other.is_null() => other.to_json_string(),
        _ => "{}".to_owned(),
    }
}

fn project_tool_calls(
    tool_calls: &[JsonValue],
    ids: &mut dyn IdGenerator,
    limits: CodecLimits,
    input: &mut Vec<JsonValue>,
    known_name_by_call_id: &mut BTreeMap<String, String>,
    awaiting_tool_result: &mut BTreeSet<String>,
) -> Result<(), CodecError> {
    for raw in tool_calls {
        let Some(tc) = raw.as_object() else {
            continue;
        };
        let fn_obj = obj_map(tc, "function");
        let received_id = obj_non_empty_str(tc, "id").or_else(|| obj_non_empty_str(tc, "call_id"));
        let call_id = preserve_or_generate_id(received_id, "call_", ids);
        let name = fn_obj
            .and_then(|f| obj_non_empty_str(f, "name"))
            .or_else(|| obj_non_empty_str(tc, "name"))
            .map(str::to_owned)
            .or_else(|| known_name_by_call_id.get(&call_id).cloned())
            .ok_or_else(|| {
                CodecError::invalid_request("tool_calls entries require function.name")
            })?;
        let args = serialize_arguments(
            fn_obj
                .and_then(|f| f.get("arguments"))
                .or_else(|| tc.get("arguments")),
        );
        check_tool_args_bytes(&call_id, args.len(), limits)?;
        known_name_by_call_id.insert(call_id.clone(), name.clone());
        awaiting_tool_result.insert(call_id.clone());

        let mut item = json_obj([
            ("type", JsonValue::from("function_call")),
            ("call_id", JsonValue::from(call_id)),
            ("name", JsonValue::from(name)),
            ("arguments", JsonValue::from(args)),
        ]);
        if let Some(sig) = obj_map(tc, "extra_content")
            .and_then(|e| obj_map(e, "google"))
            .and_then(|g| obj_non_empty_str(g, "thought_signature"))
        {
            item.set(
                "extra_content",
                JsonValue::Object(json_obj([(
                    "google",
                    JsonValue::Object(json_obj([("thought_signature", JsonValue::from(sig))])),
                )])),
            );
        }
        input.push(JsonValue::Object(item));
    }
    Ok(())
}
