//! Anthropic Messages wire-format prompt parser.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use super::parser::{
    build_tools_block, image_block, other_block, prompt_hash, read_cache_control, safe_json_pretty,
    strip_cache_control, text_block,
};
use super::{PromptBlock, PromptBlockKind, PromptBlockSection, WireFormat};

pub const ANTHROPIC_BILLING_HEADER_HASH: &str = "anthropic-billing-header";

pub fn is_anthropic_billing_header_text(text: Option<&str>) -> bool {
    let Some(raw) = text else {
        return false;
    };
    let trimmed = raw.trim_start();
    trimmed
        .get(.."x-anthropic-billing-header".len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("x-anthropic-billing-header"))
        && trimmed["x-anthropic-billing-header".len()..]
            .trim_start()
            .starts_with(':')
}

pub(crate) fn parse_anthropic_body(
    body: &Map<String, Value>,
    model_id: Option<&str>,
    redact: bool,
) -> Vec<PromptBlock> {
    let mut blocks = Vec::new();
    if let Some(tools) = body.get("tools").and_then(Value::as_array)
        && let Some(b) = build_tools_block(tools, WireFormat::Anthropic, model_id, redact)
    {
        blocks.push(b);
    }
    append_system(&mut blocks, body.get("system"), model_id, redact);
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return blocks;
    };
    let mut call_names: HashMap<String, String> = HashMap::new();
    let mut si = 0usize;
    for msg in messages {
        let Some(m) = msg.as_object() else { continue };
        let role = m.get("role").and_then(Value::as_str).unwrap_or("user");
        let kind = if role == "assistant" {
            PromptBlockKind::Assistant
        } else {
            PromptBlockKind::User
        };
        let label = if role == "assistant" {
            "Assistant"
        } else {
            "User"
        };
        if let Some(s) = m.get("content").and_then(Value::as_str) {
            let hash = prompt_hash(&json!({ "role": role, "content": s }));
            blocks.push(text_block(
                PromptBlockSection::Messages,
                si,
                kind,
                Some(role),
                label,
                None,
                None,
                s,
                model_id,
                redact,
                hash.clone(),
                hash,
                None,
                false,
            ));
            si += 1;
        } else if let Some(parts) = m.get("content").and_then(Value::as_array) {
            for part in parts {
                if let Some(p) = part.as_object() {
                    blocks.push(parse_part(
                        part,
                        p,
                        role,
                        kind,
                        label,
                        si,
                        &mut call_names,
                        model_id,
                        redact,
                    ));
                    si += 1;
                }
            }
        }
    }
    blocks
}

fn append_system(
    blocks: &mut Vec<PromptBlock>,
    system: Option<&Value>,
    model_id: Option<&str>,
    redact: bool,
) {
    let Some(sys) = system else { return };
    let single = sys.as_str().filter(|s| !s.is_empty());
    let entries: Vec<&Value> = if single.is_some() {
        vec![sys]
    } else if let Some(arr) = sys.as_array() {
        arr.iter().collect()
    } else {
        Vec::new()
    };
    let mut sys_num = 0usize;
    let non_billing_count = entries
        .iter()
        .filter(|e| {
            let t = e.as_str().or_else(|| e.get("text").and_then(Value::as_str));
            !is_anthropic_billing_header_text(t)
        })
        .count();
    for (si, entry) in entries.into_iter().enumerate() {
        let raw_text = entry
            .as_str()
            .map(str::to_owned)
            .or_else(|| entry.get("text").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| safe_json_pretty(entry, redact));
        let is_billing = is_anthropic_billing_header_text(Some(&raw_text));
        let label = if is_billing {
            "Billing Header".to_owned()
        } else if non_billing_count > 1 {
            sys_num += 1;
            format!("System #{sys_num}")
        } else {
            "System".to_owned()
        };
        let wire_hash = if single.is_some() {
            prompt_hash(&json!({ "section": "system", "text": entry }))
        } else {
            prompt_hash(entry)
        };
        let content_hash = if is_billing {
            ANTHROPIC_BILLING_HEADER_HASH.to_owned()
        } else if single.is_some() {
            wire_hash.clone()
        } else {
            prompt_hash(&strip_cache_control(entry))
        };
        blocks.push(text_block(
            PromptBlockSection::System,
            si,
            PromptBlockKind::System,
            Some("system"),
            &label,
            None,
            None,
            &raw_text,
            model_id,
            redact,
            content_hash,
            wire_hash,
            read_cache_control(entry),
            is_billing,
        ));
    }
}

