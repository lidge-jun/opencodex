//! Reasoning input sanitization, bare tool-call reasoning backfill, and reasoning summary/verbosity policy.
#![forbid(unsafe_code)]

use std::collections::HashSet;

use crate::envelopes::{
    OCX_REASONING_PREFIX, decode_reasoning_envelope_js, is_reasoning_display_copy,
    js_starts_with_ascii,
};
use crate::json_doc::{JsonDoc, JsonObject, JsonValue};
use crate::responses::PipelineState;

fn has_plaintext_reasoning_content(content: Option<&JsonValue>) -> bool {
    content.and_then(JsonValue::as_array).is_some_and(|arr| {
        arr.iter().any(|part| {
            part.as_object().is_some_and(|p| {
                p.get("type").and_then(JsonValue::as_str) == Some("reasoning_text")
                    && p.get("text")
                        .and_then(JsonValue::as_js_str)
                        .is_some_and(|s| !s.is_empty())
            })
        })
    })
}

fn plaintext_reasoning_backfill(rec: &JsonObject) -> Vec<JsonValue> {
    let mut from_summary = Vec::new();
    if let Some(summary) = rec.get("summary").and_then(JsonValue::as_array) {
        for part in summary {
            if let Some(pobj) = part.as_object()
                && pobj.get("type").and_then(JsonValue::as_str) == Some("summary_text")
                && let Some(text) = pobj.get("text").and_then(JsonValue::as_js_str)
                && !text.is_empty()
            {
                let mut rt = JsonObject::new();
                rt.set("type", JsonValue::from("reasoning_text"));
                rt.set("text", JsonValue::String(text.clone()));
                from_summary.push(JsonValue::Object(rt));
            }
        }
    }
    if from_summary.is_empty() {
        let mut rt = JsonObject::new();
        rt.set("type", JsonValue::from("reasoning_text"));
        rt.set("text", JsonValue::from(" "));
        vec![JsonValue::Object(rt)]
    } else {
        from_summary
    }
}

fn is_model_tool_call_type(ty: &str) -> bool {
    matches!(
        ty,
        "function_call"
            | "custom_tool_call"
            | "local_shell_call"
            | "shell_call"
            | "computer_call"
            | "apply_patch_call"
    )
}

fn is_assistant_turn_item(item: &JsonValue) -> bool {
    let Some(obj) = item.as_object() else {
        return false;
    };
    let ty = match obj.get("type").and_then(JsonValue::as_str) {
        Some(t) => t,
        None if obj.contains_key("role") => "message",
        None => return false,
    };
    if ty == "reasoning" {
        return true;
    }
    if ty == "message" {
        return obj.get("role").and_then(JsonValue::as_str) == Some("assistant");
    }
    ty.ends_with("_call")
}

fn backfill_bare_tool_call_turn_reasoning(input: &[JsonValue]) -> Option<Vec<JsonValue>> {
    let mut bare_starts: HashSet<usize> = HashSet::new();
    let mut turn_start: Option<usize> = None;
    let mut has_reasoning = false;
    let mut has_tool_call = false;
    let close = |ts: &mut Option<usize>, hr: &mut bool, ht: &mut bool, out: &mut HashSet<usize>| {
        if let Some(start) = *ts
            && *ht
            && !*hr
        {
            out.insert(start);
        }
        *ts = None;
        *hr = false;
        *ht = false;
    };
    for (i, item) in input.iter().enumerate() {
        if !is_assistant_turn_item(item) {
            close(
                &mut turn_start,
                &mut has_reasoning,
                &mut has_tool_call,
                &mut bare_starts,
            );
            continue;
        }
        if turn_start.is_none() {
            turn_start = Some(i);
        }
        if let Some(ty) = item
            .as_object()
            .and_then(|o| o.get("type"))
            .and_then(JsonValue::as_str)
        {
            if ty == "reasoning" {
                has_reasoning = true;
            }
            if is_model_tool_call_type(ty) {
                has_tool_call = true;
            }
        }
    }
    close(
        &mut turn_start,
        &mut has_reasoning,
        &mut has_tool_call,
        &mut bare_starts,
    );
    if bare_starts.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(input.len() + bare_starts.len());
    for (i, item) in input.iter().enumerate() {
        if bare_starts.contains(&i) {
            let mut rt = JsonObject::new();
            rt.set("type", JsonValue::from("reasoning_text"));
            rt.set("text", JsonValue::from(" "));
            let mut r = JsonObject::new();
            r.set("type", JsonValue::from("reasoning"));
            r.set("summary", JsonValue::Array(Vec::new()));
            r.set("content", JsonValue::Array(vec![JsonValue::Object(rt)]));
            out.push(JsonValue::Object(r));
        }
        out.push(item.clone());
    }
    Some(out)
}

