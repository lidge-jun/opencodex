//! OpenAI-Chat tool schema sanitization over `ocx_wire::JsonDoc` preserving ECMAScript key ordering.
//! Mirrors `src/adapters/openai-chat/tool-schema.ts`, `src/adapters/responses-tool-schema.ts`,
//! and `src/adapters/openai-chat/deepseek-artifact-schema.ts`.

use std::collections::HashSet;

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

use crate::definition::ProviderConfig;
use crate::quirks::destination::azure::is_azure_openai_chat_target;
use crate::quirks::destination::deepseek::{
    is_deepseek_artifact_target, relax_deepseek_artifact_schema,
};
use crate::quirks::destination::moonshot::is_moonshot_schema_target;
use crate::quirks::destination::opencode::should_sanitize_zen_tool_parameters;
use crate::quirks::schema_moonshot::{
    MoonshotInlineByteBudget, normalize_moonshot_tool_parameters,
};
use crate::quirks::schema_xai::{is_xai_schema_target, normalize_xai_tool_parameters};

const SCHEMA_NAME_BAG_KEYS: &[&str] = &[
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependencies",
    "dependentSchemas",
    "dependentRequired",
];
const SCHEMA_LITERAL_VALUE_KEYS: &[&str] = &["const", "default", "enum", "examples"];
const PRESERVED_PATTERN_SUBTREES: &[&str] = &[
    "patternProperties",
    "not",
    "oneOf",
    "if",
    "contains",
    "$defs",
    "definitions",
];
const ZEN_SCHEMA_MAP_KEYS: &[&str] = &["properties", "$defs", "definitions"];
const AZURE_CHAT_FORBIDDEN_ROOT_KEYS: &[&str] =
    &["oneOf", "anyOf", "allOf", "enum", "const", "not"];

fn decode_json_pointer_token(token: &str) -> String {
    token.replace("~1", "/").replace("~0", "~")
}

/// Resolves a local `#/`-rooted JSON Pointer against `root`.
pub fn lookup_local_json_pointer<'a>(root: &'a JsonValue, ref_str: &str) -> Option<&'a JsonValue> {
    if ref_str == "#" || ref_str == "#/" {
        return Some(root);
    }
    let rest = ref_str.strip_prefix("#/")?;
    let mut current = root;
    for raw_token in rest.split('/') {
        let token = decode_json_pointer_token(raw_token);
        current = current.as_object()?.get(&token)?;
    }
    Some(current)
}

/// Strips Responses-only `encrypted` markers outside name-bags and literal value payloads.
pub fn strip_responses_only_encrypted_marker(node: &JsonValue) -> JsonValue {
    strip_encrypted_rec(node, false)
}

fn strip_encrypted_rec(node: &JsonValue, in_name_bag: bool) -> JsonValue {
    match node {
        JsonValue::Array(items) => JsonValue::Array(
            items
                .iter()
                .map(|i| strip_encrypted_rec(i, false))
                .collect(),
        ),
        JsonValue::Object(obj) => {
            let mut out = JsonObject::new();
            for (k, v) in obj.iter() {
                let ks = k.to_string_lossy();
                if in_name_bag {
                    out.set(k.as_ref(), strip_encrypted_rec(v, false));
                } else if ks != "encrypted" {
                    if SCHEMA_LITERAL_VALUE_KEYS.contains(&ks.as_ref()) {
                        out.set(k.as_ref(), v.clone());
                    } else {
                        let child_bag = SCHEMA_NAME_BAG_KEYS.contains(&ks.as_ref());
                        out.set(k.as_ref(), strip_encrypted_rec(v, child_bag));
                    }
                }
            }
            JsonValue::Object(out)
        }
        other => other.clone(),
    }
}

fn uses_unicode_property_escape(pattern: &str) -> bool {
    let bytes = pattern.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        match bytes.get(i + 1) {
            Some(b'\\') => i += 2,
            Some(b'p' | b'P') if bytes.get(i + 2) == Some(&b'{') => return true,
            _ => i += 1,
        }
    }
    false
}

fn rewrite_nul_escapes(pattern: &str) -> String {
    let bytes = pattern.as_bytes();
    let mut out: Option<String> = None;
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        if bytes.get(i + 1) == Some(&b'0') && !bytes.get(i + 2).is_some_and(u8::is_ascii_digit) {
            let buf = out.get_or_insert_with(String::new);
            buf.push_str(&pattern[copied..i]);
            buf.push_str("\\x00");
            copied = i + 2;
        }
        i += 2;
    }
    match out {
        Some(mut buf) => {
            buf.push_str(&pattern[copied..]);
            buf
        }
        None => pattern.to_owned(),
    }
}

