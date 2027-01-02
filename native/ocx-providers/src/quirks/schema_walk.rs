//! Iterative explicit-stack tree walkers for OpenAI-Chat tool schema sanitization.
//! Mirrors `src/adapters/responses-tool-schema.ts` and Zen schema normalization in
//! `src/adapters/openai-chat/tool-schema.ts`.

use ocx_wire::{JsString, JsonObject, JsonValue};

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

enum IterContainer {
    Array(Vec<JsonValue>),
    Object(JsonObject),
}

enum IterTask<'a, M> {
    Visit(&'a JsonValue, M),
    PushArrayItem,
    FinishArray,
    SetObjectEntry(JsString),
    FinishObject,
}

/// Strips Responses-only `encrypted` markers outside name-bags and literal value payloads
/// using an explicit heap stack so deeply nested schemas cannot overflow the call stack.
pub fn strip_responses_only_encrypted_marker(node: &JsonValue) -> JsonValue {
    let mut containers: Vec<IterContainer> = Vec::new();
    let mut values: Vec<JsonValue> = Vec::new();
    let mut tasks: Vec<IterTask<'_, bool>> = vec![IterTask::Visit(node, false)];

    while let Some(task) = tasks.pop() {
        match task {
            IterTask::Visit(curr, in_name_bag) => match curr {
                JsonValue::Array(items) => {
                    containers.push(IterContainer::Array(Vec::with_capacity(items.len())));
                    tasks.push(IterTask::FinishArray);
                    for item in items.iter().rev() {
                        tasks.push(IterTask::PushArrayItem);
                        tasks.push(IterTask::Visit(item, false));
                    }
                }
                JsonValue::Object(obj) => {
                    containers.push(IterContainer::Object(JsonObject::new()));
                    tasks.push(IterTask::FinishObject);
                    let entries: Vec<(JsString, &JsonValue)> =
                        obj.iter().map(|(k, v)| (k.into_owned(), v)).collect();
                    for (k, v) in entries.into_iter().rev() {
                        let ks = k.to_string_lossy();
                        if in_name_bag {
                            tasks.push(IterTask::SetObjectEntry(k));
                            tasks.push(IterTask::Visit(v, false));
                        } else if ks != "encrypted" {
                            if SCHEMA_LITERAL_VALUE_KEYS.contains(&ks.as_ref()) {
                                values.push(v.clone());
                                tasks.push(IterTask::SetObjectEntry(k));
                            } else {
                                let child_bag = SCHEMA_NAME_BAG_KEYS.contains(&ks.as_ref());
                                tasks.push(IterTask::SetObjectEntry(k));
                                tasks.push(IterTask::Visit(v, child_bag));
                            }
                        }
                    }
                }
                other => values.push(other.clone()),
            },
            IterTask::PushArrayItem => {
                if let (Some(val), Some(IterContainer::Array(arr))) =
                    (values.pop(), containers.last_mut())
                {
                    arr.push(val);
                }
            }
            IterTask::FinishArray => {
                if let Some(IterContainer::Array(arr)) = containers.pop() {
                    values.push(JsonValue::Array(arr));
                }
            }
            IterTask::SetObjectEntry(key) => {
                if let (Some(val), Some(IterContainer::Object(obj))) =
                    (values.pop(), containers.last_mut())
                {
                    obj.set(key, val);
                }
            }
            IterTask::FinishObject => {
                if let Some(IterContainer::Object(obj)) = containers.pop() {
                    values.push(JsonValue::Object(obj));
                }
            }
        }
    }

    values.pop().unwrap_or(JsonValue::Null)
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
/// ordinary positive positions and rewrites `\0` to `\x00` using an explicit heap stack.
pub fn strip_unicode_property_patterns(node: &JsonValue) -> JsonValue {
    let mut containers: Vec<IterContainer> = Vec::new();
    let mut values: Vec<JsonValue> = Vec::new();
    let mut tasks: Vec<IterTask<'_, bool>> = vec![IterTask::Visit(node, false)];

    while let Some(task) = tasks.pop() {
        match task {
            IterTask::Visit(curr, in_name_bag) => match curr {
                JsonValue::Array(items) => {
                    containers.push(IterContainer::Array(Vec::with_capacity(items.len())));
                    tasks.push(IterTask::FinishArray);
                    for item in items.iter().rev() {
                        tasks.push(IterTask::PushArrayItem);
                        tasks.push(IterTask::Visit(item, false));
                    }
                }
                JsonValue::Object(obj) => {
                    containers.push(IterContainer::Object(JsonObject::new()));
                    tasks.push(IterTask::FinishObject);
                    let entries: Vec<(JsString, &JsonValue)> =
                        obj.iter().map(|(k, v)| (k.into_owned(), v)).collect();
                    for (k, v) in entries.into_iter().rev() {
                        let ks = k.to_string_lossy();
                        if !in_name_bag
                            && ks == "pattern"
                            && let Some(pat) = v.as_str()
                        {
                            if uses_unicode_property_escape(pat) {
                                continue;
                            }
                            let rewritten = rewrite_nul_escapes(pat);
                            values.push(JsonValue::from(rewritten));
                            tasks.push(IterTask::SetObjectEntry(k));
                            continue;
                        }
                        if !in_name_bag
                            && (PRESERVED_PATTERN_SUBTREES.contains(&ks.as_ref())
                                || SCHEMA_LITERAL_VALUE_KEYS.contains(&ks.as_ref()))
                        {
                            values.push(v.clone());
                            tasks.push(IterTask::SetObjectEntry(k));
                            continue;
                        }
                        let child_bag = !in_name_bag && SCHEMA_NAME_BAG_KEYS.contains(&ks.as_ref());
                        tasks.push(IterTask::SetObjectEntry(k));
                        tasks.push(IterTask::Visit(v, child_bag));
                    }
                }
                other => values.push(other.clone()),
            },
            IterTask::PushArrayItem => {
                if let (Some(val), Some(IterContainer::Array(arr))) =
                    (values.pop(), containers.last_mut())
                {
                    arr.push(val);
                }
            }
            IterTask::FinishArray => {
                if let Some(IterContainer::Array(arr)) = containers.pop() {
                    values.push(JsonValue::Array(arr));
                }
            }
            IterTask::SetObjectEntry(key) => {
                if let (Some(val), Some(IterContainer::Object(obj))) =
                    (values.pop(), containers.last_mut())
                {
                    obj.set(key, val);
                }
            }
            IterTask::FinishObject => {
                if let Some(IterContainer::Object(obj)) = containers.pop() {
                    values.push(JsonValue::Object(obj));
                }
            }
        }
    }

    values.pop().unwrap_or(JsonValue::Null)
}

#[derive(Clone, Copy)]
enum ZenMode {
    Normal,
    SchemaMap,
}

/// Sanitizes OpenCode Zen / Azure tool schemas using an explicit heap stack.
pub fn sanitize_zen_tool_parameters(value: &JsonValue) -> JsonValue {
    sanitize_zen_iter(value, ZenMode::Normal)
}

pub(crate) fn sanitize_zen_schema_map(value: &JsonValue) -> JsonValue {
    sanitize_zen_iter(value, ZenMode::SchemaMap)
}

fn sanitize_zen_iter(root: &JsonValue, initial_mode: ZenMode) -> JsonValue {
    let mut containers: Vec<IterContainer> = Vec::new();
    let mut values: Vec<JsonValue> = Vec::new();
    let mut tasks: Vec<IterTask<'_, ZenMode>> = vec![IterTask::Visit(root, initial_mode)];

    while let Some(task) = tasks.pop() {
        match task {
            IterTask::Visit(curr, mode) => match curr {
                JsonValue::Array(items) => {
                    containers.push(IterContainer::Array(Vec::with_capacity(items.len())));
                    tasks.push(IterTask::FinishArray);
                    for item in items.iter().rev() {
                        tasks.push(IterTask::PushArrayItem);
                        tasks.push(IterTask::Visit(item, ZenMode::Normal));
                    }
                }
                JsonValue::Object(obj) => {
                    containers.push(IterContainer::Object(JsonObject::new()));
                    tasks.push(IterTask::FinishObject);
                    let entries: Vec<(JsString, &JsonValue)> =
                        obj.iter().map(|(k, v)| (k.into_owned(), v)).collect();
                    for (k, v) in entries.into_iter().rev() {
                        if matches!(mode, ZenMode::SchemaMap) {
                            tasks.push(IterTask::SetObjectEntry(k));
                            tasks.push(IterTask::Visit(v, ZenMode::Normal));
                            continue;
                        }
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
                            if let Some(t) = first_non_null {
                                values.push(t.clone());
                                tasks.push(IterTask::SetObjectEntry(JsString::from("type")));
                            }
                            if has_null {
                                values.push(JsonValue::Bool(true));
                                tasks.push(IterTask::SetObjectEntry(JsString::from("nullable")));
                            }
                            continue;
                        }
                        let child_mode = if ZEN_SCHEMA_MAP_KEYS.contains(&ks.as_ref()) {
                            ZenMode::SchemaMap
                        } else {
                            ZenMode::Normal
                        };
                        tasks.push(IterTask::SetObjectEntry(k));
                        tasks.push(IterTask::Visit(v, child_mode));
                    }
                }
                other => values.push(other.clone()),
            },
            IterTask::PushArrayItem => {
                if let (Some(val), Some(IterContainer::Array(arr))) =
                    (values.pop(), containers.last_mut())
                {
                    arr.push(val);
                }
            }
            IterTask::FinishArray => {
                if let Some(IterContainer::Array(arr)) = containers.pop() {
                    values.push(JsonValue::Array(arr));
                }
            }
            IterTask::SetObjectEntry(key) => {
                if let (Some(val), Some(IterContainer::Object(obj))) =
                    (values.pop(), containers.last_mut())
                {
                    obj.set(key, val);
                }
            }
            IterTask::FinishObject => {
                if let Some(IterContainer::Object(obj)) = containers.pop() {
                    values.push(JsonValue::Object(obj));
                }
            }
        }
    }

    values.pop().unwrap_or(JsonValue::Null)
}
