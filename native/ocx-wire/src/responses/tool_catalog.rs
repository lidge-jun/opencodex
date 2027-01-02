//! Tool catalog repair, deferred-tool promotion, hosted-tool filtering, item-ID stripping, and schema normalization.
#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};

use crate::json_doc::{JsString, JsonDoc, JsonObject, JsonValue};
use crate::responses::{PipelineState, StageControl, StageGroup, blocked, parse_http_url_parts};

const LEGACY_INVENTED_NAMESPACE_PREFIX: &str = "default.";

const CODE_MODE_HELPER_WIRE_NAMES: [&str; 8] = [
    "exec_command",
    "shell_command",
    "write_stdin",
    "apply_patch",
    "view_image",
    "create_goal",
    "get_goal",
    "update_goal",
];

fn is_schema_valid_responses_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn wire_tool_inner_name(tool: &JsonObject) -> Option<&str> {
    if let Some(name) = tool.get("name").and_then(JsonValue::as_str)
        && !name.is_empty()
    {
        return Some(name);
    }
    if tool.get("type").and_then(JsonValue::as_str) == Some("function")
        && let Some(name) = tool
            .get("function")
            .and_then(JsonValue::as_object)
            .and_then(|f| f.get("name"))
            .and_then(JsonValue::as_str)
        && !name.is_empty()
    {
        return Some(name);
    }
    None
}

pub(crate) fn repair_legacy_dotted_tool_call_names(doc: &mut JsonDoc) {
    let needs_scan = doc
        .get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object().is_some_and(|o| {
                    matches!(
                        o.get("type").and_then(JsonValue::as_str),
                        Some("function_call" | "custom_tool_call")
                    ) && o
                        .get("name")
                        .and_then(JsonValue::as_str)
                        .is_some_and(|n| n.starts_with(LEGACY_INVENTED_NAMESPACE_PREFIX))
                })
            })
        });
    if !needs_scan {
        return;
    }

    let mut spellings: HashSet<String> = HashSet::new();
    let mut identities: HashMap<String, HashSet<(Option<String>, String)>> = HashMap::new();
    let mut collect_group = |tools: &[JsonValue]| {
        for spec in tools {
            let Some(sobj) = spec.as_object() else {
                continue;
            };
            if sobj.get("type").and_then(JsonValue::as_str) == Some("namespace")
                && let Some(children) = sobj.get("tools").and_then(JsonValue::as_array)
                && let Some(ns) = sobj.get("name").and_then(JsonValue::as_str)
            {
                for child in children {
                    if let Some(inner) = child.as_object().and_then(wire_tool_inner_name) {
                        spellings.insert(if ns.is_empty() {
                            inner.to_owned()
                        } else {
                            format!("{ns}__{inner}")
                        });
                        spellings.insert(if ns.is_empty() {
                            inner.to_owned()
                        } else {
                            format!("{ns}.{inner}")
                        });
                        identities
                            .entry(inner.to_owned())
                            .or_default()
                            .insert((Some(ns.to_owned()), inner.to_owned()));
                    }
                }
                continue;
            }
            if let Some(name) = wire_tool_inner_name(sobj) {
                spellings.insert(name.to_owned());
                identities
                    .entry(name.to_owned())
                    .or_default()
                    .insert((None, name.to_owned()));
            }
        }
    };
    if let Some(tools) = doc.get("tools").and_then(JsonValue::as_array) {
        collect_group(tools);
    }
    if let Some(input) = doc.get("input").and_then(JsonValue::as_array) {
        for item in input {
            if let Some(obj) = item.as_object()
                && obj.get("type").and_then(JsonValue::as_str) == Some("additional_tools")
                && let Some(tools) = obj.get("tools").and_then(JsonValue::as_array)
            {
                collect_group(tools);
            }
        }
    }

    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        if !matches!(
            obj.get("type").and_then(JsonValue::as_str),
            Some("function_call" | "custom_tool_call")
        ) || obj.contains_key("namespace")
        {
            continue;
        }
        let Some(name) = obj.get("name").and_then(JsonValue::as_str) else {
            continue;
        };
        if is_schema_valid_responses_tool_name(name) {
            continue;
        }
        let Some(suffix) = name.strip_prefix(LEGACY_INVENTED_NAMESPACE_PREFIX) else {
            continue;
        };
        if spellings.contains(name) || !is_schema_valid_responses_tool_name(suffix) {
            continue;
        }
        let repaired = match identities.get(suffix).map(HashSet::len) {
            Some(1) => Some(suffix.to_owned()),
            Some(_) => None,
            None => CODE_MODE_HELPER_WIRE_NAMES
                .contains(&suffix)
                .then(|| suffix.to_owned()),
        };
        if let Some(r) = repaired {
            obj.set("name", JsonValue::from(r));
        }
    }
}