pub(crate) fn sanitize_reasoning_input_content(
    doc: &mut JsonDoc,
    preserve_raw_reasoning_content: bool,
    drop_null_content_channel: bool,
    strip_encrypted_content: bool,
    drop_foreign_item_id: bool,
    require_plaintext_reasoning: bool,
    state: &mut PipelineState,
) {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return;
    };
    let mut changed = false;
    let mut blanked_plaintext = false;
    let mut next_input = Vec::with_capacity(input.len());
    for item in input {
        let Some(orig) = item.as_object() else {
            next_input.push(item.clone());
            continue;
        };
        if orig.get("type").and_then(JsonValue::as_str) != Some("reasoning") {
            next_input.push(item.clone());
            continue;
        }
        let mut rec = orig.clone();
        if let Some(enc) = orig.get("encrypted_content").and_then(JsonValue::as_js_str)
            && js_starts_with_ascii(enc, OCX_REASONING_PREFIX)
            && orig
                .get("summary")
                .and_then(JsonValue::as_array)
                .is_some_and(|s| !s.is_empty())
            && let Some(env) = decode_reasoning_envelope_js(enc)
            && let Some(txt) = &env.txt
            && is_reasoning_display_copy(orig, Some(Some(&env)))
        {
            rec.set("summary", JsonValue::Array(Vec::new()));
            if !has_plaintext_reasoning_content(orig.get("content")) {
                let mut rt = JsonObject::new();
                rt.set("type", JsonValue::from("reasoning_text"));
                rt.set("text", JsonValue::String(txt.clone()));
                rec.set("content", JsonValue::Array(vec![JsonValue::Object(rt)]));
            }
        }
        let has_raw_content = rec
            .get("content")
            .and_then(JsonValue::as_array)
            .is_some_and(|a| !a.is_empty());
        let has_ocx_envelope = rec
            .get("encrypted_content")
            .and_then(JsonValue::as_js_str)
            .is_some_and(|s| js_starts_with_ascii(s, OCX_REASONING_PREFIX));
        let has_output_status = rec.contains_key("status");
        let has_encrypted = rec.contains_key("encrypted_content");
        let missing_summary = !rec.contains_key("summary");
        let do_strip_enc = has_ocx_envelope || (strip_encrypted_content && has_encrypted);
        let do_drop_id = drop_foreign_item_id && rec.contains_key("id");
        let do_drop_null_content = drop_null_content_channel
            && rec.contains_key("content")
            && rec.get("content").and_then(JsonValue::as_array).is_none();
        let blank_content = !do_drop_null_content
            && !preserve_raw_reasoning_content
            && (has_raw_content || has_ocx_envelope);
        let missing_plaintext =
            require_plaintext_reasoning && !has_plaintext_reasoning_content(rec.get("content"));

        if !blank_content
            && !has_output_status
            && !do_strip_enc
            && !do_drop_null_content
            && !missing_summary
            && !do_drop_id
            && !missing_plaintext
        {
            next_input.push(item.clone());
            continue;
        }
        changed = true;
        let had_plaintext = has_plaintext_reasoning_content(rec.get("content"));
        if missing_summary {
            rec.set("summary", JsonValue::Array(Vec::new()));
        }
        if do_drop_null_content {
            rec.remove("content");
        }
        if has_output_status {
            rec.remove("status");
        }
        if do_strip_enc {
            rec.remove("encrypted_content");
        }
        if do_drop_id {
            rec.remove("id");
        }
        if blank_content {
            if had_plaintext {
                blanked_plaintext = true;
            }
            rec.set("content", JsonValue::Array(Vec::new()));
        }
        if missing_plaintext {
            let backfill = plaintext_reasoning_backfill(&rec);
            rec.set("content", JsonValue::Array(backfill));
        }
        next_input.push(JsonValue::Object(rec));
    }
    if blanked_plaintext {
        state.plaintext_reasoning_blanked = true;
    }
    if require_plaintext_reasoning
        && let Some(backfilled) = backfill_bare_tool_call_turn_reasoning(&next_input)
    {
        next_input = backfilled;
        changed = true;
    }
    if changed {
        let _ = doc.set("input", JsonValue::Array(next_input));
    }
}

