//! Repeated tool-output merging and adjacent tool-batch normalization.
#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};

use crate::json_doc::{JsString, JsonDoc, JsonValue};
use crate::responses::{PipelineState, make_input_text_part};

pub(crate) fn merge_repeated_responses_tool_outputs(doc: &mut JsonDoc, state: &mut PipelineState) {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return;
    };
    let mut calls: HashMap<String, Vec<usize>> = HashMap::new();
    let mut outputs: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, item) in input.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = obj
            .get("call_id")
            .and_then(JsonValue::as_js_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        match obj.get("type").and_then(JsonValue::as_str) {
            Some("function_call" | "local_shell_call") => {
                calls
                    .entry(format!("function:{}", id.to_string_lossy()))
                    .or_default()
                    .push(i);
            }
            Some("custom_tool_call") => {
                calls
                    .entry(format!("custom:{}", id.to_string_lossy()))
                    .or_default()
                    .push(i);
            }
            Some("function_call_output") => {
                outputs
                    .entry(format!("function:{}", id.to_string_lossy()))
                    .or_default()
                    .push(i);
            }
            Some("custom_tool_call_output") => {
                outputs
                    .entry(format!("custom:{}", id.to_string_lossy()))
                    .or_default()
                    .push(i);
            }
            _ => {}
        }
    }
    let mut merged: HashMap<usize, JsonValue> = HashMap::new();
    let mut dropped: HashSet<usize> = HashSet::new();
    for (key, out_indices) in &outputs {
        if out_indices.len() < 2 {
            continue;
        }
        let Some(call_indices) = calls.get(key) else {
            continue;
        };
        if call_indices.len() != 1 || out_indices[0] < call_indices[0] {
            continue;
        }
        let mut all_str = true;
        let mut readable = true;
        for &oi in out_indices {
            match input[oi].as_object().and_then(|o| o.get("output")) {
                Some(JsonValue::String(_)) => {}
                Some(JsonValue::Array(_)) => all_str = false,
                _ => {
                    readable = false;
                    break;
                }
            }
        }
        if !readable {
            continue;
        }
        let joined = if all_str {
            let parts: Vec<String> = out_indices
                .iter()
                .filter_map(|&oi| input[oi].as_object()?.get("output")?.as_js_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
            JsonValue::from(parts.join("\n\n"))
        } else {
            let mut parts = Vec::new();
            for &oi in out_indices {
                match input[oi].as_object().and_then(|o| o.get("output")) {
                    Some(JsonValue::Array(arr)) => parts.extend(arr.iter().cloned()),
                    Some(JsonValue::String(s)) if !s.is_empty() => {
                        parts.push(make_input_text_part(s.clone()));
                    }
                    _ => {}
                }
            }
            JsonValue::Array(parts)
        };
        let first = out_indices[0];
        let mut first_obj = input[first].as_object().cloned().unwrap_or_default();
        first_obj.set("output", joined);
        merged.insert(first, JsonValue::Object(first_obj));
        for &ri in &out_indices[1..] {
            dropped.insert(ri);
        }
    }
    if merged.is_empty() {
        return;
    }
    let prov_in = state.historical_provenance.as_deref();
    let mut next = Vec::with_capacity(input.len() - dropped.len());
    let mut next_prov = Vec::with_capacity(input.len() - dropped.len());
    for (i, item) in input.iter().enumerate() {
        if dropped.contains(&i) {
            continue;
        }
        next.push(merged.remove(&i).unwrap_or_else(|| item.clone()));
        next_prov.push(prov_in.and_then(|p| p.get(i).copied()).unwrap_or(false));
    }
    let _ = doc.set("input", JsonValue::Array(next));
    if state.historical_provenance.is_some() {
        state.historical_provenance = Some(next_prov);
    }
}

pub(crate) fn normalize_responses_tool_result_adjacency(
    doc: &mut JsonDoc,
    state: &mut PipelineState,
) -> bool {
    merge_repeated_responses_tool_outputs(doc, state);
    normalize_adjacent_tool_batches(doc, state)
}