fn activate_deferred_tool(tool: &JsonObject) -> JsonObject {
    let mut active = tool.clone();
    active.remove("defer_loading");
    if active.get("type").and_then(JsonValue::as_str) == Some("namespace")
        && let Some(children) = active.get_mut("tools").and_then(JsonValue::as_array_mut)
    {
        for inner in children.iter_mut() {
            if let Some(iobj) = inner.as_object() {
                *inner = JsonValue::Object(activate_deferred_tool(iobj));
            }
        }
    }
    active
}

fn merge_loaded_tools(declared: &[JsonValue], loaded: &[JsonValue]) -> Option<Vec<JsonValue>> {
    let mut merged = declared.to_vec();
    let mut changed = false;
    for candidate in loaded {
        let Some(cobj) = candidate.as_object() else {
            continue;
        };
        let Some(cname) = cobj.get("name").and_then(JsonValue::as_js_str) else {
            continue;
        };
        let active = activate_deferred_tool(cobj);
        if active.get("type").and_then(JsonValue::as_str) == Some("namespace")
            && let Some(loaded_children) = active.get("tools").and_then(JsonValue::as_array)
        {
            let ns_idx = merged.iter().position(|t| {
                t.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("namespace")
                        && o.get("name").and_then(JsonValue::as_js_str) == Some(cname)
                })
            });
            let Some(ns_idx) = ns_idx else {
                merged.push(JsonValue::Object(active));
                changed = true;
                continue;
            };
            let Some(ns_obj) = merged[ns_idx].as_object() else {
                continue;
            };
            let mut ns_tools = ns_obj
                .get("tools")
                .and_then(JsonValue::as_array)
                .map(<[JsonValue]>::to_vec)
                .unwrap_or_default();
            let mut ns_changed = ns_obj.contains_key("defer_loading");
            for child in loaded_children {
                let Some(ch_obj) = child.as_object() else {
                    continue;
                };
                let Some(ch_name) = ch_obj.get("name").and_then(JsonValue::as_js_str) else {
                    continue;
                };
                let decl_idx = ns_tools.iter().position(|d| {
                    d.as_object()
                        .and_then(|o| o.get("name"))
                        .and_then(JsonValue::as_js_str)
                        == Some(ch_name)
                });
                match decl_idx {
                    None => {
                        ns_tools.push(child.clone());
                        ns_changed = true;
                    }
                    Some(di) => {
                        if let Some(dobj) = ns_tools[di].as_object()
                            && dobj.contains_key("defer_loading")
                        {
                            ns_tools[di] = JsonValue::Object(activate_deferred_tool(dobj));
                            ns_changed = true;
                        }
                    }
                }
            }
            if ns_changed {
                let mut next_ns = ns_obj.clone();
                next_ns.remove("defer_loading");
                next_ns.set("tools", JsonValue::Array(ns_tools));
                merged[ns_idx] = JsonValue::Object(next_ns);
                changed = true;
            }
            continue;
        }
        let decl_idx = merged.iter().position(|t| {
            t.as_object().is_some_and(|o| {
                o.get("type").and_then(JsonValue::as_str) != Some("namespace")
                    && o.get("name").and_then(JsonValue::as_js_str) == Some(cname)
            })
        });
        match decl_idx {
            None => {
                merged.push(JsonValue::Object(active));
                changed = true;
            }
            Some(di) => {
                if let Some(dobj) = merged[di].as_object()
                    && dobj.contains_key("defer_loading")
                {
                    merged[di] = JsonValue::Object(activate_deferred_tool(dobj));
                    changed = true;
                }
            }
        }
    }
    changed.then_some(merged)
}