pub(crate) fn normalize_configured_reasoning_summary_delivery(doc: &mut JsonDoc, delivery: &str) {
    let Some(so) = doc
        .get_mut("stream_options")
        .and_then(JsonValue::as_object_mut)
    else {
        return;
    };
    if so.contains_key("reasoning_summary_delivery")
        && so
            .get("reasoning_summary_delivery")
            .and_then(JsonValue::as_str)
            != Some(delivery)
    {
        so.set("reasoning_summary_delivery", JsonValue::from(delivery));
    }
}

pub(crate) fn strip_disabled_reasoning_summaries(doc: &mut JsonDoc) {
    let Some(root) = doc.root_mut().as_object_mut() else {
        return;
    };
    let mut changed = false;
    let mut drop_stream_options = false;
    if let Some(so) = root
        .get_mut("stream_options")
        .and_then(JsonValue::as_object_mut)
        && so.contains_key("reasoning_summary_delivery")
    {
        so.remove("reasoning_summary_delivery");
        changed = true;
        if so.is_empty() {
            drop_stream_options = true;
        }
    }
    let mut drop_reasoning = false;
    if let Some(r) = root.get_mut("reasoning").and_then(JsonValue::as_object_mut) {
        let had_s = r.remove("summary").is_some();
        let had_g = r.remove("generate_summary").is_some();
        if had_s || had_g {
            changed = true;
            if r.is_empty() {
                drop_reasoning = true;
            }
        }
    }
    if changed {
        if drop_stream_options
            || root
                .get("stream_options")
                .and_then(JsonValue::as_object)
                .is_none_or(JsonObject::is_empty)
        {
            root.remove("stream_options");
        }
        if drop_reasoning
            || root
                .get("reasoning")
                .and_then(JsonValue::as_object)
                .is_none_or(JsonObject::is_empty)
        {
            root.remove("reasoning");
        }
    }
}

pub(crate) fn strip_disabled_verbosity(doc: &mut JsonDoc) {
    let remove_whole = match doc.get_mut("text").and_then(JsonValue::as_object_mut) {
        Some(t) if t.contains_key("verbosity") => {
            t.remove("verbosity");
            t.is_empty()
        }
        _ => return,
    };
    if remove_whole {
        let _ = doc.remove("text");
    }
}

pub(crate) fn strip_internal_reasoning_enabled(doc: &mut JsonDoc) {
    let remove_whole = match doc.get_mut("reasoning").and_then(JsonValue::as_object_mut) {
        Some(r) if r.contains_key("enabled") => {
            r.remove("enabled");
            r.is_empty()
        }
        _ => return,
    };
    if remove_whole {
        let _ = doc.remove("reasoning");
    }
}