fn normalize_adjacent_tool_batches(doc: &mut JsonDoc, state: &mut PipelineState) -> bool {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return false;
    };
    let mut shell_ids: HashSet<JsString> = HashSet::new();
    let mut fn_ids: HashSet<JsString> = HashSet::new();
    for item in input {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = obj
            .get("call_id")
            .and_then(JsonValue::as_js_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        match obj.get("type").and_then(JsonValue::as_str) {
            Some("shell_call") => {
                shell_ids.insert(id.clone());
            }
            Some("function_call" | "local_shell_call") => {
                fn_ids.insert(id.clone());
            }
            _ => {}
        }
    }
    let mut calls: HashMap<String, Vec<usize>> = HashMap::new();
    let mut outputs: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, item) in input.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = obj
            .get("call_id")
            .and_then(JsonValue::as_js_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        match obj.get("type").and_then(JsonValue::as_str) {
            Some("function_call" | "local_shell_call") => {
                calls
                    .entry(format!("function:{}", id.to_string_lossy()))
                    .or_default()
                    .push(i);
            }
            Some("custom_tool_call") => {
                calls
                    .entry(format!("custom:{}", id.to_string_lossy()))
                    .or_default()
                    .push(i);
            }
            Some("function_call_output" | "local_shell_call_output") => {
                if shell_ids.contains(id) && !fn_ids.contains(id) {
                    continue;
                }
                outputs
                    .entry(format!("function:{}", id.to_string_lossy()))
                    .or_default()
                    .push(i);
            }
            Some("custom_tool_call_output") => {
                outputs
                    .entry(format!("custom:{}", id.to_string_lossy()))
                    .or_default()
                    .push(i);
            }
            _ => {}
        }
    }
    let mut pairs: Vec<(usize, usize)> = Vec::new();
    for (key, ci) in &calls {
        let Some(oi) = outputs.get(key) else {
            return false;
        };
        if ci.len() != 1 || oi.len() != 1 || oi[0] <= ci[0] {
            return false;
        }
        pairs.push((ci[0], oi[0]));
    }
    for (key, oi) in &outputs {
        let Some(ci) = calls.get(key) else {
            return false;
        };
        if ci.len() != 1 || oi.len() != 1 {
            return false;
        }
    }
    pairs.sort_by_key(|&(c, _)| c);

    let mut moved: HashSet<usize> = HashSet::new();
    let mut batch_at: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut cursor = 0;
    while cursor < pairs.len() {
        let mut group = vec![pairs[cursor]];
        let mut first_out = pairs[cursor].1;
        let mut next = cursor + 1;
        while next < pairs.len() && pairs[next].0 < first_out {
            group.push(pairs[next]);
            first_out = first_out.min(pairs[next].1);
            next += 1;
        }
        for gi in 1..group.len() {
            if group[gi].1 < group[gi - 1].1 {
                return false;
            }
        }
        let batch_indices: Vec<usize> = group
            .iter()
            .map(|&(c, _)| c)
            .chain(group.iter().map(|&(_, o)| o))
            .collect();
        let anchor = group[0].0;
        let already = batch_indices
            .iter()
            .enumerate()
            .all(|(off, &idx)| anchor + off == idx);
        if !already {
            for &idx in &batch_indices {
                moved.insert(idx);
            }
            batch_at.insert(anchor, batch_indices);
        }
        cursor = next;
    }
    if batch_at.is_empty() {
        return false;
    }
    let prov_in = state.historical_provenance.as_deref();
    let mut normalized = Vec::with_capacity(input.len());
    let mut next_prov = Vec::with_capacity(input.len());
    for i in 0..input.len() {
        if let Some(batch) = batch_at.get(&i) {
            for &bi in batch {
                normalized.push(input[bi].clone());
                next_prov.push(prov_in.and_then(|p| p.get(bi).copied()).unwrap_or(false));
            }
        }
        if !moved.contains(&i) {
            normalized.push(input[i].clone());
            next_prov.push(prov_in.and_then(|p| p.get(i).copied()).unwrap_or(false));
        }
    }
    let _ = doc.set("input", JsonValue::Array(normalized));
    if state.historical_provenance.is_some() {
        state.historical_provenance = Some(next_prov);
    }
    true
}