pub(crate) fn promote_client_loaded_tools(doc: &mut JsonDoc, state: &PipelineState) {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return;
    };
    let prov = state.historical_provenance.as_deref();
    let is_current = |idx: usize| -> bool {
        match prov {
            Some(p) => !p.get(idx).copied().unwrap_or(false),
            None => true,
        }
    };
    let mut loaded = Vec::new();
    for (i, item) in input.iter().enumerate() {
        if is_current(i)
            && let Some(obj) = item.as_object()
            && obj.get("type").and_then(JsonValue::as_str) == Some("tool_search_output")
            && let Some(tools) = obj.get("tools").and_then(JsonValue::as_array)
        {
            loaded.extend(tools.iter().cloned());
        }
    }
    if loaded.is_empty() {
        return;
    }
    if let Some(declared) = doc.get("tools").and_then(JsonValue::as_array) {
        if let Some(merged) = merge_loaded_tools(declared, &loaded) {
            let _ = doc.set("tools", JsonValue::Array(merged));
        }
        return;
    }
    let add_idx = input.iter().enumerate().position(|(i, item)| {
        is_current(i)
            && item.as_object().is_some_and(|o| {
                o.get("type").and_then(JsonValue::as_str) == Some("additional_tools")
                    && o.get("tools").and_then(JsonValue::as_array).is_some()
            })
    });
    let Some(add_idx) = add_idx else {
        if let Some(merged) = merge_loaded_tools(&[], &loaded) {
            let _ = doc.set("tools", JsonValue::Array(merged));
        }
        return;
    };
    if let Some(input_mut) = doc.get_mut("input").and_then(JsonValue::as_array_mut)
        && let Some(aobj) = input_mut[add_idx].as_object_mut()
        && let Some(declared) = aobj.get("tools").and_then(JsonValue::as_array)
        && let Some(merged) = merge_loaded_tools(declared, &loaded)
    {
        aobj.set("tools", JsonValue::Array(merged));
    }
}

fn is_client_tool_declaration(tool: &JsonValue) -> bool {
    let Some(obj) = tool.as_object() else {
        return false;
    };
    match obj.get("type").and_then(JsonValue::as_str) {
        Some("function" | "custom") => true,
        Some("namespace") => obj
            .get("tools")
            .and_then(JsonValue::as_array)
            .is_some_and(|arr| arr.iter().any(is_client_tool_declaration)),
        _ => false,
    }
}

fn responses_body_declares_client_tools(doc: &JsonDoc) -> bool {
    if doc
        .get("tools")
        .and_then(JsonValue::as_array)
        .is_some_and(|arr| arr.iter().any(is_client_tool_declaration))
    {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object().is_some_and(|o| {
                    matches!(
                        o.get("type").and_then(JsonValue::as_str),
                        Some("additional_tools" | "tool_search_output")
                    ) && o
                        .get("tools")
                        .and_then(JsonValue::as_array)
                        .is_some_and(|arr| arr.iter().any(is_client_tool_declaration))
                })
            })
        })
}

fn expand_unsupported_hosted_tools(
    base_url: &str,
    unconditional: &[String],
    with_client_tools: &[String],
    has_client_tools: bool,
) -> HashSet<String> {
    let mut set = HashSet::new();
    let mut add = |list: &[String]| {
        for raw in list {
            let tool = raw.trim();
            if tool.is_empty() {
                continue;
            }
            set.insert(tool.to_owned());
            for group in [
                ["web_search", "web_search_preview"],
                ["image_generation", "image_gen"],
                ["computer_use_preview", "computer_use"],
            ] {
                if group.contains(&tool) {
                    for alias in group {
                        set.insert(alias.to_owned());
                    }
                }
            }
        }
    };
    add(unconditional);
    if has_client_tools {
        add(with_client_tools);
    }
    if let Some((_, host, _, _, _)) = parse_http_url_parts(base_url)
        && (host == "xiaomimimo.com" || host.ends_with(".xiaomimimo.com"))
    {
        set.insert("web_search".to_owned());
        set.insert("web_search_preview".to_owned());
    }
    set
}