#[allow(clippy::too_many_arguments)]
fn parse_part(
    part: &Value,
    p: &Map<String, Value>,
    role: &str,
    kind: PromptBlockKind,
    label: &str,
    si: usize,
    call_names: &mut HashMap<String, String>,
    model_id: Option<&str>,
    redact: bool,
) -> PromptBlock {
    let ptype = p.get("type").and_then(Value::as_str).unwrap_or("other");
    let cc = read_cache_control(part);
    let ch = prompt_hash(&json!({ "role": role, "part": strip_cache_control(part) }));
    let wh = prompt_hash(&json!({ "role": role, "part": part }));
    match ptype {
        "text" => text_block(
            PromptBlockSection::Messages,
            si,
            kind,
            Some(role),
            label,
            None,
            None,
            p.get("text").and_then(Value::as_str).unwrap_or(""),
            model_id,
            redact,
            ch,
            wh,
            cc,
            false,
        ),
        "thinking" | "redacted_thinking" => {
            let txt = if let Some(t) = p.get("thinking").and_then(Value::as_str) {
                t.to_owned()
            } else if ptype == "redacted_thinking" {
                match p.get("data").and_then(Value::as_str) {
                    Some(d) => format!("[Redacted thinking block ({} chars)]", d.len()),
                    None => "[Redacted thinking block]".to_owned(),
                }
            } else {
                String::new()
            };
            text_block(
                PromptBlockSection::Messages,
                si,
                PromptBlockKind::Thinking,
                Some(role),
                if ptype == "redacted_thinking" {
                    "Thinking (redacted)"
                } else {
                    "Thinking"
                },
                None,
                None,
                &txt,
                model_id,
                redact,
                ch,
                wh,
                cc,
                false,
            )
        }
        "tool_use" | "server_tool_use" => {
            let name = p
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let id = p.get("id").and_then(Value::as_str).map(str::to_owned);
            if let Some(ref cid) = id {
                call_names.insert(cid.clone(), name.clone());
            }
            let input = p.get("input").cloned().unwrap_or_else(|| json!({}));
            let txt = safe_json_pretty(&input, redact);
            text_block(
                PromptBlockSection::Messages,
                si,
                PromptBlockKind::ToolCall,
                Some(role),
                &format!("Tool Call: {name}"),
                Some(name),
                id,
                &txt,
                model_id,
                redact,
                ch,
                wh,
                cc,
                false,
            )
        }
        "tool_result" => {
            let cid = p
                .get("tool_use_id")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let tname = cid
                .as_ref()
                .and_then(|id| call_names.get(id))
                .cloned()
                .unwrap_or_else(|| "tool".to_owned());
            let is_err = p.get("is_error").and_then(Value::as_bool) == Some(true);
            let txt = p
                .get("content")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    safe_json_pretty(p.get("content").unwrap_or(&Value::Null), redact)
                });
            text_block(
                PromptBlockSection::Messages,
                si,
                PromptBlockKind::ToolResult,
                Some(role),
                &format!(
                    "Tool Result: {tname}{}",
                    if is_err { " (error)" } else { "" }
                ),
                Some(tname),
                cid,
                &txt,
                model_id,
                redact,
                ch,
                wh,
                cc,
                false,
            )
        }
        "image" | "document" => {
            let lbl = if ptype == "document" {
                "Document"
            } else {
                "Image"
            };
            image_block(si, Some(role), lbl, p, redact, ch, wh, cc)
        }
        _ => other_block(si, Some(role), ptype, part, model_id, redact, wh, cc),
    }
}
