//! Destination-specific item metadata, URL citation, output-include, Ark/Kimi, and web-search field strips.
#![forbid(unsafe_code)]

use std::collections::HashSet;

use crate::envelopes::{js_starts_with_ascii, js_trim};
use crate::json_doc::{JsString, JsonDoc, JsonObject, JsonValue};
use crate::responses::{PipelineState, parse_http_url_parts, sha256_hex};

pub(crate) fn strip_provider_input_item_metadata(doc: &mut JsonDoc) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        if let Some(obj) = item.as_object_mut() {
            obj.remove("extra_content");
        }
    }
}

fn is_url_citation_index(val: Option<&JsonValue>) -> bool {
    val.and_then(JsonValue::as_f64).is_some_and(|n| {
        n.is_finite() && n.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&n)
    })
}

fn repair_url_citation_index(val: Option<&JsonValue>) -> f64 {
    if is_url_citation_index(val) {
        return val.and_then(JsonValue::as_f64).unwrap_or(0.0);
    }
    if let Some(s) = val.and_then(JsonValue::as_str)
        && !s.is_empty()
        && s.bytes().all(|b| b.is_ascii_digit())
        && let Ok(n) = s.parse::<f64>()
        && n.is_finite()
        && n.fract() == 0.0
        && (0.0..=9_007_199_254_740_991.0).contains(&n)
    {
        return n;
    }
    0.0
}

pub(crate) fn repair_url_citation_annotations(doc: &mut JsonDoc) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        let Some(content) = item
            .as_object_mut()
            .and_then(|o| o.get_mut("content"))
            .and_then(JsonValue::as_array_mut)
        else {
            continue;
        };
        for part in content.iter_mut() {
            let Some(pobj) = part.as_object_mut() else {
                continue;
            };
            if pobj.get("type").and_then(JsonValue::as_str) != Some("output_text") {
                continue;
            }
            let Some(anns) = pobj
                .get_mut("annotations")
                .and_then(JsonValue::as_array_mut)
            else {
                continue;
            };
            for ann in anns.iter_mut() {
                let Some(aobj) = ann.as_object_mut() else {
                    continue;
                };
                if aobj.get("type").and_then(JsonValue::as_str) != Some("url_citation") {
                    continue;
                }
                let title_ok = aobj.get("title").and_then(JsonValue::as_js_str).is_some();
                let start_ok = is_url_citation_index(aobj.get("start_index"));
                let end_ok = is_url_citation_index(aobj.get("end_index"));
                if title_ok && start_ok && end_ok {
                    continue;
                }
                if !title_ok {
                    let fallback = aobj
                        .get("url")
                        .and_then(JsonValue::as_js_str)
                        .cloned()
                        .unwrap_or_else(|| JsString::from(""));
                    aobj.set("title", JsonValue::String(fallback));
                }
                if !start_ok {
                    let idx = repair_url_citation_index(aobj.get("start_index"));
                    aobj.set("start_index", JsonValue::Number(idx));
                }
                if !end_ok {
                    let idx = repair_url_citation_index(aobj.get("end_index"));
                    aobj.set("end_index", JsonValue::Number(idx));
                }
            }
        }
    }
}

pub(crate) fn strip_internal_chat_message_metadata_passthrough(doc: &mut JsonDoc) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        if let Some(obj) = item.as_object_mut() {
            obj.remove("internal_chat_message_metadata_passthrough");
        }
    }
}

pub(crate) fn strip_canonical_only_top_level_fields(doc: &mut JsonDoc) {
    let _ = doc.remove("access_programs");
}

pub(crate) fn strip_canonical_only_chatgpt_top_level_fields(doc: &mut JsonDoc) {
    let _ = doc.remove("request_country");
    let _ = doc.remove("client_metadata");
}

pub(crate) fn strip_canonical_only_input_items(doc: &mut JsonDoc, state: &mut PipelineState) {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return;
    };
    let has_drop = input.iter().any(|item| {
        item.as_object()
            .and_then(|o| o.get("type"))
            .and_then(JsonValue::as_str)
            == Some("configuration_update")
    });
    if !has_drop {
        return;
    }
    let prov_in = state.historical_provenance.as_deref();
    let mut kept = Vec::with_capacity(input.len());
    let mut next_prov = Vec::with_capacity(input.len());
    for (i, item) in input.iter().enumerate() {
        if item
            .as_object()
            .and_then(|o| o.get("type"))
            .and_then(JsonValue::as_str)
            == Some("configuration_update")
        {
            continue;
        }
        kept.push(item.clone());
        next_prov.push(prov_in.and_then(|p| p.get(i).copied()).unwrap_or(false));
    }
    let _ = doc.set("input", JsonValue::Array(kept));
    if state.historical_provenance.is_some() {
        state.historical_provenance = Some(next_prov);
    }
}