pub(crate) fn strip_unsupported_hosted_tools(
    doc: &mut JsonDoc,
    base_url: &str,
    unconditional: &[String],
    with_client_tools: &[String],
) {
    if !doc.root().is_object() {
        return;
    }
    let has_client = !with_client_tools.is_empty() && responses_body_declares_client_tools(doc);
    let denied =
        expand_unsupported_hosted_tools(base_url, unconditional, with_client_tools, has_client);
    if denied.is_empty() {
        return;
    }
    let is_denied = |tool: &JsonValue| -> bool {
        tool.as_object()
            .and_then(|o| o.get("type"))
            .and_then(JsonValue::as_str)
            .is_some_and(|ty| denied.contains(ty))
    };
    let mut changed = false;
    if let Some(tools) = doc.get_mut("tools").and_then(JsonValue::as_array_mut) {
        let before = tools.len();
        tools.retain(|t| !is_denied(t));
        if tools.len() != before {
            changed = true;
        }
    }
    if let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) {
        for item in input.iter_mut() {
            if let Some(o) = item.as_object_mut()
                && o.get("type").and_then(JsonValue::as_str) == Some("additional_tools")
                && let Some(tools) = o.get_mut("tools").and_then(JsonValue::as_array_mut)
            {
                let before = tools.len();
                tools.retain(|t| !is_denied(t));
                if tools.len() != before {
                    changed = true;
                }
            }
        }
    }
    let choice_action = match doc.get("tool_choice") {
        Some(JsonValue::Object(tc)) => {
            let ty = tc.get("type").and_then(JsonValue::as_str);
            if ty == Some("allowed_tools")
                && let Some(tools) = tc.get("tools").and_then(JsonValue::as_array)
            {
                let kept: Vec<JsonValue> =
                    tools.iter().filter(|t| !is_denied(t)).cloned().collect();
                if kept.len() != tools.len() {
                    if kept.is_empty() {
                        Some(JsonValue::from("none"))
                    } else {
                        let mut next_tc = tc.clone();
                        next_tc.set("tools", JsonValue::Array(kept));
                        Some(JsonValue::Object(next_tc))
                    }
                } else {
                    None
                }
            } else if ty.is_some_and(|t| denied.contains(t)) {
                Some(JsonValue::from("none"))
            } else {
                None
            }
        }
        Some(JsonValue::String(s)) if changed && s == "required" => {
            let has_declared = doc
                .get("tools")
                .and_then(JsonValue::as_array)
                .is_some_and(|a| !a.is_empty())
                || doc
                    .get("input")
                    .and_then(JsonValue::as_array)
                    .is_some_and(|input| {
                        input.iter().any(|item| {
                            item.as_object().is_some_and(|o| {
                                o.get("type").and_then(JsonValue::as_str)
                                    == Some("additional_tools")
                                    && o.get("tools")
                                        .and_then(JsonValue::as_array)
                                        .is_some_and(|a| !a.is_empty())
                            })
                        })
                    });
            if !has_declared {
                Some(JsonValue::from("none"))
            } else {
                None
            }
        }
        _ => None,
    };
    if let Some(next_choice) = choice_action {
        let _ = doc.set("tool_choice", next_choice);
    }
}

fn uses_unicode_property_escape_units(units: &[u16]) -> bool {
    let mut i = 0;
    while i < units.len() {
        if units[i] != u16::from(b'\\') {
            i += 1;
            continue;
        }
        match units.get(i + 1).copied() {
            Some(c) if c == u16::from(b'\\') => {
                i += 2;
                continue;
            }
            Some(c)
                if (c == u16::from(b'p') || c == u16::from(b'P'))
                    && units.get(i + 2).copied() == Some(u16::from(b'{')) =>
            {
                return true;
            }
            _ => {
                i += 1;
            }
        }
    }
    false
}

fn rewrite_nul_escapes_units(units: &[u16]) -> Option<Vec<u16>> {
    let mut out: Option<Vec<u16>> = None;
    let mut copied = 0;
    let mut i = 0;
    while i < units.len() {
        if units[i] != u16::from(b'\\') {
            i += 1;
            continue;
        }
        let next_is_zero = units.get(i + 1).copied() == Some(u16::from(b'0'));
        let after_is_digit = units
            .get(i + 2)
            .copied()
            .is_some_and(|c| (u16::from(b'0')..=u16::from(b'9')).contains(&c));
        if next_is_zero && !after_is_digit {
            let buf = out.get_or_insert_with(|| Vec::with_capacity(units.len() + 8));
            buf.extend_from_slice(&units[copied..i]);
            buf.extend_from_slice(&[
                u16::from(b'\\'),
                u16::from(b'x'),
                u16::from(b'0'),
                u16::from(b'0'),
            ]);
            copied = i + 2;
        }
        i += 2;
    }
    out.map(|mut buf| {
        buf.extend_from_slice(&units[copied..]);
        buf
    })
}

