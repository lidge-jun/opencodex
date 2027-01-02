//! Responses passthrough Groups A (`up.edit.history`) and B (`up.edit.pairing`).
#![forbid(unsafe_code)]

use crate::envelopes::js_trim;
use crate::json_doc::{JsString, JsonDoc, JsonObject, JsonValue};
use crate::responses::adjacency::normalize_responses_tool_result_adjacency;
use crate::responses::pairing::{
    annotate_empty_responses_tool_outputs, repair_orphaned_input_items,
};
use crate::responses::{
    EffortAction, PipelineConfig, PipelineState, StageControl, StageGroup, TierDecision, blocked,
    has_compaction_checkpoint_in_input, make_input_text_part, make_user_message,
};

pub use crate::responses::pairing::EMPTY_TOOL_OUTPUT_ANNOTATION;

pub const NEUTRAL_IDENTITY_LINE: &str =
    "You are a coding agent. Do not claim to be GPT-5 or to be made by OpenAI.";
const PERSISTENT_WIRE_EFFORT: &str = "disabled";

pub fn run_group_a(
    doc: &mut JsonDoc,
    config: &PipelineConfig,
    state: &mut PipelineState,
) -> StageControl {
    // A1: markCompactionBudgetCandidates — no JSON mutation; E1 blocks only if checkpoints exist.
    // A2: tagHistoricalInputItems
    if let Some(prefix_len) = config.replay_prefix_len
        && prefix_len > 0
        && let Some(input) = doc.get("input").and_then(JsonValue::as_array)
    {
        state.historical_provenance = Some((0..input.len()).map(|i| i < prefix_len).collect());
    }
    // A3: stripPreviousResponseId
    if config.forward || config.previous_response_input_expanded {
        let _ = doc.remove("previous_response_id");
    }
    // A4: normalizeMuseToolCatalog
    if config.is_meta_ai_destination {
        return blocked(
            "A4:normalize_muse_tool_catalog",
            StageGroup::A,
            "Meta AI Responses tool catalog normalization requires Layer-2 custom-tool compatibility",
        );
    }
    // A5: normalizeRoutedAgentMessages
    if !config.forward {
        normalize_routed_agent_messages(doc, config.is_xai_destination);
    }
    // A6: repairIdentityInResponsesBody
    repair_identity_in_responses_body(doc, config.forward, &config.model_id, state);
    // A7: mapRoutedResponsesReasoningEffort
    if let Some(ctrl) = apply_reasoning_effort(doc, config) {
        return ctrl;
    }
    // A8: withPersistentModeInput
    if let Some(ctrl) = apply_persistent_mode_input(doc, config, state) {
        return ctrl;
    }
    // A9: applyTierDecisionToResponsesBody
    apply_tier_decision(doc, config.tier_decision.as_ref());
    StageControl::Continue
}

pub fn run_group_b(
    doc: &mut JsonDoc,
    config: &PipelineConfig,
    state: &mut PipelineState,
) -> StageControl {
    // B1: stripStatefulResponsesParams
    if config.stateless {
        strip_stateful_responses_params(doc);
    }
    // B2: annotateEmptyResponsesToolOutputs
    if config.annotate_empty_tool_outputs {
        annotate_empty_responses_tool_outputs(doc);
    }
    let synthesize = !config.forward && (config.stateless || config.requires_paired_tool_results);
    if config.forward || config.stateless || config.requires_paired_tool_results {
        // B3: frameCompactionHistory (pre-repair)
        if !config.compaction_request
            && !config.is_openai_operated
            && doc.root().is_object()
            && has_compaction_checkpoint_in_input(doc)
        {
            return blocked(
                "B3:frame_compaction_history_pre_repair",
                StageGroup::B,
                "compaction history framing requires Layer-2 framing engine",
            );
        }
        // B4: repairOrphanedInputItems
        let unexpanded_miss = config.unexpanded_miss();
        let repair_orphan_outputs = config.forward || config.stateless || !unexpanded_miss;
        repair_orphaned_input_items(
            doc,
            unexpanded_miss,
            synthesize,
            repair_orphan_outputs,
            state,
        );
    }
    // B5: dropResponsesReasoningInputItems
    if config.drop_responses_reasoning_items {
        drop_responses_reasoning_input_items(doc, state);
    }
    // B6: normalizeResponsesToolResultAdjacency
    if config.requires_adjacent_tool_results {
        normalize_responses_tool_result_adjacency(doc, state);
    }
    StageControl::Continue
}

