//! Moonshot / Kimi JSON Schema 2020-12 `$ref` + siblings expansion and MFJS type inference.
//! Mirrors `normalizeMoonshotToolParameters` in `src/adapters/openai-chat/tool-schema.ts`.
//! Operates directly on `ocx_wire::JsonValue` to preserve ECMAScript object key ordering.

use std::collections::{HashMap, HashSet};

use ocx_wire::{JsString, JsonObject, JsonValue};

use crate::quirks::schema::{ensure_root_object_type, lookup_local_json_pointer};

pub const MOONSHOT_MAX_REF_EXPANSIONS: usize = 512;
pub const MOONSHOT_MAX_SCHEMA_DEPTH: usize = 64;
pub const MOONSHOT_MAX_SCHEMA_NODES: usize = 4_096;
pub const MOONSHOT_MAX_INLINED_SCHEMA_BYTES: usize = 1024 * 1024;

const DATA_VALUED_KEYWORDS: &[&str] =
    &["enum", "const", "default", "examples", "dependentRequired"];

const SCHEMA_MAP_KEYWORDS: &[&str] = &[
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
    "dependencies",
];

#[derive(Debug, Clone, Copy)]
enum BoundDir {
    Max,
    Min,
}

fn bound_direction(key: &str) -> Option<BoundDir> {
    match key {
        "minLength" | "minItems" | "minProperties" | "minimum" | "exclusiveMinimum" => {
            Some(BoundDir::Max)
        }
        "maxLength" | "maxItems" | "maxProperties" | "maximum" | "exclusiveMaximum" => {
            Some(BoundDir::Min)
        }
        _ => None,
    }
}

fn intersect_bound(target: &JsonValue, sibling: &JsonValue, dir: BoundDir) -> JsonValue {
    let a = target.as_f64().filter(|n| n.is_finite());
    let b = sibling.as_f64().filter(|n| n.is_finite());
    match (a, b) {
        (None, _) => sibling.clone(),
        (Some(_), None) => target.clone(),
        (Some(x), Some(y)) => match dir {
            BoundDir::Max => JsonValue::Number(x.max(y)),
            BoundDir::Min => JsonValue::Number(x.min(y)),
        },
    }
}

fn union_required(target: Option<&JsonValue>, sibling: &JsonValue) -> JsonValue {
    let (Some(JsonValue::Array(t_arr)), JsonValue::Array(s_arr)) = (target, sibling) else {
        return sibling.clone();
    };
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<JsonValue> = Vec::new();
    for item in t_arr.iter().chain(s_arr.iter()) {
        let key = item.to_json_string();
        if !seen.contains(&key) {
            seen.push(key);
            out.push(item.clone());
        }
    }
    JsonValue::Array(out)
}

fn compose_properties(target: &JsonObject, sibling: &JsonObject) -> JsonObject {
    let mut combined = target.clone();
    for (name, sub) in sibling.iter() {
        let name_str = name.to_string_lossy();
        if let (Some(JsonValue::Object(existing)), JsonValue::Object(sub_obj)) =
            (combined.get(name_str.as_ref()), sub)
        {
            let mut member = existing.clone();
            for (k, v) in sub_obj.iter() {
                let ks = k.to_string_lossy();
                if ks == "required" {
                    let merged_req = union_required(member.get("required"), v);
                    member.set("required", merged_req);
                } else if ks == "properties"
                    && let (Some(JsonValue::Object(m_props)), JsonValue::Object(v_props)) =
                        (member.get("properties"), v)
                {
                    let nested = compose_properties(m_props, v_props);
                    member.set("properties", JsonValue::Object(nested));
                } else if let Some(dir) = bound_direction(ks.as_ref())
                    && let Some(prev) = member.get(ks.as_ref())
                {
                    let bounded = intersect_bound(prev, v, dir);
                    member.set(k.as_ref(), bounded);
                } else {
                    member.set(k.as_ref(), v.clone());
                }
            }
            combined.set(name.as_ref(), JsonValue::Object(member));
        } else {
            combined.set(name.as_ref(), sub.clone());
        }
    }
    combined
}