/// Iterative walk (stack-safe on deeply nested schemas) preserving lone surrogates in `pattern`.
fn strip_unicode_property_patterns(root: &mut JsonValue, initial_in_name_bag: bool) {
    const NAME_BAGS: [&str; 7] = [
        "properties",
        "patternProperties",
        "$defs",
        "definitions",
        "dependencies",
        "dependentSchemas",
        "dependentRequired",
    ];
    const PRESERVED: [&str; 7] = [
        "patternProperties",
        "not",
        "oneOf",
        "if",
        "contains",
        "$defs",
        "definitions",
    ];
    const LITERALS: [&str; 4] = ["const", "default", "enum", "examples"];

    let mut work: Vec<(&mut JsonValue, bool)> = vec![(root, initial_in_name_bag)];
    while let Some((val, in_name_bag)) = work.pop() {
        match val {
            JsonValue::Array(items) => {
                for item in items.iter_mut().rev() {
                    work.push((item, false));
                }
            }
            JsonValue::Object(obj) => {
                let mut drop_pattern = false;
                let mut rewritten_pattern: Option<JsString> = None;
                if !in_name_bag && let Some(pat) = obj.get("pattern").and_then(JsonValue::as_js_str)
                {
                    let units = pat.to_utf16();
                    if uses_unicode_property_escape_units(&units) {
                        drop_pattern = true;
                    } else if let Some(rw) = rewrite_nul_escapes_units(&units) {
                        rewritten_pattern = Some(JsString::from_utf16(rw));
                    }
                }
                if drop_pattern {
                    obj.remove("pattern");
                } else if let Some(rw) = rewritten_pattern {
                    obj.set("pattern", JsonValue::String(rw));
                }
                for (k, v) in obj.entries.iter_mut().rev() {
                    let kstr = k.as_str();
                    if !in_name_bag && kstr == Some("pattern") {
                        continue;
                    }
                    if !in_name_bag
                        && kstr.is_some_and(|ks| PRESERVED.contains(&ks) || LITERALS.contains(&ks))
                    {
                        continue;
                    }
                    let child_bag = !in_name_bag && kstr.is_some_and(|ks| NAME_BAGS.contains(&ks));
                    work.push((v, child_bag));
                }
                for (_, v) in obj.indices.iter_mut().rev() {
                    work.push((v, false));
                }
            }
            _ => {}
        }
    }
}

pub(crate) fn normalize_tool_schemas(
    doc: &mut JsonDoc,
    xai_target: bool,
    chat_defaults: bool,
) -> Option<StageControl> {
    if !doc.root().is_object() {
        return None;
    }
    if xai_target {
        let has_function_tool = doc
            .get("tools")
            .and_then(JsonValue::as_array)
            .is_some_and(|arr| {
                arr.iter().any(|t| {
                    t.as_object()
                        .and_then(|o| o.get("type"))
                        .and_then(JsonValue::as_str)
                        == Some("function")
                })
            })
            || doc
                .get("input")
                .and_then(JsonValue::as_array)
                .is_some_and(|input| {
                    input.iter().any(|item| {
                        item.as_object().is_some_and(|o| {
                            o.get("type").and_then(JsonValue::as_str) == Some("additional_tools")
                                && o.get("tools")
                                    .and_then(JsonValue::as_array)
                                    .is_some_and(|arr| {
                                        arr.iter().any(|t| {
                                            t.as_object()
                                                .and_then(|to| to.get("type"))
                                                .and_then(JsonValue::as_str)
                                                == Some("function")
                                        })
                                    })
                        })
                    })
                });
        if has_function_tool {
            return Some(blocked(
                "E11:normalize_tool_schemas",
                StageGroup::E,
                "xAI root-union tool schema flattening requires Layer-2 xai-tool-schema solver",
            ));
        }
    }

    let normalize_one = |tool: &mut JsonValue| {
        let Some(obj) = tool.as_object() else {
            return;
        };
        if obj.get("type").and_then(JsonValue::as_str) != Some("function") {
            return;
        }
        strip_unicode_property_patterns(tool, false);
        let Some(obj) = tool.as_object_mut() else {
            return;
        };
        if chat_defaults && !obj.contains_key("strict") {
            obj.set("strict", JsonValue::Bool(false));
        }
        let already_object = obj
            .get("parameters")
            .and_then(JsonValue::as_object)
            .is_some_and(|p| p.get("type").and_then(JsonValue::as_str) == Some("object"));
        if !already_object {
            let mut params = obj
                .get("parameters")
                .and_then(JsonValue::as_object)
                .cloned()
                .unwrap_or_default();
            params.set("type", JsonValue::from("object"));
            obj.set("parameters", JsonValue::Object(params));
        }
    };

    if let Some(tools) = doc.get_mut("tools").and_then(JsonValue::as_array_mut) {
        for tool in tools.iter_mut() {
            normalize_one(tool);
        }
    }
    if let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) {
        for item in input.iter_mut() {
            if let Some(o) = item.as_object_mut()
                && o.get("type").and_then(JsonValue::as_str) == Some("additional_tools")
                && let Some(tools) = o.get_mut("tools").and_then(JsonValue::as_array_mut)
            {
                for tool in tools.iter_mut() {
                    normalize_one(tool);
                }
            }
        }
    }
    None
}