fn normalize_routed_agent_messages(doc: &mut JsonDoc, allow_string_content: bool) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        if obj.get("type").and_then(JsonValue::as_str) != Some("agent_message") {
            continue;
        }
        let converted_content: Vec<JsonValue> = match obj.get("content") {
            Some(JsonValue::String(s))
                if allow_string_content && !js_trim(&s.to_string_lossy()).is_empty() =>
            {
                vec![make_input_text_part(s.clone())]
            }
            Some(JsonValue::Array(parts)) if !parts.is_empty() => parts.clone(),
            _ => continue,
        };
        let all_supported = converted_content.iter().all(|part| {
            part.as_object()
                .and_then(|p| p.get("type"))
                .and_then(JsonValue::as_str)
                .is_some_and(|t| matches!(t, "input_text" | "input_image" | "input_file"))
        });
        if !all_supported {
            continue;
        }
        let mut identities = JsonObject::new();
        for key in ["author", "recipient"] {
            if let Some(val) = obj.get(key).and_then(JsonValue::as_js_str) {
                identities.set(key, JsonValue::String(val.clone()));
            }
        }
        let mut content = Vec::with_capacity(converted_content.len() + 1);
        if !identities.is_empty() {
            let text = format!(
                "Agent message {}",
                JsonValue::Object(identities).to_json_string()
            );
            content.push(make_input_text_part(text));
        }
        content.extend(converted_content);
        *item = make_user_message(content);
    }
}

fn safe_routed_model_identity(model_name: &str) -> Option<&str> {
    let trimmed = js_trim(model_name);
    if trimmed.is_empty() || trimmed.encode_utf16().count() > 128 {
        return None;
    }
    for b in trimmed.bytes() {
        if !is_routed_id_char(b) {
            return None;
        }
    }
    Some(trimmed)
}

fn routed_identity_line(model_name: &str) -> String {
    match safe_routed_model_identity(model_name) {
        Some(id) => format!(
            "You are a coding agent powered by the {id}. If asked which model you are, identify as {id}. Do not claim to be a different model or to have a different creator."
        ),
        None => "You are a coding agent powered by the configured model. If asked which model you are, identify as configured model. Do not claim to be GPT-5 or made by OpenAI.".to_owned(),
    }
}

fn is_routed_id_char(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'.' | b'_' | b'/' | b'@' | b':' | b'+' | b'-' | b'[' | b']' | b'~'
        )
}

fn match_id_before_boundary(rest: &str, boundary: &str) -> Option<usize> {
    if rest.starts_with("configured model")
        && rest["configured model".len()..].starts_with(boundary)
    {
        return Some("configured model".len());
    }
    let max_len = rest.bytes().take_while(|&b| is_routed_id_char(b)).count();
    let mut len = max_len;
    while len > 0 {
        if rest[len..].starts_with(boundary) {
            return Some(len);
        }
        len -= 1;
    }
    None
}

fn match_routed_identity_at(text: &str, start: usize) -> Option<usize> {
    const P1: &str = "You are a coding agent powered by the ";
    const P2: &str = ". If asked which model you are, identify as ";
    const P3: &str = ". Do not claim to be ";
    const S1: &str = "a different model or to have a different creator.";
    const S2: &str = "GPT-5 or made by OpenAI.";

    let rest = text.get(start..)?;
    let after_p1 = rest.strip_prefix(P1)?;
    let mut pos = P1.len();

    pos += match_id_before_boundary(after_p1, P2)?;

    let after_id1 = rest.get(pos..)?.strip_prefix(P2)?;
    pos += P2.len();

    pos += match_id_before_boundary(after_id1, P3)?;

    let after_p3 = rest.get(pos..)?.strip_prefix(P3)?;
    pos += P3.len();
    if after_p3.starts_with(S1) {
        Some(start + pos + S1.len())
    } else if after_p3.starts_with(S2) {
        Some(start + pos + S2.len())
    } else {
        None
    }
}