fn has_non_ref_keys(obj: &JsonObject) -> bool {
    obj.iter().any(|(k, _)| k.as_ref() != "$ref")
}

fn json_quoted_string_bytes(s: &JsString) -> usize {
    let mut bytes = 2usize; // opening and closing quotes
    if let Some(utf8) = s.as_str() {
        for &b in utf8.as_bytes() {
            bytes += match b {
                b'"' | b'\\' | 0x08 | 0x0c | b'\n' | b'\r' | b'\t' => 2,
                0x00..=0x1f => 6, // \u00XX
                _ => 1,
            };
        }
    } else if let Some(units) = s.as_utf16() {
        let mut i = 0;
        while i < units.len() {
            let u = units[i];
            if (0xD800..=0xDBFF).contains(&u)
                && units
                    .get(i + 1)
                    .is_some_and(|&n| (0xDC00..=0xDFFF).contains(&n))
            {
                bytes += 4; // valid surrogate pair encodes to 4 UTF-8 bytes
                i += 2;
            } else if (0xD800..=0xDFFF).contains(&u) {
                bytes += 6; // lone surrogate escaped as \uXXXX
                i += 1;
            } else if u == u16::from(b'"')
                || u == u16::from(b'\\')
                || matches!(u, 0x08 | 0x0c | 0x0a | 0x0d | 0x09)
            {
                bytes += 2;
                i += 1;
            } else if u < 0x20 {
                bytes += 6;
                i += 1;
            } else if let Some(ch) = char::from_u32(u32::from(u)) {
                bytes += ch.len_utf8();
                i += 1;
            } else {
                bytes += 6;
                i += 1;
            }
        }
    }
    bytes
}

/// Iterative, zero-allocation JSON serialized byte counter stopping immediately past `limit`.
pub fn serialized_json_bytes_up_to(value: &JsonValue, limit: usize) -> usize {
    let mut pending: Vec<&JsonValue> = vec![value];
    let mut bytes = 0usize;
    while let Some(item) = pending.pop() {
        if bytes > limit {
            break;
        }
        match item {
            JsonValue::Null => bytes = bytes.saturating_add(4),
            JsonValue::Bool(true) => bytes = bytes.saturating_add(4),
            JsonValue::Bool(false) => bytes = bytes.saturating_add(5),
            JsonValue::Number(_) => {
                bytes = bytes.saturating_add(item.to_json_string().len());
            }
            JsonValue::String(s) => {
                bytes = bytes.saturating_add(json_quoted_string_bytes(s));
            }
            JsonValue::Array(arr) => {
                bytes = bytes.saturating_add(2 + arr.len().saturating_sub(1));
                for child in arr {
                    pending.push(child);
                }
            }
            JsonValue::Object(obj) => {
                bytes = bytes.saturating_add(2 + obj.len().saturating_sub(1));
                for (key, child) in obj.iter() {
                    bytes = bytes.saturating_add(json_quoted_string_bytes(key.as_ref()) + 1);
                    if bytes > limit {
                        break;
                    }
                    pending.push(child);
                }
            }
        }
    }
    bytes
}

#[derive(Debug, Clone)]
pub struct MoonshotInlineByteBudget {
    pub remaining: usize,
}

impl Default for MoonshotInlineByteBudget {
    fn default() -> Self {
        Self {
            remaining: MOONSHOT_MAX_INLINED_SCHEMA_BYTES,
        }
    }
}

struct NormalizeState<'a> {
    active_refs: HashSet<String>,
    inline_size_cache: HashMap<*const JsonValue, usize>,
    inline_byte_budget: &'a mut MoonshotInlineByteBudget,
    remaining_expansions: usize,
    remaining_nodes: usize,
}

