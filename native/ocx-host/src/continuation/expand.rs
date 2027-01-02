use std::cmp::Ordering;
use std::collections::HashMap;

use serde_json::{Map, Value};

/// Hard byte cap for canonicalizing any single item (`src/responses/state/replay-fingerprint.ts`).
pub const REPLAY_FINGERPRINT_MAX_BYTES: usize = 8 * 1024;
/// Depth cap preventing pathological nesting from exhausting the canonicalizer.
pub const REPLAY_FINGERPRINT_MAX_DEPTH: usize = 64;

/// Compare two strings in JavaScript UTF-16 code unit order (`Array.prototype.sort()`).
pub(crate) fn cmp_utf16(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

/// Canonical, order-stable fingerprint matching `replayItemFingerprint` in
/// `src/responses/state/replay-fingerprint.ts`.
pub fn replay_item_fingerprint(item: &Value) -> Option<String> {
    let mut out = String::new();
    let mut bytes = 0usize;
    walk_fingerprint(item, 0, &mut out, &mut bytes).then_some(out)
}

fn push_chunk(text: &str, out: &mut String, bytes: &mut usize) -> bool {
    *bytes = bytes.saturating_add(text.len());
    if *bytes > REPLAY_FINGERPRINT_MAX_BYTES {
        return false;
    }
    out.push_str(text);
    true
}

fn walk_fingerprint(value: &Value, depth: usize, out: &mut String, bytes: &mut usize) -> bool {
    if depth > REPLAY_FINGERPRINT_MAX_DEPTH {
        return false;
    }
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            let encoded = serialize_js_primitive(value);
            push_chunk(&encoded, out, bytes)
        }
        Value::Array(items) => {
            if !push_chunk("[", out, bytes) {
                return false;
            }
            for element in items {
                if !walk_fingerprint(element, depth + 1, out, bytes) {
                    return false;
                }
                if !push_chunk(",", out, bytes) {
                    return false;
                }
            }
            push_chunk("]", out, bytes)
        }
        Value::Object(map) => {
            if !push_chunk("{", out, bytes) {
                return false;
            }
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| cmp_utf16(a, b));
            for key in keys {
                let encoded_key = serde_json::to_string(key).unwrap_or_default();
                if !push_chunk(&encoded_key, out, bytes) {
                    return false;
                }
                if !walk_fingerprint(&map[key], depth + 1, out, bytes) {
                    return false;
                }
                if !push_chunk(",", out, bytes) {
                    return false;
                }
            }
            push_chunk("}", out, bytes)
        }
    }
}

fn serialize_js_primitive(value: &Value) -> String {
    match value {
        Value::Number(n) => {
            if let Some(f) = n.as_f64()
                && f.is_finite()
                && f.fract() == 0.0
                && f.abs() < 9_007_199_254_740_992.0
            {
                let i = f as i64;
                return i.to_string();
            }
            serde_json::to_string(n).unwrap_or_else(|_| "null".to_owned())
        }
        _ => serde_json::to_string(value).unwrap_or_else(|_| "null".to_owned()),
    }
}

/// Non-empty provider-issued `id` or `call_id` on an item, else `None`.
pub fn provider_issued_identity(item: &Value) -> Option<&str> {
    let obj = item.as_object()?;
    for field in ["id", "call_id"] {
        if let Some(s) = obj.get(field).and_then(Value::as_str)
            && !s.trim().is_empty()
        {
            return Some(s);
        }
    }
    None
}

/// Number of leading stored items the client already carries verbatim, or `0`.
pub fn client_carried_prefix_length(stored: &[Value], client_input: &[Value]) -> usize {
    if stored.is_empty() || client_input.len() < stored.len() {
        return 0;
    }
    for (stored_item, client_item) in stored.iter().zip(client_input.iter()) {
        let Some(stored_print) = replay_item_fingerprint(stored_item) else {
            return 0;
        };
        let Some(client_print) = replay_item_fingerprint(client_item) else {
            return 0;
        };
        if stored_print != client_print {
            return 0;
        }
    }
    stored.len()
}

fn client_tool_output_type(item_type: Option<&str>) -> Option<&'static str> {
    match item_type {
        Some("function_call") => Some("function_call_output"),
        Some("custom_tool_call") => Some("custom_tool_call_output"),
        _ => None,
    }
}

/// Whether `output` contains at least one client-owned pending tool call.
pub fn has_pending_client_tool_call(output: &[Value]) -> bool {
    output.iter().any(|item| {
        item.as_object()
            .and_then(|obj| obj.get("type"))
            .and_then(Value::as_str)
            .and_then(|t| client_tool_output_type(Some(t)))
            .is_some()
    })
}

