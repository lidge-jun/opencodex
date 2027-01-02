//! Tool call/output pairing, orphan repair, empty-output annotation, and adjacency normalization.
#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};

use crate::envelopes::{is_js_whitespace, js_trim};
use crate::json_doc::{JsString, JsonDoc, JsonObject, JsonValue};
use crate::responses::{PipelineState, make_input_text_part, make_user_message};

pub const EMPTY_TOOL_OUTPUT_ANNOTATION: &str = "[ocx] empty tool output: the tool ran but produced no stdout or return value; do not treat this as success, failure, or user-provided input.";

fn is_whitespace_only_text_part_array(parts: &[JsonValue]) -> bool {
    if parts.is_empty() {
        return true;
    }
    let mut joined = String::new();
    for part in parts {
        let Some(obj) = part.as_object() else {
            return false;
        };
        let ty = obj.get("type").and_then(JsonValue::as_str);
        if matches!(ty, Some("text" | "input_text" | "output_text"))
            && let Some(text) = obj.get("text").and_then(JsonValue::as_js_str)
        {
            joined.push_str(&text.to_string_lossy());
            continue;
        }
        if ty == Some("refusal")
            && let Some(refusal) = obj.get("refusal").and_then(JsonValue::as_js_str)
        {
            joined.push_str(&refusal.to_string_lossy());
            continue;
        }
        return false;
    }
    joined.chars().all(is_js_whitespace)
}

fn is_tool_output_empty(output: Option<&JsonValue>) -> bool {
    match output {
        Some(JsonValue::String(s)) => js_trim(&s.to_string_lossy()).is_empty(),
        Some(JsonValue::Array(parts)) => is_whitespace_only_text_part_array(parts),
        _ => false,
    }
}

pub(crate) fn annotate_empty_responses_tool_outputs(doc: &mut JsonDoc) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let ty = obj.get("type").and_then(JsonValue::as_str);
        if !matches!(ty, Some("function_call_output" | "custom_tool_call_output")) {
            continue;
        }
        if is_tool_output_empty(obj.get("output")) {
            obj.set("output", JsonValue::from(EMPTY_TOOL_OUTPUT_ANNOTATION));
        }
    }
}

fn non_blank_js(val: Option<&JsonValue>) -> Option<&JsString> {
    let s = val?.as_js_str()?;
    if js_trim(&s.to_string_lossy()).is_empty() {
        None
    } else {
        Some(s)
    }
}

fn is_fco_uuid(s: &str) -> bool {
    let Some(uuid) = s.strip_prefix("fco_") else {
        return false;
    };
    let bytes = uuid.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, &b) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn has_pairing_key(item: &JsonObject) -> bool {
    match item.get("call_id") {
        None | Some(JsonValue::Null) => false,
        Some(JsonValue::String(s)) => !js_trim(&s.to_string_lossy()).is_empty(),
        Some(_) => true,
    }
}

pub(crate) fn external_task_input_responses_content(item: &JsonObject) -> Option<Vec<JsonValue>> {
    if item.get("type").and_then(JsonValue::as_str) != Some("function_call_output")
        || has_pairing_key(item)
    {
        return None;
    }
    let id = non_blank_js(item.get("id"))?;
    let _name = non_blank_js(item.get("name"))?;
    let standalone_notif = !item.contains_key("namespace") && id.as_str().is_some_and(is_fco_uuid);
    if non_blank_js(item.get("namespace")).is_none() && !standalone_notif {
        return None;
    }
    match item.get("output")? {
        JsonValue::String(s) => {
            if js_trim(&s.to_string_lossy()).is_empty() {
                None
            } else {
                Some(vec![make_input_text_part(s.clone())])
            }
        }
        JsonValue::Array(blocks) if !blocks.is_empty() => {
            let mut has_meaningful = false;
            let mut out = Vec::with_capacity(blocks.len());
            for block in blocks {
                let bobj = block.as_object()?;
                let ty = bobj.get("type").and_then(JsonValue::as_str)?;
                if matches!(ty, "input_text" | "output_text" | "text") {
                    let text = bobj.get("text").and_then(JsonValue::as_js_str)?;
                    if !js_trim(&text.to_string_lossy()).is_empty() {
                        has_meaningful = true;
                    }
                    out.push(make_input_text_part(text.clone()));
                } else if ty == "input_image" {
                    let url = non_blank_js(bobj.get("image_url"))?;
                    let detail = match bobj.get("detail") {
                        None => None,
                        Some(v) => {
                            let d = v.as_str()?;
                            if !matches!(d, "auto" | "low" | "high" | "original") {
                                return None;
                            }
                            Some(if d == "original" { "high" } else { d })
                        }
                    };
                    has_meaningful = true;
                    let mut img = JsonObject::new();
                    img.set("type", JsonValue::from("input_image"));
                    img.set("image_url", JsonValue::String(url.clone()));
                    if let Some(d) = detail {
                        img.set("detail", JsonValue::from(d));
                    }
                    out.push(JsonValue::Object(img));
                } else {
                    return None;
                }
            }
            if has_meaningful { Some(out) } else { None }
        }
        _ => None,
    }
}