fn replace_routed_identity(text: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if text[i..].starts_with("You are a coding agent powered by the ")
            && let Some(end) = match_routed_identity_at(text, i)
        {
            out.push_str(replacement);
            i = end;
            continue;
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn has_routed_identity(text: &str) -> bool {
    if text.contains(NEUTRAL_IDENTITY_LINE) {
        return true;
    }
    let mut offset = 0;
    while let Some(rel) = text[offset..].find("You are a coding agent powered by the ") {
        let pos = offset + rel;
        if match_routed_identity_at(text, pos).is_some() {
            return true;
        }
        offset = pos + 1;
    }
    false
}

fn collapse_triple_newlines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut run = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            run += 1;
            if run <= 2 {
                out.push('\n');
            }
        } else {
            run = 0;
            out.push(ch);
        }
    }
    out
}

fn repair_identity_text(text: &str, forward: bool, model_id: &str) -> Option<String> {
    if !has_routed_identity(text) {
        return None;
    }
    let next = if forward {
        let stripped = replace_routed_identity(text, "").replace(NEUTRAL_IDENTITY_LINE, "");
        let collapsed = collapse_triple_newlines(&stripped);
        js_trim(&collapsed).to_owned()
    } else {
        let replacement = routed_identity_line(model_id);
        let named = text.replace(NEUTRAL_IDENTITY_LINE, &replacement);
        replace_routed_identity(&named, &replacement)
    };
    if next == text { None } else { Some(next) }
}

fn is_empty_text_part(part: &JsonValue) -> bool {
    part.as_object()
        .and_then(|o| o.get("text"))
        .and_then(JsonValue::as_js_str)
        .is_some_and(JsString::is_empty)
}

fn repair_identity_js_string(value: &JsString, forward: bool, model_id: &str) -> Option<JsString> {
    if let Some(utf8) = value.as_str() {
        return repair_identity_text(utf8, forward, model_id).map(JsString::from);
    }
    let units = value.as_utf16()?;
    let mut chunks: Vec<Result<String, u16>> = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    while i < units.len() {
        let u = units[i];
        if (0xD800..=0xDBFF).contains(&u) {
            if let Some(&next) = units.get(i + 1)
                && (0xDC00..=0xDFFF).contains(&next)
            {
                let scalar = 0x10000 + ((u32::from(u) - 0xD800) << 10) + (u32::from(next) - 0xDC00);
                if let Some(ch) = char::from_u32(scalar) {
                    cur.push(ch);
                }
                i += 2;
                continue;
            }
            if !cur.is_empty() {
                chunks.push(Ok(std::mem::take(&mut cur)));
            }
            chunks.push(Err(u));
            i += 1;
        } else if (0xDC00..=0xDFFF).contains(&u) {
            if !cur.is_empty() {
                chunks.push(Ok(std::mem::take(&mut cur)));
            }
            chunks.push(Err(u));
            i += 1;
        } else {
            if let Some(ch) = char::from_u32(u32::from(u)) {
                cur.push(ch);
            }
            i += 1;
        }
    }
    if !cur.is_empty() {
        chunks.push(Ok(cur));
    }
    if !chunks
        .iter()
        .any(|c| matches!(c, Ok(s) if has_routed_identity(s)))
    {
        return None;
    }
    let mut out_units: Vec<u16> = Vec::with_capacity(units.len());
    for chunk in chunks {
        match chunk {
            Err(surr) => out_units.push(surr),
            Ok(seg) => {
                let replaced = if forward {
                    let s = replace_routed_identity(&seg, "").replace(NEUTRAL_IDENTITY_LINE, "");
                    collapse_triple_newlines(&s)
                } else {
                    let rep = routed_identity_line(model_id);
                    let named = seg.replace(NEUTRAL_IDENTITY_LINE, &rep);
                    replace_routed_identity(&named, &rep)
                };
                out_units.extend(replaced.encode_utf16());
            }
        }
    }
    if forward {
        while out_units
            .first()
            .and_then(|&u| char::from_u32(u32::from(u)))
            .is_some_and(crate::envelopes::is_js_whitespace)
        {
            out_units.remove(0);
        }
        while out_units
            .last()
            .and_then(|&u| char::from_u32(u32::from(u)))
            .is_some_and(crate::envelopes::is_js_whitespace)
        {
            out_units.pop();
        }
    }
    let next = JsString::from_utf16(out_units);
    if &next == value { None } else { Some(next) }
}

