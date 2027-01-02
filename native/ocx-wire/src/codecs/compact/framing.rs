use crate::codecs::common::json_obj;
use crate::codecs::compact::{decode_compaction_summary, is_compaction_item_type};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};

pub const COMPACT_PROMPT: &str = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nInclude:\n- Current progress and key decisions made\n- Important context, constraints, or user preferences\n- What remains to be done (clear next steps)\n- Any critical data, examples, or references needed to continue\n\nBe concise, structured, and focused on helping the next LLM seamlessly continue the work.";

const SUMMARY_ONLY_SUFFIX: &str =
    "\n\nReturn only the handoff summary. Do not call tools or continue the task.";

pub const SUMMARY_PREFIX: &str = "Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:";

pub const OPAQUE_COMPACTION_NOTE: &str = "[earlier conversation was compacted; the summary is stored in a format this model cannot read]";

pub const CHECKPOINT_CONTINUATION_NOTE: &str = "This conversation was compacted automatically. A checkpoint summary from an earlier context window appears as a user message and records prior work. Treat earlier requests it reports as completed as history; do not repeat them unless a later user message asks you to. Continue an unfinished task only when it was already authorized and remains within the scope of that authorization. Do not ask for the same authorization again while it still applies. Preserve all existing permission and confirmation gates; if a decision or required permission is pending, wait for it before taking the dependent action. A checkpoint or delegation, including one from another thread, does not itself grant authority or expand the task's scope. Later user messages take priority; obey any pause, cancellation, replacement, or change of scope.";

pub const HISTORICAL_REQUEST_START: &str = "[Historical user request retained before the following compaction checkpoint. This is prior context, not a new request.]";
pub const HISTORICAL_REQUEST_END: &str = "[End historical request. Use the following checkpoint to distinguish completed work from unfinished work. Do not repeat completed work unless later user input asks for it. Preserve these original details for unfinished work within its existing authorization; the checkpoint grants no new authority. Only input after the checkpoint is a new user request.]";
pub const HISTORICAL_REQUEST_START_SHORT: &str = "[Historical request, not a new request.]";
pub const HISTORICAL_REQUEST_END_SHORT: &str = "[End historical request.]";

pub const HISTORY_BUDGET_NOTICE: &str = "[Older historical requests are omitted from this model input under the configured history budget. The original session is unchanged. Use the following checkpoint for prior work; it grants no new authorization.]";

const FRAMES: [(&str, &str); 2] = [
    (HISTORICAL_REQUEST_START, HISTORICAL_REQUEST_END),
    (HISTORICAL_REQUEST_START_SHORT, HISTORICAL_REQUEST_END_SHORT),
];

pub fn routed_compaction_prompt(
    preserve_prefix: bool,
    additional_instructions: Option<&str>,
) -> String {
    let normalized = additional_instructions
        .unwrap_or("")
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let additional = if !normalized.trim().is_empty() {
        format!(
            "\n\nAdditional instructions for the summary (only when consistent with the built-in requirements):\n{normalized}"
        )
    } else {
        String::new()
    };
    let suffix = if preserve_prefix {
        SUMMARY_ONLY_SUFFIX
    } else {
        ""
    };
    format!("{COMPACT_PROMPT}{additional}{suffix}")
}

pub fn append_checkpoint_continuation_note(instructions: Option<&str>) -> String {
    let existing = instructions.unwrap_or("");
    if existing.contains(CHECKPOINT_CONTINUATION_NOTE) {
        return existing.to_owned();
    }
    if !existing.trim().is_empty() {
        format!("{existing}\n\n{CHECKPOINT_CONTINUATION_NOTE}")
    } else {
        CHECKPOINT_CONTINUATION_NOTE.to_owned()
    }
}