pub(crate) fn strip_unsupported_output_include(doc: &mut JsonDoc) {
    let Some(include) = doc.get("include").and_then(JsonValue::as_array) else {
        return;
    };
    let filtered: Vec<JsonValue> = include
        .iter()
        .filter(|v| v.as_str() != Some("output.encrypted_content"))
        .cloned()
        .collect();
    if filtered.len() == include.len() {
        return;
    }
    if filtered.is_empty() {
        let _ = doc.remove("include");
    } else {
        let _ = doc.set("include", JsonValue::Array(filtered));
    }
}

pub(crate) fn strip_ark_kimi_orphan_cipher(doc: &mut JsonDoc) {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return;
    };
    let referenced: HashSet<JsString> = input
        .iter()
        .filter_map(|item| {
            let o = item.as_object()?;
            if o.get("type").and_then(JsonValue::as_str) == Some("item_reference") {
                o.get("id").and_then(JsonValue::as_js_str).cloned()
            } else {
                None
            }
        })
        .collect();
    let is_user = |item: Option<&JsonValue>| -> bool {
        item.and_then(JsonValue::as_object).is_some_and(|o| {
            o.get("role").and_then(JsonValue::as_str) == Some("user")
                && matches!(
                    o.get("type").and_then(JsonValue::as_str),
                    None | Some("message")
                )
        })
    };
    let mut changed = false;
    let mut next = Vec::with_capacity(input.len());
    for (i, item) in input.iter().enumerate() {
        let call = if i >= 2 { input.get(i - 2) } else { None };
        let result = if i >= 1 { input.get(i - 1) } else { None };
        let after_tool = match (
            call.and_then(JsonValue::as_object),
            result.and_then(JsonValue::as_object),
        ) {
            (Some(c), Some(r)) => {
                c.get("type").and_then(JsonValue::as_str) == Some("function_call")
                    && r.get("type").and_then(JsonValue::as_str) == Some("function_call_output")
                    && c.get("call_id")
                        .and_then(JsonValue::as_js_str)
                        .is_some_and(|id| {
                            !id.is_empty()
                                && r.get("call_id").and_then(JsonValue::as_js_str) == Some(id)
                        })
            }
            _ => false,
        };
        let following = input.get(i + 1);
        let dev_after_tool = after_tool
            && following.and_then(JsonValue::as_object).is_some_and(|o| {
                o.get("role").and_then(JsonValue::as_str) == Some("developer")
                    && matches!(
                        o.get("type").and_then(JsonValue::as_str),
                        None | Some("message")
                    )
            });
        let should_strip = (is_user(result) || after_tool)
            && (is_user(following) || dev_after_tool)
            && item.as_object().is_some_and(|o| {
                o.get("type").and_then(JsonValue::as_str) == Some("reasoning")
                    && o.get("summary")
                        .and_then(JsonValue::as_array)
                        .is_some_and(|s| s.is_empty())
                    && o.get("encrypted_content")
                        .and_then(JsonValue::as_js_str)
                        .is_some_and(|s| !s.is_empty())
                    && o.get("id")
                        .and_then(JsonValue::as_js_str)
                        .is_none_or(|id| !referenced.contains(id))
                    && o.indices.is_empty()
                    && o.entries.iter().all(|(k, v)| {
                        matches!(
                            k.as_str(),
                            Some("type" | "id" | "status" | "summary" | "encrypted_content")
                        ) || (k.as_str() == Some("content") && v.is_null())
                    })
            });
        if should_strip {
            let mut stripped = item.as_object().cloned().unwrap_or_default();
            stripped.remove("encrypted_content");
            changed = true;
            next.push(JsonValue::Object(stripped));
        } else {
            next.push(item.clone());
        }
    }
    if changed {
        let _ = doc.set("input", JsonValue::Array(next));
    }
}

pub(crate) fn is_kimi_coding_responses_https_url(raw: &str) -> bool {
    let Some((scheme, host, port, path, _)) = parse_http_url_parts(raw) else {
        return false;
    };
    scheme == "https"
        && port.is_none()
        && host == "api.kimi.com"
        && (path == "/coding/v1/responses" || path == "/coding/v1/responses/")
}

fn rewrite_tool_containers(doc: &mut JsonDoc, mut f: impl FnMut(&mut JsonObject)) {
    if let Some(tools) = doc.get_mut("tools").and_then(JsonValue::as_array_mut) {
        for tool in tools.iter_mut() {
            if let Some(obj) = tool.as_object_mut() {
                f(obj);
            }
        }
    }
    if let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) {
        for item in input.iter_mut() {
            if let Some(obj) = item.as_object_mut()
                && obj.get("type").and_then(JsonValue::as_str) == Some("additional_tools")
                && let Some(tools) = obj.get_mut("tools").and_then(JsonValue::as_array_mut)
            {
                for tool in tools.iter_mut() {
                    if let Some(tobj) = tool.as_object_mut() {
                        f(tobj);
                    }
                }
            }
        }
    }
}