fn normalize_keyword_value(
    key: &str,
    value: &JsonValue,
    root: &JsonValue,
    state: &mut NormalizeState<'_>,
    depth: usize,
) -> JsonValue {
    let Some(obj) = value.as_object() else {
        return normalize_node(value, root, state, depth);
    };
    if !SCHEMA_MAP_KEYWORDS.contains(&key) {
        return normalize_node(value, root, state, depth);
    }
    if depth >= MOONSHOT_MAX_SCHEMA_DEPTH || state.remaining_nodes == 0 {
        return JsonValue::Object(JsonObject::new());
    }
    state.remaining_nodes -= 1;
    let mut out = JsonObject::new();
    for (name, member) in obj.iter() {
        let next = normalize_node(member, root, state, depth + 1);
        out.set(name.as_ref(), next);
    }
    JsonValue::Object(out)
}

fn ref_only_object(ref_str: &str) -> JsonValue {
    let mut obj = JsonObject::new();
    obj.set("$ref", JsonValue::from(ref_str));
    JsonValue::Object(obj)
}

fn normalize_node(
    node: &JsonValue,
    root: &JsonValue,
    state: &mut NormalizeState<'_>,
    depth: usize,
) -> JsonValue {
    if let Some(arr) = node.as_array() {
        if depth >= MOONSHOT_MAX_SCHEMA_DEPTH {
            return JsonValue::Array(Vec::new());
        }
        return JsonValue::Array(
            arr.iter()
                .map(|item| normalize_node(item, root, state, depth + 1))
                .collect(),
        );
    }
    let Some(obj) = node.as_object() else {
        return node.clone();
    };
    if depth >= MOONSHOT_MAX_SCHEMA_DEPTH || state.remaining_nodes == 0 {
        return JsonValue::Object(JsonObject::new());
    }
    state.remaining_nodes -= 1;

    if let Some(ref_str) = obj.get("$ref").and_then(JsonValue::as_str)
        && has_non_ref_keys(obj)
    {
        if state.active_refs.contains(ref_str) || state.remaining_expansions == 0 {
            return ref_only_object(ref_str);
        }
        let Some(target) = lookup_local_json_pointer(root, ref_str) else {
            return ref_only_object(ref_str);
        };
        if !target.is_object() {
            return ref_only_object(ref_str);
        }

        let target_ptr = target as *const JsonValue;
        let inline_bytes = match state.inline_size_cache.get(&target_ptr) {
            Some(&cached) => cached,
            None => {
                let measured =
                    serialized_json_bytes_up_to(target, MOONSHOT_MAX_INLINED_SCHEMA_BYTES);
                state.inline_size_cache.insert(target_ptr, measured);
                measured
            }
        };
        if inline_bytes > state.inline_byte_budget.remaining {
            return ref_only_object(ref_str);
        }
        let bytes_before = state.inline_byte_budget.remaining;
        let expansions_before = state.remaining_expansions;
        let nodes_before = state.remaining_nodes;
        state.inline_byte_budget.remaining -= inline_bytes;
        state.remaining_expansions -= 1;
        state.active_refs.insert(ref_str.to_owned());
        let resolved_target = normalize_node(target, root, state, depth + 1);
        state.active_refs.remove(ref_str);

        let nested_charges = bytes_before
            .saturating_sub(inline_bytes)
            .saturating_sub(state.inline_byte_budget.remaining);
        let normalized_bytes = serialized_json_bytes_up_to(&resolved_target, bytes_before);
        let growth_bytes = normalized_bytes.saturating_sub(inline_bytes + nested_charges);
        if growth_bytes > state.inline_byte_budget.remaining {
            state.inline_byte_budget.remaining = bytes_before;
            state.remaining_expansions = expansions_before;
            state.remaining_nodes = nodes_before;
            return ref_only_object(ref_str);
        }
        state.inline_byte_budget.remaining -= growth_bytes;

        let mut merged = resolved_target.as_object().cloned().unwrap_or_default();
        for (k, v) in obj.iter() {
            let ks = k.to_string_lossy();
            if ks == "$ref" {
                continue;
            }
            if DATA_VALUED_KEYWORDS.contains(&ks.as_ref()) {
                merged.set(k.as_ref(), v.clone());
                continue;
            }
            let normalized = normalize_keyword_value(ks.as_ref(), v, root, state, depth + 1);
            if ks == "required" {
                let req = union_required(merged.get("required"), &normalized);
                merged.set("required", req);
            } else if ks == "properties"
                && let (Some(JsonValue::Object(m_props)), JsonValue::Object(n_props)) =
                    (merged.get("properties"), &normalized)
            {
                let composed = compose_properties(m_props, n_props);
                merged.set("properties", JsonValue::Object(composed));
            } else if let Some(dir) = bound_direction(ks.as_ref())
                && let Some(prev) = merged.get(ks.as_ref())
            {
                let bounded = intersect_bound(prev, &normalized, dir);
                merged.set(k.as_ref(), bounded);
            } else {
                merged.set(k.as_ref(), normalized);
            }
        }

        if let Some(JsonValue::Object(ref props)) = merged.get("properties").cloned() {
            let mut updated = props.clone();
            for (prop_name, prop_val) in props.iter() {
                if let Some(prop_obj) = prop_val.as_object()
                    && prop_obj.get("$ref").and_then(JsonValue::as_str).is_some()
                    && has_non_ref_keys(prop_obj)
                {
                    let re_norm = normalize_node(prop_val, root, state, depth + 1);
                    updated.set(prop_name.as_ref(), re_norm);
                }
            }
            merged.set("properties", JsonValue::Object(updated));
        }

        return JsonValue::Object(merged);
    }

    let mut out = JsonObject::new();
    for (k, v) in obj.iter() {
        let ks = k.to_string_lossy();
        let next = if ks == "$ref" || DATA_VALUED_KEYWORDS.contains(&ks.as_ref()) {
            v.clone()
        } else {
            normalize_keyword_value(ks.as_ref(), v, root, state, depth + 1)
        };
        out.set(k.as_ref(), next);
    }

    infer_mfjs_type(&mut out);
    JsonValue::Object(out)
}