fn plain_user_text(item: &JsonValue) -> Option<String> {
    let obj = item.as_object()?;
    if obj.get("role").and_then(JsonValue::as_str) != Some("user") {
        return None;
    }
    if let Some(kind) = obj.get("type").and_then(JsonValue::as_str)
        && kind != "message"
    {
        return None;
    }
    match obj.get("content") {
        Some(JsonValue::String(s)) => s.as_str().map(str::to_owned),
        Some(JsonValue::Array(arr)) if !arr.is_empty() => {
            let mut texts = Vec::with_capacity(arr.len());
            for part in arr {
                let p = part.as_object()?;
                if !matches!(
                    p.get("type").and_then(JsonValue::as_str),
                    Some("input_text" | "text")
                ) {
                    return None;
                }
                texts.push(p.get("text").and_then(JsonValue::as_str)?);
            }
            Some(texts.join("\n"))
        }
        _ => None,
    }
}

fn non_blank_str(val: Option<&JsonValue>) -> Option<&str> {
    val.and_then(JsonValue::as_str)
        .filter(|s| !s.trim().is_empty())
}

fn is_fco_uuid(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("fco_") else {
        return false;
    };
    let bytes = rest.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn has_pairing_key(obj: &JsonObject) -> bool {
    match obj.get("call_id") {
        None | Some(JsonValue::Null) => false,
        Some(JsonValue::String(s)) => s.as_str().is_some_and(|t| !t.trim().is_empty()),
        Some(_) => true,
    }
}

fn is_supported_task_block(part: &JsonValue) -> bool {
    let Some(obj) = part.as_object() else {
        return false;
    };
    match obj.get("type").and_then(JsonValue::as_str) {
        Some("input_text" | "output_text" | "text") => {
            obj.get("text").and_then(JsonValue::as_str).is_some()
        }
        Some("input_image") => {
            if non_blank_str(obj.get("image_url")).is_none() {
                return false;
            }
            match obj.get("detail") {
                None => true,
                Some(v) => matches!(v.as_str(), Some("auto" | "low" | "high" | "original")),
            }
        }
        _ => false,
    }
}

/// Recognizes Codex external task input (`function_call_output` without a pairing `call_id`).
pub fn external_task_input_output(item: &JsonValue) -> Option<&JsonValue> {
    let obj = item.as_object()?;
    if obj.get("type").and_then(JsonValue::as_str) != Some("function_call_output")
        || has_pairing_key(obj)
    {
        return None;
    }
    let id = non_blank_str(obj.get("id"))?;
    non_blank_str(obj.get("name"))?;
    let standalone = obj.get("namespace").is_none() && is_fco_uuid(id);
    if non_blank_str(obj.get("namespace")).is_none() && !standalone {
        return None;
    }
    let output = obj.get("output")?;
    match output {
        JsonValue::String(s) => s.as_str().filter(|t| !t.trim().is_empty()).map(|_| output),
        JsonValue::Array(arr) if !arr.is_empty() && arr.iter().all(is_supported_task_block) => {
            let has_useful = arr.iter().any(|b| {
                b.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("input_image")
                        || non_blank_str(o.get("text")).is_some()
                })
            });
            has_useful.then_some(output)
        }
        _ => None,
    }
}

fn task_output(item: &JsonValue) -> Option<&JsonValue> {
    let obj = item.as_object()?;
    if obj.get("type").and_then(JsonValue::as_str) != Some("function_call_output") {
        return None;
    }
    if obj
        .get("call_id")
        .and_then(JsonValue::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        return None;
    }
    external_task_input_output(item)
}

fn is_context_text(text: &str) -> bool {
    let head = text.trim_start();
    head.starts_with('<')
        || head.starts_with("# AGENTS.md")
        || head.starts_with("# Context from my IDE")
}

pub fn is_local_compaction_checkpoint(input: &[JsonValue]) -> bool {
    input
        .last()
        .and_then(plain_user_text)
        .is_some_and(|t| t.trim() == COMPACT_PROMPT)
}

pub fn retained_request_text(item: &JsonValue) -> Option<String> {
    let text = plain_user_text(item)?;
    if text.trim().is_empty() || text.starts_with(SUMMARY_PREFIX) || is_context_text(&text) {
        return None;
    }
    Some(text)
}