pub(crate) fn strip_openai_only_web_search_fields(doc: &mut JsonDoc) {
    rewrite_tool_containers(doc, |tool| {
        if matches!(
            tool.get("type").and_then(JsonValue::as_str),
            Some("web_search" | "web_search_preview")
        ) {
            tool.remove("external_web_access");
            tool.remove("search_context_size");
        }
    });
}

pub(crate) fn strip_muse_spark_unsupported_web_search_fields(
    doc: &mut JsonDoc,
    model_id: &str,
    url: &str,
) {
    let Some((scheme, host, port, path, has_extra)) = parse_http_url_parts(url) else {
        return;
    };
    if has_extra {
        return;
    }
    let clean_path = path.trim_end_matches('/');
    let origin = match port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    };
    let dest = format!("{origin}{clean_path}");
    const META_DEST: &str = "https://api.meta.ai/v1/responses";
    const STRICT_URLS: [&str; 3] = [
        "https://opencode.ai/zen/v1/responses",
        "https://opencode.ai/zen/go/v1/responses",
        META_DEST,
    ];
    if !STRICT_URLS.contains(&dest.as_str()) {
        return;
    }
    if dest != META_DEST {
        let lower = js_trim(model_id).to_ascii_lowercase();
        if !matches!(
            lower.as_str(),
            "muse-spark-1.3-contributor"
                | "muse-spark-1.3-contributor-free"
                | "muse-spark-1.2-contributor"
                | "muse-spark-1.2-contributor-free"
        ) {
            return;
        }
    }
    rewrite_tool_containers(doc, |tool| {
        if tool.get("type").and_then(JsonValue::as_str) == Some("web_search") {
            tool.remove("search_content_types");
            tool.remove("indexed_web_access");
        }
    });
}

pub(crate) fn strip_canonical_only_tool_fields(doc: &mut JsonDoc, include_capability_gated: bool) {
    rewrite_tool_containers(doc, |tool| {
        if include_capability_gated
            && matches!(
                tool.get("type").and_then(JsonValue::as_str),
                Some("web_search" | "web_search_preview")
            )
        {
            tool.remove("external_web_access");
        }
        tool.remove("defer_loading");
    });
}

pub(crate) fn strip_unsupported_search_content_types(doc: &mut JsonDoc) {
    rewrite_tool_containers(doc, |tool| {
        if matches!(
            tool.get("type").and_then(JsonValue::as_str),
            Some("web_search" | "web_search_preview")
        ) {
            tool.remove("search_content_types");
        }
    });
}

pub(crate) fn strip_invalid_item_ids(doc: &mut JsonDoc) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let Some(prefix) = obj
            .get("type")
            .and_then(JsonValue::as_str)
            .and_then(|ty| match ty {
                "message" => Some("msg_"),
                "agent_message" => Some("amsg_"),
                "reasoning" => Some("rs_"),
                "function_call" => Some("fc_"),
                "custom_tool_call" => Some("ctc_"),
                "tool_search_call" => Some("tsc_"),
                "web_search_call" => Some("ws_"),
                _ => None,
            })
        else {
            continue;
        };
        if !obj.contains_key("id") {
            continue;
        }
        let valid = obj
            .get("id")
            .and_then(JsonValue::as_js_str)
            .is_some_and(|id| js_starts_with_ascii(id, prefix));
        if !valid {
            obj.remove("id");
        }
    }
}

pub(crate) fn strip_item_ids_when_unstored(
    doc: &mut JsonDoc,
    require_custom_call_ids: bool,
    preserve_ids: bool,
) {
    let unstored = doc.get("store") == Some(&JsonValue::Bool(false));
    if !unstored && !require_custom_call_ids {
        return;
    }
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let ty = obj.get("type").and_then(JsonValue::as_str);
        if require_custom_call_ids && ty == Some("custom_tool_call") {
            let has_valid_ctc = obj
                .get("id")
                .and_then(JsonValue::as_js_str)
                .is_some_and(|id| js_starts_with_ascii(id, "ctc_"));
            if has_valid_ctc {
                continue;
            }
            if let (Some(call_id), Some(name), Some(inp)) = (
                obj.get("call_id").and_then(JsonValue::as_js_str),
                obj.get("name").and_then(JsonValue::as_js_str),
                obj.get("input").and_then(JsonValue::as_js_str),
            ) {
                let arr = JsonValue::Array(vec![
                    JsonValue::String(call_id.clone()),
                    JsonValue::String(name.clone()),
                    JsonValue::String(inp.clone()),
                ]);
                let digest = sha256_hex(arr.to_json_string().as_bytes());
                obj.set("id", JsonValue::from(format!("ctc_{}", &digest[..40])));
            }
            continue;
        }
        if preserve_ids
            || !unstored
            || !obj.contains_key("id")
            || matches!(
                ty,
                Some("web_search_call" | "video_metadata_call" | "video_read_call")
            )
        {
            continue;
        }
        obj.remove("id");
    }
}