/// Closed replay gate for unforced `store:false` responses (`src/responses/state/unforced-store-false.ts`).
pub fn allows_unforced_store_false_replay(
    stored: &[Value],
    provider_output_start: Option<usize>,
    client_input: &[Value],
    carried: usize,
) -> bool {
    let Some(anchor) = provider_output_start else {
        return false;
    };
    if anchor > stored.len() {
        return false;
    }
    let mut pending_call_ids: HashMap<&str, &'static str> = HashMap::new();
    for item in &stored[anchor..] {
        if let Some(obj) = item.as_object() {
            let output_type = client_tool_output_type(obj.get("type").and_then(Value::as_str));
            let call_id = obj.get("call_id").and_then(Value::as_str);
            if let (Some(out_ty), Some(cid)) = (output_type, call_id)
                && !cid.is_empty()
            {
                pending_call_ids.insert(cid, out_ty);
            }
        }
    }
    for item in &client_input[..carried.min(client_input.len())] {
        if let Some(obj) = item.as_object() {
            let call_id = obj.get("call_id").and_then(Value::as_str);
            let ty = obj.get("type").and_then(Value::as_str);
            if let (Some(cid), Some(t)) = (call_id, ty)
                && pending_call_ids.get(cid).copied() == Some(t)
            {
                pending_call_ids.remove(cid);
            }
        }
    }
    client_input[carried.min(client_input.len())..]
        .iter()
        .any(|item| {
            let Some(obj) = item.as_object() else {
                return false;
            };
            let call_id = obj.get("call_id").and_then(Value::as_str);
            let ty = obj.get("type").and_then(Value::as_str);
            match (call_id, ty) {
                (Some(cid), Some(t)) => pending_call_ids.get(cid).copied() == Some(t),
                _ => false,
            }
        })
}

/// Normalize a Responses request `input` field into an item vector (`inputItems` in `state.ts`).
pub fn input_items(input: Option<&Value>) -> Vec<Value> {
    match input {
        None => Vec::new(),
        Some(Value::Array(items)) => items.clone(),
        Some(Value::String(text)) => {
            let mut obj = Map::new();
            obj.insert("role".to_owned(), Value::String("user".to_owned()));
            obj.insert("content".to_owned(), Value::String(text.clone()));
            vec![Value::Object(obj)]
        }
        Some(other) => vec![other.clone()],
    }
}

/// Validate `loweredAgentIndices` against `items` (`restoreLoweredAgentMessages` in `item-provenance.ts`).
pub fn validate_lowered_agent_indices(items: &[Value], indices: Option<&Value>) -> bool {
    let Some(raw) = indices else {
        return true;
    };
    let Some(arr) = raw.as_array() else {
        return false;
    };
    if arr.len() > items.len() {
        return false;
    }
    for idx_val in arr {
        let Some(idx) = idx_val.as_u64() else {
            return false;
        };
        let Ok(idx) = usize::try_from(idx) else {
            return false;
        };
        let Some(item) = items.get(idx).and_then(Value::as_object) else {
            return false;
        };
        if item.get("type").and_then(Value::as_str) != Some("message")
            || item.get("role").and_then(Value::as_str) != Some("user")
        {
            return false;
        }
    }
    true
}

/// Result of expanding stored continuation history onto an inbound Responses request body.
#[derive(Debug, Clone, PartialEq)]
pub struct ExpandedResponseInput {
    pub body: Map<String, Value>,
    pub prefix_length: usize,
    pub overlap: bool,
    pub modified: bool,
}

/// Expand stored continuation items onto `request` without duplicating client-resent history.
/// Matches `expandStoredResponseInput` in `src/responses/state/replay-input.ts`.
pub fn expand_stored_response_input(
    request: &Map<String, Value>,
    client_input: &[Value],
    stored: &[Value],
    provider_output_start: Option<usize>,
    unforced_store_false: bool,
) -> ExpandedResponseInput {
    let carried = client_carried_prefix_length(stored, client_input);
    if unforced_store_false
        && !allows_unforced_store_false_replay(stored, provider_output_start, client_input, carried)
    {
        return ExpandedResponseInput {
            body: request.clone(),
            prefix_length: 0,
            overlap: false,
            modified: false,
        };
    }
    if let Some(anchor) = provider_output_start
        && carried == stored.len()
        && carried > anchor
        && stored[anchor..carried]
            .iter()
            .any(|item| provider_issued_identity(item).is_some())
    {
        return ExpandedResponseInput {
            body: request.clone(),
            prefix_length: carried,
            overlap: true,
            modified: true,
        };
    }
    let mut expanded = request.clone();
    let mut combined = Vec::with_capacity(stored.len() + client_input.len());
    combined.extend_from_slice(stored);
    combined.extend_from_slice(client_input);
    expanded.insert("input".to_owned(), Value::Array(combined));
    ExpandedResponseInput {
        body: expanded,
        prefix_length: stored.len(),
        overlap: false,
        modified: true,
    }
}