fn repair_identity_in_responses_body(
    doc: &mut JsonDoc,
    forward: bool,
    model_id: &str,
    state: &mut PipelineState,
) {
    let Some(root) = doc.root_mut().as_object_mut() else {
        return;
    };
    let mut drop_instructions = false;
    if let Some(instr) = root.get("instructions").and_then(JsonValue::as_js_str)
        && let Some(next) = repair_identity_js_string(instr, forward, model_id)
    {
        if next.is_empty() {
            drop_instructions = true;
        } else {
            root.set("instructions", JsonValue::String(next));
        }
    }
    if drop_instructions {
        root.remove("instructions");
    }

    if let Some(input) = root.get_mut("input").and_then(JsonValue::as_array_mut) {
        let prov_in = state.historical_provenance.as_deref();
        let mut next_input = Vec::with_capacity(input.len());
        let mut next_prov = Vec::with_capacity(input.len());
        let mut input_changed = false;
        for (idx, item) in input.iter().enumerate() {
            let hist = prov_in.and_then(|p| p.get(idx).copied()).unwrap_or(false);
            let Some(msg) = item.as_object() else {
                next_input.push(item.clone());
                next_prov.push(hist);
                continue;
            };
            let ty = msg.get("type").and_then(JsonValue::as_str);
            let role = msg.get("role").and_then(JsonValue::as_str);
            if !(ty.is_none() || ty == Some("message"))
                || !matches!(role, Some("developer" | "system"))
            {
                next_input.push(item.clone());
                next_prov.push(hist);
                continue;
            }
            if let Some(content_js) = msg.get("content").and_then(JsonValue::as_js_str) {
                if let Some(next) = repair_identity_js_string(content_js, forward, model_id) {
                    input_changed = true;
                    if !next.is_empty() {
                        let mut updated = msg.clone();
                        updated.set("content", JsonValue::String(next));
                        next_input.push(JsonValue::Object(updated));
                        next_prov.push(hist);
                    }
                } else {
                    next_input.push(item.clone());
                    next_prov.push(hist);
                }
                continue;
            }
            let Some(parts) = msg.get("content").and_then(JsonValue::as_array) else {
                next_input.push(item.clone());
                next_prov.push(hist);
                continue;
            };
            let mut part_changed = false;
            let mut next_parts = Vec::with_capacity(parts.len());
            for part in parts {
                if let Some(pobj) = part.as_object()
                    && let Some(text) = pobj.get("text").and_then(JsonValue::as_js_str)
                    && let Some(next) = repair_identity_js_string(text, forward, model_id)
                {
                    part_changed = true;
                    let mut p = pobj.clone();
                    p.set("text", JsonValue::String(next));
                    next_parts.push(JsonValue::Object(p));
                } else {
                    next_parts.push(part.clone());
                }
            }
            if !part_changed {
                next_input.push(item.clone());
                next_prov.push(hist);
                continue;
            }
            input_changed = true;
            if !next_parts.iter().all(is_empty_text_part) {
                let mut updated = msg.clone();
                updated.set("content", JsonValue::Array(next_parts));
                next_input.push(JsonValue::Object(updated));
                next_prov.push(hist);
            }
        }
        if input_changed {
            *input = next_input;
            if state.historical_provenance.is_some() {
                state.historical_provenance = Some(next_prov);
            }
        }
    }
}

fn apply_reasoning_effort(doc: &mut JsonDoc, config: &PipelineConfig) -> Option<StageControl> {
    let reasoning = doc.get("reasoning").and_then(JsonValue::as_object)?;
    let current_effort = reasoning.get("effort").and_then(JsonValue::as_str);
    let is_persistent = current_effort == Some(PERSISTENT_WIRE_EFFORT);
    let Some(action) = &config.reasoning_effort_action else {
        if config.forward && !is_persistent {
            return None;
        }
        return Some(blocked(
            "A7:map_routed_responses_reasoning_effort",
            StageGroup::A,
            "reasoning effort mapping requires catalog/provider effort ladder resolution",
        ));
    };
    match action {
        EffortAction::Keep => None,
        EffortAction::Set(mapped) => {
            if current_effort != Some(mapped.as_str())
                && let Some(r) = doc.get_mut("reasoning").and_then(JsonValue::as_object_mut)
            {
                r.set("effort", JsonValue::from(mapped.as_str()));
            }
            None
        }
        EffortAction::OmitEffort => {
            if let Some(r) = doc.get_mut("reasoning").and_then(JsonValue::as_object_mut) {
                r.remove("effort");
                if r.is_empty() {
                    let _ = doc.remove("reasoning");
                }
            }
            None
        }
    }
}

