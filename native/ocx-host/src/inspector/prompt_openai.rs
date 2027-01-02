//! OpenAI Responses, OpenAI Chat, and Google Gemini prompt parsers.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use super::parser::{build_tools_block, prompt_hash, safe_json_pretty, text_block};
use super::{PromptBlock, PromptBlockKind, PromptBlockSection, WireFormat};

pub(crate) fn parse_responses_body(
    body: &Map<String, Value>,
    model_id: Option<&str>,
    redact: bool,
) -> Vec<PromptBlock> {
    let mut blocks = Vec::new();
    if let Some(inst) = body
        .get("instructions")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let h = prompt_hash(&json!({ "section": "instructions", "text": inst }));
        blocks.push(text_block(
            PromptBlockSection::Instructions,
            0,
            PromptBlockKind::System,
            Some("system"),
            "Instructions",
            None,
            None,
            inst,
            model_id,
            redact,
            h.clone(),
            h,
            None,
            false,
        ));
    }
    if let Some(tools) = body.get("tools").and_then(Value::as_array)
        && let Some(b) = build_tools_block(tools, WireFormat::OpenaiResponses, model_id, redact)
    {
        blocks.push(b);
    }
    if let Some(input_str) = body
        .get("input")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let h = prompt_hash(&json!({ "input": input_str }));
        blocks.push(text_block(
            PromptBlockSection::Messages,
            0,
            PromptBlockKind::User,
            Some("user"),
            "User",
            None,
            None,
            input_str,
            model_id,
            redact,
            h.clone(),
            h,
            None,
            false,
        ));
    } else if let Some(items) = body.get("input").and_then(Value::as_array) {
        let mut call_names: HashMap<String, String> = HashMap::new();
        for (si, item) in items.iter().enumerate() {
            if let Some(s) = item.as_str() {
                let h = prompt_hash(item);
                blocks.push(text_block(
                    PromptBlockSection::Messages,
                    si,
                    PromptBlockKind::User,
                    Some("user"),
                    "User",
                    None,
                    None,
                    s,
                    model_id,
                    redact,
                    h.clone(),
                    h,
                    None,
                    false,
                ));
            } else if let Some(obj) = item.as_object() {
                blocks.push(parse_responses_item(
                    item,
                    obj,
                    si,
                    &mut call_names,
                    model_id,
                    redact,
                ));
            }
        }
    }
    blocks
}

fn parse_responses_item(
    item: &Value,
    obj: &Map<String, Value>,
    si: usize,
    call_names: &mut HashMap<String, String>,
    model_id: Option<&str>,
    redact: bool,
) -> PromptBlock {
    let itype = obj.get("type").and_then(Value::as_str).unwrap_or("message");
    let wh = prompt_hash(item);
    match itype {
        "function_call" | "custom_tool_call" => {
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let cid = obj
                .get("call_id")
                .or_else(|| obj.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(ref id) = cid {
                call_names.insert(id.clone(), name.clone());
            }
            let args_val = obj.get("arguments").or_else(|| obj.get("input"));
            let txt = args_val
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| safe_json_pretty(args_val.unwrap_or(&json!({})), redact));
            text_block(
                PromptBlockSection::Messages,
                si,
                PromptBlockKind::ToolCall,
                Some("assistant"),
                &format!("Tool Call: {name}"),
                Some(name),
                cid,
                &txt,
                model_id,
                redact,
                wh.clone(),
                wh,
                None,
                false,
            )
        }
        "function_call_output" | "custom_tool_call_output" => {
            let cid = obj
                .get("call_id")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let name = cid
                .as_ref()
                .and_then(|id| call_names.get(id))
                .cloned()
                .unwrap_or_else(|| "tool".to_owned());
            let txt = obj
                .get("output")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    safe_json_pretty(obj.get("output").unwrap_or(&Value::Null), redact)
                });
            text_block(
                PromptBlockSection::Messages,
                si,
                PromptBlockKind::ToolResult,
                Some("tool"),
                &format!("Tool Result: {name}"),
                Some(name),
                cid,
                &txt,
                model_id,
                redact,
                wh.clone(),
                wh,
                None,
                false,
            )
        }
        "reasoning" => {
            let summary = obj
                .get("summary")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|s| s.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n\n")
                })
                .unwrap_or_default();
            let txt = if summary.is_empty() {
                "[Reasoning item]".to_owned()
            } else {
                summary
            };
            text_block(
                PromptBlockSection::Messages,
                si,
                PromptBlockKind::Thinking,
                Some("assistant"),
                "Reasoning",
                None,
                None,
                &txt,
                model_id,
                redact,
                wh.clone(),
                wh,
                None,
                false,
            )
        }
        _ => {
            let role = obj.get("role").and_then(Value::as_str).unwrap_or("user");
            let (kind, label) = role_to_kind_label(role);
            let content = obj
                .get("content")
                .cloned()
                .unwrap_or(Value::String(String::new()));
            let txt = extract_openai_message_text(&content, redact);
            let ch = prompt_hash(&json!({ "type": "message", "role": role, "content": content }));
            text_block(
                PromptBlockSection::Messages,
                si,
                kind,
                Some(role),
                label,
                None,
                None,
                &txt,
                model_id,
                redact,
                ch,
                wh,
                None,
                false,
            )
        }
    }
}