pub(crate) fn is_repairable_tool_output(output: Option<&JsonValue>) -> bool {
    match output {
        Some(JsonValue::String(_)) => true,
        Some(JsonValue::Array(parts)) => parts.iter().all(|part| {
            let Some(pobj) = part.as_object() else {
                return false;
            };
            let Some(ty) = pobj.get("type").and_then(JsonValue::as_str) else {
                return false;
            };
            if matches!(ty, "output_text" | "text" | "input_text") {
                return pobj.get("text").and_then(JsonValue::as_js_str).is_some();
            }
            if ty == "refusal" {
                return pobj.get("refusal").and_then(JsonValue::as_js_str).is_some();
            }
            if ty == "encrypted_content" {
                return pobj
                    .get("encrypted_content")
                    .and_then(JsonValue::as_js_str)
                    .is_some();
            }
            if ty != "input_image" {
                return false;
            }
            let url_val = pobj.get("image_url");
            let file_val = pobj.get("file_id");
            let url_ok = url_val.is_none() || url_val.and_then(JsonValue::as_js_str).is_some();
            let file_ok = file_val.is_none() || file_val.and_then(JsonValue::as_js_str).is_some();
            let has_usable = url_val
                .and_then(JsonValue::as_js_str)
                .is_some_and(|s| !s.is_empty())
                || file_val
                    .and_then(JsonValue::as_js_str)
                    .is_some_and(|s| !s.is_empty());
            let detail_ok = match pobj.get("detail") {
                None => true,
                Some(v) => v
                    .as_str()
                    .is_some_and(|d| matches!(d, "auto" | "low" | "high" | "original")),
            };
            has_usable && url_ok && file_ok && detail_ok
        }),
        _ => false,
    }
}

pub(crate) fn orphaned_tool_output_content(
    output: Option<&JsonValue>,
    call_id: &str,
) -> Vec<JsonValue> {
    let label = if call_id.is_empty() {
        "unknown call"
    } else {
        call_id
    };
    let marker = format!("[tool output for {label}]");
    match output {
        Some(JsonValue::String(s)) => {
            vec![make_input_text_part(format!(
                "{marker}\n{}",
                s.to_string_lossy()
            ))]
        }
        Some(JsonValue::Array(parts)) => {
            let mut content = vec![make_input_text_part(marker)];
            for part in parts {
                let Some(pobj) = part.as_object() else {
                    continue;
                };
                let ty = pobj.get("type").and_then(JsonValue::as_str);
                if ty == Some("input_image") {
                    content.push(part.clone());
                } else if ty == Some("encrypted_content")
                    && pobj
                        .get("encrypted_content")
                        .and_then(JsonValue::as_js_str)
                        .is_some()
                {
                    content.push(make_input_text_part("[encrypted content omitted]"));
                } else if let Some(text) = pobj.get("text").and_then(JsonValue::as_js_str) {
                    content.push(make_input_text_part(text.clone()));
                } else if ty == Some("refusal")
                    && let Some(refusal) = pobj.get("refusal").and_then(JsonValue::as_js_str)
                {
                    content.push(make_input_text_part(format!(
                        "[refusal] {}",
                        refusal.to_string_lossy()
                    )));
                }
            }
            content
        }
        _ => vec![make_input_text_part(marker)],
    }
}

