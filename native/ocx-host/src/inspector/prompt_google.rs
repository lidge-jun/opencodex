//! Google Gemini prompt payload parser matching `src/session-inspector/prompt-google.ts`.

use serde_json::{Map, Value, json};

use super::parser::{build_tools_block, image_block, prompt_hash, safe_json_pretty, text_block};
use super::{PromptBlock, PromptBlockKind, PromptBlockSection, WireFormat};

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
            let Some(p) = part.as_object() else { continue };
            let wh = prompt_hash(&json!({ "role": role, "part": part }));
            if let Some(txt) = p.get("text").and_then(Value::as_str) {
                let (kind, label) = if p.get("thought").and_then(Value::as_bool) == Some(true) {
                    (PromptBlockKind::Thinking, "Thinking")
                } else if role == "assistant" {
                    (PromptBlockKind::Assistant, "Assistant")
                } else {
                    (PromptBlockKind::User, "User")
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
            } else if let Some(call) = p.get("functionCall").and_then(Value::as_object) {
                let name = call
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_owned();
                let txt = safe_json_pretty(call.get("args").unwrap_or(&json!({})), redact);
                blocks.push(text_block(
                    PromptBlockSection::Messages,
                    si,
                    PromptBlockKind::ToolCall,
                    Some("assistant"),
                    &format!("Tool Call: {name}"),
                    Some(name),
                    None,
                    &txt,
                    model_id,
                    redact,
                    wh.clone(),
                    wh,
                    None,
                    false,
                ));
                si += 1;
            } else if let Some(resp) = p.get("functionResponse").and_then(Value::as_object) {
                let name = resp
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_owned();
                let txt = safe_json_pretty(resp.get("response").unwrap_or(&json!({})), redact);
                blocks.push(text_block(
                    PromptBlockSection::Messages,
                    si,
                    PromptBlockKind::ToolResult,
                    Some("tool"),
                    &format!("Tool Result: {name}"),
                    Some(name),
                    None,
                    &txt,
                    model_id,
                    redact,
                    wh.clone(),
                    wh,
                    None,
                    false,
                ));
                si += 1;
            } else if p.get("inlineData").is_some_and(Value::is_object) {
                blocks.push(image_block(
                    si,
                    Some(role),
                    "Media",
                    p,
                    redact,
                    wh.clone(),
                    wh,
                    None,
                ));
                si += 1;
            }
        }
    }
    blocks
}