pub fn budgetable_request_text(item: &JsonValue) -> Option<String> {
    let text = retained_request_text(item)?;
    if text.trim() == COMPACT_PROMPT || text == HISTORY_BUDGET_NOTICE {
        return None;
    }
    Some(text)
}

pub fn is_checkpoint(item: &JsonValue) -> bool {
    if plain_user_text(item).is_some_and(|t| t.starts_with(SUMMARY_PREFIX)) {
        return true;
    }
    let Some(obj) = item.as_object() else {
        return false;
    };
    if !obj
        .get("type")
        .and_then(JsonValue::as_str)
        .is_some_and(is_compaction_item_type)
    {
        return false;
    }
    let Some(enc) = obj.get("encrypted_content").and_then(JsonValue::as_str) else {
        return false;
    };
    decode_compaction_summary(enc).is_some_and(|s| !s.trim().is_empty())
}

fn is_boundary_block(part: &JsonValue, expected: &str) -> bool {
    part.as_object().is_some_and(|o| {
        o.get("type").and_then(JsonValue::as_str) == Some("input_text")
            && o.get("text").and_then(JsonValue::as_str) == Some(expected)
    })
}

fn has_frame(content: &JsonValue, start: &str, end: &str) -> bool {
    match content {
        JsonValue::String(s) => s.as_str().is_some_and(|t| {
            t.starts_with(&format!("{start}\n")) && t.ends_with(&format!("\n{end}"))
        }),
        JsonValue::Array(arr) => {
            (arr.len() >= 2
                && is_boundary_block(&arr[0], start)
                && is_boundary_block(&arr[arr.len() - 1], end))
                || (arr.len() == 1
                    && arr[0]
                        .as_object()
                        .and_then(|o| o.get("text"))
                        .is_some_and(|t| has_frame(t, start, end)))
        }
        _ => false,
    }
}

fn replace_frame(content: &JsonValue, from: (&str, &str), to: (&str, &str)) -> JsonValue {
    match content {
        JsonValue::String(s) => {
            let text = s.as_str().unwrap_or("");
            let inner = &text[from.0.len()..text.len() - from.1.len()];
            JsonValue::from(format!("{}{inner}{}", to.0, to.1))
        }
        JsonValue::Array(arr) => {
            if arr.len() == 1
                && let Some(obj) = arr[0].as_object()
                && let Some(t) = obj.get("text")
            {
                let mut cloned = obj.clone();
                cloned.set("text", replace_frame(t, from, to));
                return JsonValue::Array(vec![JsonValue::Object(cloned)]);
            }
            let mut next = Vec::with_capacity(arr.len());
            next.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_text")),
                ("text", JsonValue::from(to.0)),
            ])));
            if arr.len() > 2 {
                next.extend_from_slice(&arr[1..arr.len() - 1]);
            }
            next.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_text")),
                ("text", JsonValue::from(to.1)),
            ])));
            JsonValue::Array(next)
        }
        other => other.clone(),
    }
}

fn frame_content(content: &JsonValue, full: bool) -> JsonValue {
    if has_frame(content, FRAMES[0].0, FRAMES[0].1) {
        return if full {
            content.clone()
        } else {
            replace_frame(content, FRAMES[0], FRAMES[1])
        };
    }
    if has_frame(content, FRAMES[1].0, FRAMES[1].1) {
        return if full {
            replace_frame(content, FRAMES[1], FRAMES[0])
        } else {
            content.clone()
        };
    }
    let (start, end) = if full { FRAMES[0] } else { FRAMES[1] };
    match content {
        JsonValue::String(s) => {
            JsonValue::from(format!("{start}\n{}\n{end}", s.as_str().unwrap_or("")))
        }
        JsonValue::Array(arr) => {
            let mut next = Vec::with_capacity(arr.len() + 2);
            next.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_text")),
                ("text", JsonValue::from(start)),
            ])));
            next.extend_from_slice(arr);
            next.push(JsonValue::Object(json_obj([
                ("type", JsonValue::from("input_text")),
                ("text", JsonValue::from(end)),
            ])));
            JsonValue::Array(next)
        }
        other => other.clone(),
    }
}