fn hosted_shell_output_text(output: Option<&JsonValue>) -> String {
    match output {
        Some(JsonValue::String(s)) => s.to_string_lossy().into_owned(),
        Some(JsonValue::Array(chunks)) => {
            let mut pieces = Vec::new();
            for chunk in chunks {
                let Some(cobj) = chunk.as_object() else {
                    continue;
                };
                for field in ["stdout", "stderr", "text"] {
                    if let Some(s) = cobj.get(field).and_then(JsonValue::as_js_str)
                        && !s.is_empty()
                    {
                        pieces.push(s.to_string_lossy().into_owned());
                    }
                }
                if let Some(outcome) = cobj.get("outcome").and_then(JsonValue::as_object) {
                    let oty = outcome.get("type").and_then(JsonValue::as_str);
                    if oty == Some("timeout") {
                        pieces.push("[timeout]".to_owned());
                    } else if oty == Some("exit")
                        && let Some(code) = outcome.get("exit_code").and_then(JsonValue::as_f64)
                    {
                        let rendered = JsonValue::Number(code).to_json_string();
                        pieces.push(format!("[exit {rendered}]"));
                    }
                }
            }
            pieces.join("\n")
        }
        _ => String::new(),
    }
}

pub(crate) fn repair_orphaned_input_items(
    doc: &mut JsonDoc,
    drop_reasoning: bool,
    synthesize_missing_call_outputs: bool,
    repair_orphan_outputs: bool,
    state: &mut PipelineState,
) {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return;
    };

    let mut function_call_ids: HashSet<JsString> = HashSet::new();
    let mut custom_call_ids: HashSet<JsString> = HashSet::new();
    let mut function_output_ids: HashSet<JsString> = HashSet::new();
    let mut custom_output_ids: HashSet<JsString> = HashSet::new();
    let mut mixed_owners: HashMap<JsString, (usize, u8, bool)> = HashMap::new();
    let mut batch: usize = 0;
    let mut saw_output = false;

    for item in input {
        let Some(obj) = item.as_object() else {
            batch += 1;
            saw_output = false;
            continue;
        };
        let Some(id) = obj.get("call_id").and_then(JsonValue::as_js_str) else {
            batch += 1;
            saw_output = false;
            continue;
        };
        let ty = obj.get("type").and_then(JsonValue::as_str);
        let (kind, output) = match ty {
            Some("function_call" | "local_shell_call") => {
                function_call_ids.insert(id.clone());
                (1u8, false)
            }
            Some("shell_call") => {
                function_call_ids.insert(id.clone());
                (2u8, false)
            }
            Some("custom_tool_call") => {
                custom_call_ids.insert(id.clone());
                (0u8, false)
            }
            Some("function_call_output" | "local_shell_call_output") => {
                function_output_ids.insert(id.clone());
                (4u8, true)
            }
            Some("shell_call_output") => {
                function_output_ids.insert(id.clone());
                (8u8, true)
            }
            Some("custom_tool_call_output") => {
                custom_output_ids.insert(id.clone());
                (0u8, true)
            }
            _ => {
                batch += 1;
                saw_output = false;
                continue;
            }
        };
        if !output && saw_output {
            batch += 1;
        }
        saw_output = output;
        if kind == 0 {
            continue;
        }
        mixed_owners
            .entry(id.clone())
            .and_modify(|(b, kinds, amb)| {
                if *b != batch || (*kinds & kind) != 0 {
                    *amb = true;
                } else {
                    *kinds |= kind;
                }
            })
            .or_insert((batch, kind, false));
    }

    let mut changed = false;
    let mut repaired: Vec<(JsonValue, bool)> = Vec::with_capacity(input.len());
    let mut synthetic_keys: HashSet<String> = HashSet::new();
    let mut pending_synthetic: Vec<(JsonValue, bool)> = Vec::new();
    let prov_in = state.historical_provenance.as_deref();

    for (idx, item) in input.iter().enumerate() {
        let hist = prov_in.and_then(|p| p.get(idx).copied()).unwrap_or(false);
        let Some(obj) = item.as_object() else {
            repaired.append(&mut pending_synthetic);
            repaired.push((item.clone(), hist));
            continue;
        };
        let ty = obj.get("type").and_then(JsonValue::as_str);
        if drop_reasoning && ty == Some("reasoning") {
            changed = true;
            continue;
        }
        if matches!(ty, Some("shell_call_output" | "local_shell_call_output"))
            && repair_orphan_outputs
            && let Some(call_id) = obj.get("call_id").and_then(JsonValue::as_js_str)
            && !call_id.is_empty()
            && !function_call_ids.contains(call_id)
        {
            repaired.append(&mut pending_synthetic);
            changed = true;
            let text = hosted_shell_output_text(obj.get("output"));
            let full = if text.is_empty() {
                format!("[tool output for {}]", call_id.to_string_lossy())
            } else {
                format!("[tool output for {}]\n{text}", call_id.to_string_lossy())
            };
            repaired.push((make_user_message(vec![make_input_text_part(full)]), hist));
            continue;
        }
        let is_fn_output = ty == Some("function_call_output");
        let is_custom_output = ty == Some("custom_tool_call_output");
        if is_fn_output || is_custom_output {
            repaired.append(&mut pending_synthetic);
            let call_id_js = obj.get("call_id").and_then(JsonValue::as_js_str);
            let has_str_call_id = call_id_js.is_some_and(|s| !s.is_empty());
            if is_fn_output
                && !has_str_call_id
                && let Some(task_content) = external_task_input_responses_content(obj)
            {
                changed = true;
                repaired.push((make_user_message(task_content), hist));
                continue;
            }
            let paired = call_id_js.is_some_and(|id| {
                if is_fn_output {
                    function_call_ids.contains(id)
                } else {
                    custom_call_ids.contains(id)
                }
            });
            let usable_output = is_repairable_tool_output(obj.get("output"));
            let known_null_output =
                has_str_call_id && matches!(obj.get("output"), None | Some(JsonValue::Null));
            if repair_orphan_outputs && !paired && (known_null_output || usable_output) {
                changed = true;
                let id_text = call_id_js
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let content = orphaned_tool_output_content(obj.get("output"), &id_text);
                repaired.push((make_user_message(content), hist));
                continue;
            }
        }
        let is_fn_call = matches!(
            ty,
            Some("function_call" | "local_shell_call" | "shell_call")
        );
        let is_custom_call = ty == Some("custom_tool_call");
        if is_fn_call || is_custom_call {
            repaired.push((item.clone(), hist));
            if synthesize_missing_call_outputs
                && let Some(call_id) = obj.get("call_id").and_then(JsonValue::as_js_str)
                && !call_id.is_empty()
            {
                let has_output = if is_fn_call {
                    function_output_ids.contains(call_id)
                } else {
                    custom_output_ids.contains(call_id)
                };
                if !has_output {
                    changed = true;
                    let name = obj
                        .get("name")
                        .and_then(JsonValue::as_js_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(call_id);
                    let text = format!(
                        "[ocx] no tool result was recorded for \"{}\"; execution status unknown — do not treat this as success, failure, or user-provided input.",
                        name.to_string_lossy()
                    );
                    let key = format!(
                        "{}:{}",
                        if is_fn_call { "function" } else { "custom" },
                        call_id.to_string_lossy()
                    );
                    synthetic_keys.insert(key);
                    let mut syn = JsonObject::new();
                    syn.set(
                        "type",
                        JsonValue::from(if is_fn_call {
                            "function_call_output"
                        } else {
                            "custom_tool_call_output"
                        }),
                    );
                    syn.set("call_id", JsonValue::String(call_id.clone()));
                    syn.set("output", JsonValue::from(text));
                    pending_synthetic.push((JsonValue::Object(syn), hist));
                }
            }
            continue;
        }
        repaired.append(&mut pending_synthetic);
        repaired.push((item.clone(), hist));
    }
    repaired.append(&mut pending_synthetic);

    if !changed {
        return;
    }

    let ordered = reorder_batch_outputs(repaired, &mixed_owners, &synthetic_keys);
    let (items, provs): (Vec<JsonValue>, Vec<bool>) = ordered.into_iter().unzip();
    let _ = doc.set("input", JsonValue::Array(items));
    if state.historical_provenance.is_some() {
        state.historical_provenance = Some(provs);
    }
}