fn infer_mfjs_type(out: &mut JsonObject) {
    if out.contains_key("type") {
        return;
    }
    let is_object_all_of = out
        .get("allOf")
        .and_then(JsonValue::as_array)
        .is_some_and(|variants| {
            variants.iter().any(|v| {
                v.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("object")
                        || o.contains_key("properties")
                        || o.contains_key("additionalProperties")
                })
            })
        });
    if out.contains_key("properties")
        || out.contains_key("additionalProperties")
        || is_object_all_of
    {
        out.set("type", JsonValue::from("object"));
    } else if let Some(c) = out.get("const") {
        let inferred = match c {
            JsonValue::String(_) => Some("string"),
            JsonValue::Number(_) => Some("number"),
            JsonValue::Bool(_) => Some("boolean"),
            _ => None,
        };
        if let Some(t) = inferred {
            out.set("type", JsonValue::from(t));
        }
    } else if let Some(arr) = out.get("enum").and_then(JsonValue::as_array)
        && !arr.is_empty()
    {
        if arr.iter().all(|x| matches!(x, JsonValue::String(_))) {
            out.set("type", JsonValue::from("string"));
        } else if arr.iter().all(|x| matches!(x, JsonValue::Number(_))) {
            out.set("type", JsonValue::from("number"));
        } else if arr.iter().all(|x| matches!(x, JsonValue::Bool(_))) {
            out.set("type", JsonValue::from("boolean"));
        }
    }
}

pub fn normalize_moonshot_tool_parameters(
    parameters: &JsonValue,
    inline_byte_budget: &mut MoonshotInlineByteBudget,
) -> JsonValue {
    let rooted = ensure_root_object_type(parameters);
    let mut state = NormalizeState {
        active_refs: HashSet::new(),
        inline_size_cache: HashMap::new(),
        inline_byte_budget,
        remaining_expansions: MOONSHOT_MAX_REF_EXPANSIONS,
        remaining_nodes: MOONSHOT_MAX_SCHEMA_NODES,
    };
    let normalized = normalize_node(&rooted, &rooted, &mut state, 0);
    if normalized.is_object() {
        normalized
    } else {
        rooted
    }
}