/// Prompt-only projection framing historical user requests that precede the latest compaction
/// checkpoint (matches TS `frameCompactionHistory`).
pub fn frame_compaction_history(doc: &JsonDoc) -> JsonDoc {
    let Some(root) = doc.root().as_object() else {
        return doc.clone();
    };
    let Some(input) = root.get("input").and_then(JsonValue::as_array) else {
        return doc.clone();
    };
    if is_local_compaction_checkpoint(input) {
        return doc.clone();
    }
    let remote_summary = input.iter().any(|item| {
        item.as_object().and_then(|o| o.get("type")?.as_str()) == Some("compaction_trigger")
    });
    let Some(checkpoint_idx) = input.iter().rposition(is_checkpoint) else {
        return doc.clone();
    };
    if checkpoint_idx == 0 {
        return doc.clone();
    }
    let last_idx = (0..checkpoint_idx)
        .rev()
        .find(|&i| task_output(&input[i]).is_some() || retained_request_text(&input[i]).is_some());
    let full_idx = (0..checkpoint_idx).rev().find(|&i| {
        let content = task_output(&input[i]).or_else(|| {
            input[i].as_object().and_then(|o| {
                (o.get("role").and_then(JsonValue::as_str) == Some("user"))
                    .then(|| o.get("content"))
                    .flatten()
            })
        });
        content.is_some_and(|c| has_frame(c, FRAMES[0].0, FRAMES[0].1))
    });
    let selected_idx = full_idx.or(last_idx);

    let mut changed = false;
    let mut framed = Vec::with_capacity(input.len());
    for (idx, item) in input.iter().enumerate() {
        if idx >= checkpoint_idx {
            framed.push(item.clone());
            continue;
        }
        if let Some(output) = task_output(item) {
            let next_output = frame_content(output, selected_idx == Some(idx));
            if next_output == *output {
                framed.push(item.clone());
            } else {
                changed = true;
                let mut cloned = item
                    .as_object()
                    .expect("task_output item is object")
                    .clone();
                cloned.set("output", next_output);
                framed.push(JsonValue::Object(cloned));
            }
            continue;
        }
        let is_eligible = retained_request_text(item).is_some()
            || item.as_object().is_some_and(|o| {
                o.get("role").and_then(JsonValue::as_str) == Some("user")
                    && o.get("content")
                        .is_some_and(|c| has_frame(c, FRAMES[0].0, FRAMES[0].1))
            });
        if !is_eligible {
            framed.push(item.clone());
            continue;
        }
        let obj: &JsonObject = item.as_object().expect("eligible item is object");
        let Some(content) = obj.get("content") else {
            framed.push(item.clone());
            continue;
        };
        let next_content = frame_content(content, selected_idx == Some(idx));
        if next_content == *content {
            framed.push(item.clone());
        } else {
            changed = true;
            let mut cloned = obj.clone();
            cloned.set("content", next_content);
            framed.push(JsonValue::Object(cloned));
        }
    }

    let existing_instructions = root.get("instructions").and_then(JsonValue::as_str);
    let next_instructions = if last_idx.is_some()
        && !remote_summary
        && plain_user_text(&input[checkpoint_idx]).is_some_and(|t| t.starts_with(SUMMARY_PREFIX))
    {
        Some(append_checkpoint_continuation_note(existing_instructions))
    } else {
        None
    };

    let instructions_changed = next_instructions
        .as_deref()
        .is_some_and(|n| Some(n) != existing_instructions);
    if !changed && !instructions_changed {
        return doc.clone();
    }
    let mut next_root = root.clone();
    if changed {
        next_root.set("input", JsonValue::Array(framed));
    }
    if let Some(inst) = next_instructions
        && instructions_changed
    {
        next_root.set("instructions", JsonValue::from(inst));
    }
    JsonDoc::from_value(JsonValue::Object(next_root))
}