/// Removes Unicode property escapes (`\p{...}`, `\P{...}`) from scalar `pattern` fields in
/// ordinary positive positions and rewrites `\0` to `\x00`.
pub fn strip_unicode_property_patterns(node: &JsonValue) -> JsonValue {
    strip_patterns_rec(node, false)
}

fn strip_patterns_rec(node: &JsonValue, in_name_bag: bool) -> JsonValue {
    match node {
        JsonValue::Array(items) => {
            JsonValue::Array(items.iter().map(|i| strip_patterns_rec(i, false)).collect())
        }
        JsonValue::Object(obj) => {
            let mut out = JsonObject::new();
            for (k, v) in obj.iter() {
                let ks = k.to_string_lossy();
                if !in_name_bag
                    && ks == "pattern"
                    && let Some(pat) = v.as_str()
                {
                    if uses_unicode_property_escape(pat) {
                        continue;
                    }
                    let rewritten = rewrite_nul_escapes(pat);
                    out.set(k.as_ref(), JsonValue::from(rewritten));
                    continue;
                }
                if !in_name_bag
                    && (PRESERVED_PATTERN_SUBTREES.contains(&ks.as_ref())
                        || SCHEMA_LITERAL_VALUE_KEYS.contains(&ks.as_ref()))
                {
                    out.set(k.as_ref(), v.clone());
                    continue;
                }
                let child_bag = !in_name_bag && SCHEMA_NAME_BAG_KEYS.contains(&ks.as_ref());
                out.set(k.as_ref(), strip_patterns_rec(v, child_bag));
            }
            JsonValue::Object(out)
        }
        other => other.clone(),
    }
}

pub fn ensure_root_object_type(parameters: &JsonValue) -> JsonValue {
    let Some(obj) = parameters.as_object() else {
        let mut out = JsonObject::new();
        out.set("type", JsonValue::from("object"));
        out.set("properties", JsonValue::Object(JsonObject::new()));
        return JsonValue::Object(out);
    };
    if obj.get("type").and_then(JsonValue::as_str) == Some("object") {
        return parameters.clone();
    }
    let mut out = obj.clone();
    out.set("type", JsonValue::from("object"));
    JsonValue::Object(out)
}

fn sanitize_zen_schema_map(value: &JsonValue) -> JsonValue {
    let Some(obj) = value.as_object() else {
        return sanitize_zen_tool_parameters(value);
    };
    let mut out = JsonObject::new();
    for (k, v) in obj.iter() {
        out.set(k.as_ref(), sanitize_zen_tool_parameters(v));
    }
    JsonValue::Object(out)
}

pub fn sanitize_zen_tool_parameters(value: &JsonValue) -> JsonValue {
    match value {
        JsonValue::Array(items) => {
            JsonValue::Array(items.iter().map(sanitize_zen_tool_parameters).collect())
        }
        JsonValue::Object(obj) => {
            let mut out = JsonObject::new();
            for (k, v) in obj.iter() {
                let ks = k.to_string_lossy();
                if ks == "encrypted" {
                    continue;
                }
                if ks == "required" && v.as_array().is_some_and(|a| a.is_empty()) {
                    continue;
                }
                if ks == "type"
                    && let Some(arr) = v.as_array()
                {
                    let has_null = arr.iter().any(|e| e.as_str() == Some("null"));
                    let first_non_null = arr.iter().find(|e| e.as_str() != Some("null"));
                    if has_null {
                        out.set("nullable", JsonValue::Bool(true));
                    }
                    if let Some(t) = first_non_null {
                        out.set("type", t.clone());
                    }
                    continue;
                }
                let next = if ZEN_SCHEMA_MAP_KEYS.contains(&ks.as_ref()) {
                    sanitize_zen_schema_map(v)
                } else {
                    sanitize_zen_tool_parameters(v)
                };
                out.set(k.as_ref(), next);
            }
            JsonValue::Object(out)
        }
        other => other.clone(),
    }
}

struct ClaudeRefBudget {
    remaining: usize,
    nested_remaining: usize,
}

fn has_unread_claude_composition(branch: &JsonObject, budget: &mut ClaudeRefBudget) -> bool {
    let mut pending: Vec<&JsonObject> = vec![branch];
    let mut seen: HashSet<*const JsonObject> = HashSet::new();
    seen.insert(branch as *const JsonObject);
    while let Some(node) = pending.pop() {
        for key in ["oneOf", "anyOf", "allOf"] {
            let Some(variants) = node.get(key).and_then(JsonValue::as_array) else {
                continue;
            };
            for variant in variants {
                if budget.nested_remaining == 0 {
                    return true;
                }
                budget.nested_remaining -= 1;
                let Some(v_obj) = variant.as_object() else {
                    continue;
                };
                if let Some(props) = v_obj.get("properties") {
                    let empty_obj = props.as_object().is_some_and(JsonObject::is_empty);
                    if !empty_obj {
                        return true;
                    }
                }
                let ptr = v_obj as *const JsonObject;
                if v_obj.contains_key("$ref") || !seen.insert(ptr) {
                    return true;
                }
                pending.push(v_obj);
            }
        }
    }
    false
}