pub(crate) fn parse_openai_chat_body(
    body: &Map<String, Value>,
    model_id: Option<&str>,
    redact: bool,
) -> Vec<PromptBlock> {
    let mut blocks = Vec::new();
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut split = 0usize;
    while split < messages.len()
        && matches!(
            messages[split].get("role").and_then(Value::as_str),
            Some("system" | "developer")
        )
    {
        push_chat_msg(
            &mut blocks,
            &messages[split],
            PromptBlockSection::System,
            split,
            model_id,
            redact,
        );
        split += 1;
    }
    if let Some(tools) = body.get("tools").and_then(Value::as_array)
        && let Some(b) = build_tools_block(tools, WireFormat::OpenaiChat, model_id, redact)
    {
        blocks.push(b);
    }
    for (idx, msg) in messages[split..].iter().enumerate() {
        push_chat_msg(
            &mut blocks,
            msg,
            PromptBlockSection::Messages,
            idx,
            model_id,
            redact,
        );
    }
    blocks
}

fn push_chat_msg(
    blocks: &mut Vec<PromptBlock>,
    msg: &Value,
    section: PromptBlockSection,
    si: usize,
    model_id: Option<&str>,
    redact: bool,
) {
    let Some(m) = msg.as_object() else { return };
    let role = m.get("role").and_then(Value::as_str).unwrap_or("user");
    let wh = prompt_hash(msg);
    if role == "assistant"
        && let Some(rc) = m
            .get("reasoning_content")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    {
        let h = prompt_hash(&json!({ "role": role, "reasoning_content": rc }));
        blocks.push(text_block(
            section,
            si,
            PromptBlockKind::Thinking,
            Some(role),
            "Thinking",
            None,
            None,
            rc,
            model_id,
            redact,
            h.clone(),
            h,
            None,
            false,
        ));
    }
    let txt = m
        .get("content")
        .map(|c| extract_openai_message_text(c, redact))
        .unwrap_or_default();
    if role == "tool" {
        let cid = m
            .get("tool_call_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let name = m
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("tool")
            .to_owned();
        blocks.push(text_block(
            section,
            si,
            PromptBlockKind::ToolResult,
            Some("tool"),
            &format!("Tool Result: {name}"),
            Some(name),
            cid,
            &txt,
            model_id,
            redact,
            wh.clone(),
            wh,
            None,
            false,
        ));
        return;
    }
    let calls = m.get("tool_calls").and_then(Value::as_array);
    if !txt.is_empty() || calls.is_none_or(Vec::is_empty) {
        let (kind, label) = role_to_kind_label(role);
        blocks.push(text_block(
            section,
            si,
            kind,
            Some(role),
            label,
            None,
            None,
            &txt,
            model_id,
            redact,
            wh.clone(),
            wh,
            None,
            false,
        ));
    }
    if let Some(calls) = calls {
        for call in calls {
            let Some(c) = call.as_object() else { continue };
            let f = c.get("function").and_then(Value::as_object);
            let name = f
                .and_then(|o| o.get("name"))
                .or_else(|| c.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let cid = c.get("id").and_then(Value::as_str).map(str::to_owned);
            let args = f
                .and_then(|o| o.get("arguments"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| safe_json_pretty(call, redact));
            let ch = prompt_hash(call);
            blocks.push(text_block(
                section,
                si,
                PromptBlockKind::ToolCall,
                Some("assistant"),
                &format!("Tool Call: {name}"),
                Some(name),
                cid,
                &args,
                model_id,
                redact,
                ch.clone(),
                ch,
                None,
                false,
            ));
        }
    }
}

pub(crate) fn parse_google_body(
    body: &Map<String, Value>,
    model_id: Option<&str>,
    redact: bool,
) -> Vec<PromptBlock> {
    let mut blocks = Vec::new();
    if let Some(inst) = body
        .get("systemInstruction")
        .or_else(|| body.get("system_instruction"))
        && let Some(parts) = inst.get("parts").and_then(Value::as_array)
    {
        let txt = parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n\n");
        if !txt.is_empty() {
            let h = prompt_hash(inst);
            blocks.push(text_block(
                PromptBlockSection::System,
                0,
                PromptBlockKind::System,
                Some("system"),
                "System Instruction",
                None,
                None,
                &txt,
                model_id,
                redact,
                h.clone(),
                h,
                None,
                false,
            ));
        }
    }
    if let Some(tools) = body.get("tools").and_then(Value::as_array)
        && let Some(b) = build_tools_block(tools, WireFormat::Google, model_id, redact)
    {
        blocks.push(b);
    }
    let Some(contents) = body.get("contents").and_then(Value::as_array) else {
        return blocks;
    };
    let mut si = 0usize;
    for content in contents {
        let Some(parts) = content.get("parts").and_then(Value::as_array) else {
            continue;
        };
        let role = if content.get("role").and_then(Value::as_str) == Some("model") {
            "assistant"
        } else {
            "user"
        };
        for part in parts {
            let wh = prompt_hash(&json!({ "role": role, "part": part }));
            if let Some(txt) = part.get("text").and_then(Value::as_str) {
                let (kind, label) = if part.get("thought").and_then(Value::as_bool) == Some(true) {
                    (PromptBlockKind::Thinking, "Thinking")
                } else {
                    role_to_kind_label(role)
                };
                blocks.push(text_block(
                    PromptBlockSection::Messages,
                    si,
                    kind,
                    Some(role),
                    label,
                    None,
                    None,
                    txt,
                    model_id,
                    redact,
                    wh.clone(),
                    wh,
                    None,
                    false,
                ));
                si += 1;
            }
        }
    }
    blocks
}

fn role_to_kind_label(role: &str) -> (PromptBlockKind, &'static str) {
    match role {
        "system" => (PromptBlockKind::System, "System"),
        "developer" => (PromptBlockKind::Developer, "Developer"),
        "assistant" => (PromptBlockKind::Assistant, "Assistant"),
        _ => (PromptBlockKind::User, "User"),
    }
}

fn extract_openai_message_text(content: &Value, redact: bool) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|p| {
                if let Some(s) = p.as_str() {
                    s.to_owned()
                } else if let Some(t) = p.get("text").and_then(Value::as_str) {
                    t.to_owned()
                } else {
                    safe_json_pretty(p, redact)
                }
            })
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    }
}