fn reorder_batch_outputs(
    repaired: Vec<(JsonValue, bool)>,
    mixed_owners: &HashMap<JsString, (usize, u8, bool)>,
    synthetic_keys: &HashSet<String>,
) -> Vec<(JsonValue, bool)> {
    let has_complete_mixed = |id: &JsString| -> bool {
        mixed_owners
            .get(id)
            .is_some_and(|&(_, kinds, amb)| !amb && kinds == (1 | 2 | 4 | 8))
    };
    let call_key_of = |item: &JsonValue| -> Option<String> {
        let obj = item.as_object()?;
        let id = obj.get("call_id")?.as_js_str()?;
        match obj.get("type")?.as_str()? {
            "shell_call" if has_complete_mixed(id) => {
                Some(format!("hosted-shell:{}", id.to_string_lossy()))
            }
            "function_call" | "local_shell_call" | "shell_call" => {
                Some(format!("function:{}", id.to_string_lossy()))
            }
            "custom_tool_call" => Some(format!("custom:{}", id.to_string_lossy())),
            _ => None,
        }
    };
    let output_key_of = |item: &JsonValue| -> Option<String> {
        let obj = item.as_object()?;
        let id = obj.get("call_id")?.as_js_str()?;
        match obj.get("type")?.as_str()? {
            "shell_call_output" if has_complete_mixed(id) => {
                Some(format!("hosted-shell:{}", id.to_string_lossy()))
            }
            "function_call_output" | "shell_call_output" | "local_shell_call_output" => {
                Some(format!("function:{}", id.to_string_lossy()))
            }
            "custom_tool_call_output" => Some(format!("custom:{}", id.to_string_lossy())),
            _ => None,
        }
    };

    let mut output_buckets: HashMap<String, (Vec<usize>, usize)> = HashMap::new();
    for (i, (item, _)) in repaired.iter().enumerate() {
        if let Some(k) = output_key_of(item) {
            output_buckets
                .entry(k)
                .or_insert_with(|| (Vec::new(), 0))
                .0
                .push(i);
        }
    }
    let mut claimed: HashSet<usize> = HashSet::new();
    let mut ordered: Vec<(JsonValue, bool)> = Vec::with_capacity(repaired.len());
    let mut idx = 0;
    while idx < repaired.len() {
        if claimed.contains(&idx) {
            idx += 1;
            continue;
        }
        if call_key_of(&repaired[idx].0).is_none() {
            ordered.push(repaired[idx].clone());
            idx += 1;
            continue;
        }
        let mut cursor = idx;
        let mut batch_keys = Vec::new();
        while cursor < repaired.len() {
            let Some(k) = call_key_of(&repaired[cursor].0) else {
                break;
            };
            batch_keys.push(k);
            cursor += 1;
        }
        if !batch_keys.iter().any(|k| synthetic_keys.contains(k)) {
            ordered.extend(repaired[idx..cursor].iter().cloned());
            idx = cursor;
            continue;
        }
        ordered.extend(repaired[idx..cursor].iter().cloned());
        for bk in &batch_keys {
            let Some((indexes, offset)) = output_buckets.get_mut(bk) else {
                continue;
            };
            while *offset < indexes.len() && indexes[*offset] < cursor {
                *offset += 1;
            }
            while *offset < indexes.len() {
                let oi = indexes[*offset];
                *offset += 1;
                if claimed.insert(oi) {
                    ordered.push(repaired[oi].clone());
                    break;
                }
            }
        }
        idx = cursor;
    }
    ordered
}