fn claude_root_branch_layers<'a>(
    branch: &'a JsonObject,
    root: &'a JsonValue,
    budget: &mut ClaudeRefBudget,
) -> Option<Vec<&'a JsonObject>> {
    if branch.get("$ref").and_then(JsonValue::as_str).is_some()
        && ["oneOf", "anyOf", "allOf"]
            .iter()
            .any(|k| branch.get(k).and_then(JsonValue::as_array).is_some())
    {
        return None;
    }
    if has_unread_claude_composition(branch, budget) {
        return None;
    }
    let mut layers = vec![branch];
    let mut seen: HashSet<*const JsonObject> = HashSet::new();
    seen.insert(branch as *const JsonObject);
    let mut current = branch;
    while let Some(ref_str) = current.get("$ref").and_then(JsonValue::as_str) {
        if budget.remaining == 0 {
            return None;
        }
        budget.remaining -= 1;
        let target = lookup_local_json_pointer(root, ref_str)?.as_object()?;
        if !seen.insert(target as *const JsonObject) {
            return None;
        }
        if ["oneOf", "anyOf", "allOf"]
            .iter()
            .any(|k| target.get(k).and_then(JsonValue::as_array).is_some())
        {
            return None;
        }
        layers.push(target);
        current = target;
    }
    layers.reverse();
    Some(layers)
}

pub fn ensure_zen_root_object_schema(schema: &JsonValue, sanitize_nested: bool) -> JsonValue {
    let empty = JsonObject::new();
    let obj = schema.as_object().unwrap_or(&empty);
    let comp_keys = ["oneOf", "anyOf", "allOf"];
    let has_comp = comp_keys
        .iter()
        .any(|k| obj.get(k).and_then(JsonValue::as_array).is_some());
    let root_object_type = match obj.get("type") {
        Some(JsonValue::String(s)) => s.as_str() == Some("object"),
        Some(JsonValue::Array(arr)) => arr.iter().any(|e| e.as_str() == Some("object")),
        _ => false,
    };
    if !has_comp {
        let mut base = if sanitize_nested {
            sanitize_zen_tool_parameters(&JsonValue::Object(obj.clone()))
                .as_object()
                .cloned()
                .unwrap_or_default()
        } else {
            obj.clone()
        };
        if !(root_object_type && base.get("type").and_then(JsonValue::as_str) == Some("object")) {
            base.set("type", JsonValue::from("object"));
        }
        return JsonValue::Object(base);
    }

    let mut props = JsonObject::new();
    let mut required: Vec<String> = Vec::new();
    let mut req_seen: HashSet<String> = HashSet::new();
    let mut budget = ClaudeRefBudget {
        remaining: 64,
        nested_remaining: 256,
    };

    if let Some(p) = obj.get("properties") {
        let mapped = if sanitize_nested {
            sanitize_zen_schema_map(p)
        } else {
            p.clone()
        };
        if let Some(po) = mapped.as_object() {
            for (k, v) in po.iter() {
                props.set(k.as_ref(), v.clone());
            }
        }
    }
    if let Some(arr) = obj.get("required").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str()
                && req_seen.insert(s.to_owned())
            {
                required.push(s.to_owned());
            }
        }
    }

    let root_val = JsonValue::Object(obj.clone());
    for key in comp_keys {
        let Some(variants) = obj.get(key).and_then(JsonValue::as_array) else {
            continue;
        };
        let merge_req = key == "allOf";
        for variant in variants {
            let Some(branch) = variant.as_object() else {
                continue;
            };
            let layers = if sanitize_nested {
                vec![branch]
            } else {
                match claude_root_branch_layers(branch, &root_val, &mut budget) {
                    Some(l) => l,
                    None => {
                        let mut fallback = obj.clone();
                        fallback.set("type", JsonValue::from("object"));
                        return JsonValue::Object(fallback);
                    }
                }
            };
            for rec in layers {
                if let Some(rp) = rec.get("properties") {
                    let mapped = if sanitize_nested {
                        sanitize_zen_schema_map(rp)
                    } else {
                        rp.clone()
                    };
                    if let Some(rpo) = mapped.as_object() {
                        for (k, v) in rpo.iter() {
                            props.set(k.as_ref(), v.clone());
                        }
                    }
                }
                if merge_req && let Some(arr) = rec.get("required").and_then(JsonValue::as_array) {
                    for item in arr {
                        if let Some(s) = item.as_str()
                            && req_seen.insert(s.to_owned())
                        {
                            required.push(s.to_owned());
                        }
                    }
                }
            }
        }
    }

    let mut merged = if sanitize_nested {
        sanitize_zen_tool_parameters(&root_val)
            .as_object()
            .cloned()
            .unwrap_or_default()
    } else {
        obj.clone()
    };
    merged.remove("oneOf");
    merged.remove("anyOf");
    merged.remove("allOf");
    merged.set("type", JsonValue::from("object"));
    if !props.is_empty() {
        merged.set("properties", JsonValue::Object(props));
    }
    if !required.is_empty() {
        merged.set(
            "required",
            JsonValue::Array(required.into_iter().map(JsonValue::from).collect()),
        );
    }
    JsonValue::Object(merged)
}