fn apply_persistent_mode_input(
    doc: &mut JsonDoc,
    config: &PipelineConfig,
    state: &mut PipelineState,
) -> Option<StageControl> {
    if !(config.anthropic_inbound && config.is_canonical_forward) {
        return None;
    }
    let is_persistent = doc
        .get("reasoning")
        .and_then(JsonValue::as_object)
        .and_then(|r| r.get("effort"))
        .and_then(JsonValue::as_str)
        == Some(PERSISTENT_WIRE_EFFORT);
    if !is_persistent || doc.get("input").and_then(JsonValue::as_array).is_none() {
        return None;
    }
    let Some(texts) = &config.persistent_mode_texts else {
        return Some(blocked(
            "A8:with_persistent_mode_input",
            StageGroup::A,
            "persistent mode input requires catalog templates and wall clock",
        ));
    };
    if texts.is_empty() {
        return None;
    }
    let input = doc.get_mut("input").and_then(JsonValue::as_array_mut)?;
    let mut at = 0;
    while at < input.len()
        && input[at]
            .as_object()
            .and_then(|o| o.get("role"))
            .and_then(JsonValue::as_str)
            == Some("developer")
    {
        at += 1;
    }
    let mut inserted = Vec::with_capacity(texts.len());
    for text in texts {
        let mut msg = JsonObject::new();
        msg.set("type", JsonValue::from("message"));
        msg.set("role", JsonValue::from("developer"));
        msg.set(
            "content",
            JsonValue::Array(vec![make_input_text_part(text.as_str())]),
        );
        inserted.push(JsonValue::Object(msg));
    }
    let tail = input.split_off(at);
    input.extend(inserted);
    input.extend(tail);
    if let Some(prov) = &mut state.historical_provenance {
        let prov_tail = prov.split_off(at.min(prov.len()));
        prov.extend(std::iter::repeat_n(false, texts.len()));
        prov.extend(prov_tail);
    }
    None
}

fn apply_tier_decision(doc: &mut JsonDoc, decision: Option<&TierDecision>) {
    let Some(decision) = decision else { return };
    if !doc.root().is_object() {
        return;
    }
    match decision {
        TierDecision::ForwardCaller => {}
        TierDecision::Set(value) => {
            let _ = doc.set("service_tier", JsonValue::from(value.as_str()));
        }
        TierDecision::Strip => {
            let _ = doc.remove("service_tier");
        }
    }
}

fn strip_stateful_responses_params(doc: &mut JsonDoc) {
    let Some(root) = doc.root_mut().as_object_mut() else {
        return;
    };
    const DROP: [&str; 5] = [
        "previous_response_id",
        "conversation",
        "background",
        "metadata",
        "prompt",
    ];
    let present = DROP.iter().any(|k| root.contains_key(k));
    if !present && root.get("store") == Some(&JsonValue::Bool(false)) {
        return;
    }
    for k in DROP {
        root.remove(k);
    }
    root.set("store", JsonValue::Bool(false));
}

fn drop_responses_reasoning_input_items(doc: &mut JsonDoc, state: &mut PipelineState) {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return;
    };
    let has_reasoning = input.iter().any(|item| {
        item.as_object()
            .and_then(|o| o.get("type"))
            .and_then(JsonValue::as_str)
            == Some("reasoning")
    });
    if !has_reasoning {
        return;
    }
    let prov_in = state.historical_provenance.as_deref();
    let mut kept = Vec::with_capacity(input.len());
    let mut kept_prov = Vec::with_capacity(input.len());
    for (i, item) in input.iter().enumerate() {
        if item
            .as_object()
            .and_then(|o| o.get("type"))
            .and_then(JsonValue::as_str)
            == Some("reasoning")
        {
            continue;
        }
        kept.push(item.clone());
        kept_prov.push(prov_in.and_then(|p| p.get(i).copied()).unwrap_or(false));
    }
    let _ = doc.set("input", JsonValue::Array(kept));
    if state.historical_provenance.is_some() {
        state.historical_provenance = Some(kept_prov);
    }
}