pub fn flatten_claude_root_tool_parameters(parameters: &JsonValue) -> JsonValue {
    ensure_zen_root_object_schema(parameters, false)
}

pub fn sanitize_azure_chat_tool_parameters(parameters: &JsonValue) -> JsonValue {
    let mut root = ensure_zen_root_object_schema(parameters, true)
        .as_object()
        .cloned()
        .unwrap_or_default();
    for key in AZURE_CHAT_FORBIDDEN_ROOT_KEYS {
        root.remove(key);
    }
    root.set("type", JsonValue::from("object"));
    if !root.get("properties").is_some_and(JsonValue::is_object) {
        root.set("properties", JsonValue::Object(JsonObject::new()));
    }
    JsonValue::Object(root)
}

pub fn is_claude_model_id(model_id: &str) -> bool {
    let id = model_id.trim().to_ascii_lowercase();
    let tail = id.rsplit('/').next().unwrap_or(&id);
    tail.starts_with("claude-")
}

/// Applies the complete OpenAI-Chat tool schema sanitization pipeline to `doc["tools"]` in place,
/// preserving JS object key ordering (including numeric keys `"2"`, `"10"`, `"a"`).
/// Returns `true` if any tool was modified or omitted.
pub fn sanitize_chat_tools_in_doc(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    model_id: &str,
) -> bool {
    let Some(tools) = doc.get("tools").and_then(JsonValue::as_array) else {
        return false;
    };
    if tools.is_empty() {
        return false;
    }

    let xai_target = is_xai_schema_target(provider);
    let moonshot_target = !xai_target && is_moonshot_schema_target(provider);
    let azure_chat = is_azure_openai_chat_target(provider);
    let zen_chat = should_sanitize_zen_tool_parameters(provider);
    let claude_chat = is_claude_model_id(model_id);

    let mut moonshot_budget = MoonshotInlineByteBudget::default();
    let mut next_tools = Vec::with_capacity(tools.len());
    let mut changed = false;

    for tool in tools {
        let Some(tool_obj) = tool.as_object() else {
            next_tools.push(tool.clone());
            continue;
        };
        let Some(fn_obj) = tool_obj.get("function").and_then(JsonValue::as_object) else {
            next_tools.push(tool.clone());
            continue;
        };
        let tool_name = fn_obj.get("name").and_then(JsonValue::as_str).unwrap_or("");
        let orig_params = fn_obj
            .get("parameters")
            .cloned()
            .unwrap_or_else(|| JsonValue::Object(JsonObject::new()));

        let normalized = if xai_target {
            match normalize_xai_tool_parameters(&orig_params) {
                Some(v) => v,
                None => {
                    changed = true;
                    continue;
                }
            }
        } else if moonshot_target {
            normalize_moonshot_tool_parameters(&orig_params, &mut moonshot_budget)
        } else {
            ensure_root_object_type(&orig_params)
        };

        let deepseek_artifact = is_deepseek_artifact_target(provider, tool_name, None);
        let relaxed = if deepseek_artifact {
            relax_deepseek_artifact_schema(&normalized)
        } else {
            normalized
        };
        let mut final_params =
            strip_unicode_property_patterns(&strip_responses_only_encrypted_marker(&relaxed));

        if azure_chat {
            final_params = sanitize_azure_chat_tool_parameters(&final_params);
        } else if zen_chat || claude_chat {
            final_params = ensure_zen_root_object_schema(&final_params, zen_chat);
        }

        let mut next_fn = fn_obj.clone();
        if final_params != orig_params {
            next_fn.set("parameters", final_params);
            changed = true;
        }
        if (deepseek_artifact || azure_chat) && next_fn.remove("strict").is_some() {
            changed = true;
        }

        let mut next_tool = tool_obj.clone();
        next_tool.set("function", JsonValue::Object(next_fn));
        next_tools.push(JsonValue::Object(next_tool));
    }

    if changed {
        if next_tools.is_empty() {
            let _ = doc.remove("tools");
        } else {
            let _ = doc.set("tools", JsonValue::Array(next_tools));
        }
    }
    changed
}
