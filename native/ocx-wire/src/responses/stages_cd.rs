//! Responses passthrough Groups C (`up.edit.destination`) and D (`up.edit.tools`).
#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};

use crate::json_doc::{JsString, JsonDoc, JsonObject, JsonValue};
use crate::responses::destination_strips::{
    is_kimi_coding_responses_https_url, repair_url_citation_annotations,
    strip_ark_kimi_orphan_cipher, strip_canonical_only_chatgpt_top_level_fields,
    strip_canonical_only_input_items, strip_canonical_only_tool_fields,
    strip_canonical_only_top_level_fields, strip_internal_chat_message_metadata_passthrough,
    strip_muse_spark_unsupported_web_search_fields, strip_openai_only_web_search_fields,
    strip_provider_input_item_metadata, strip_unsupported_output_include,
};
use crate::responses::tool_catalog::{
    promote_client_loaded_tools, repair_legacy_dotted_tool_call_names,
};
use crate::responses::{
    PipelineConfig, PipelineState, StageControl, StageGroup, blocked,
    has_compaction_checkpoint_in_input, sha256_hex,
};

const MAX_RESPONSES_CALL_ID_LENGTH: usize = 64;
const REPAIRED_CALL_ID_PREFIX: &str = "call_ocx_";
const REPAIRED_CALL_ID_DIGEST_LENGTH: usize =
    MAX_RESPONSES_CALL_ID_LENGTH - REPAIRED_CALL_ID_PREFIX.len();
const POSIT_CACHE_MARKER_MAX_DEPTH: usize = 64;
const POSIT_CACHE_MARKER_MAX_NODES: usize = 100_000;

pub fn run_group_c(
    doc: &mut JsonDoc,
    config: &PipelineConfig,
    state: &mut PipelineState,
) -> StageControl {
    // C1 & C2 / C3
    if config.forward {
        strip_unsupported_forward_params(doc, config.is_canonical_forward);
        if config.is_canonical_forward {
            strip_canonical_forward_sampling_params(doc);
            strip_deprecated_prompt_cache_retention(doc, &config.model_id);
            strip_canonical_forward_prompt_cache_options(doc);
            normalize_canonical_forward_prompt_envelope(doc);
            normalize_canonical_forward_continuation_envelope(doc);
        }
    } else {
        strip_rejected_sampling_params(doc, config.no_stop_model, config.no_penalty_model);
        if config.has_configured_hosted_tools {
            return blocked(
                "C3:routed_sampling_and_hosted_tools",
                StageGroup::C,
                "configured hosted tool substitution requires Layer-2 hosted tool catalog",
            );
        }
        if has_image_gen_client_tools(doc) {
            return blocked(
                "C3:routed_sampling_and_hosted_tools",
                StageGroup::C,
                "image_gen client tool normalization requires Layer-2 image-gen adapter",
            );
        }
    }

    // C4: messages output floor
    if (config.anthropic_inbound || config.chat_inbound) && config.is_official_openai_responses {
        apply_openai_messages_output_floor(doc);
    }

    // C5: repairOversizedReplayCallIds
    if config.forward || config.previous_response_input_expanded {
        repair_oversized_replay_call_ids(doc);
    }

    // C6: stripUnsupportedReasoningSummaryDelivery + stripNoneReasoningSummary
    if config.catalog_supports_reasoning_summaries == Some(false) {
        strip_unsupported_reasoning_summary_delivery(doc);
    }
    strip_none_reasoning_summary(doc);

    // C7: restoreBridgedWebSearchCalls
    if config.web_search_bridge_enabled && has_web_search_call_with_id(doc) {
        return blocked(
            "C7:restore_bridged_web_search_calls",
            StageGroup::C,
            "bridged web search restoration requires runtime replay cache",
        );
    }

    // C8: backfillWebSearchQueries
    backfill_web_search_queries(doc);

    // C9: repairLegacyDottedToolCallNames
    repair_legacy_dotted_tool_call_names(doc);

    // C10: OpenAI-operated destination cleanup
    if config.is_openai_operated {
        strip_provider_input_item_metadata(doc);
        repair_url_citation_annotations(doc);
    }

    // C11: non-canonical destination strips
    if !config.is_canonical_forward {
        if !config.preserve_responses_message_metadata {
            strip_internal_chat_message_metadata_passthrough(doc);
        }
        if !config.is_openai_operated {
            if !config.compaction_request
                && doc.root().is_object()
                && has_compaction_checkpoint_in_input(doc)
            {
                return blocked(
                    "C11:non_canonical_destination_strips",
                    StageGroup::C,
                    "compaction history framing requires Layer-2 framing engine",
                );
            }
            strip_canonical_only_top_level_fields(doc);
            strip_canonical_only_input_items(doc, state);
        }
        if !config.is_meta_ai_destination {
            promote_client_loaded_tools(doc, state);
        }
    }

    StageControl::Continue
}

pub fn run_group_d(
    doc: &mut JsonDoc,
    config: &PipelineConfig,
    _state: &mut PipelineState,
) -> StageControl {
    if !config.is_canonical_forward {
        // D1: stripCanonicalOnlyChatgptTopLevelFields
        strip_canonical_only_chatgpt_top_level_fields(doc);

        // D2: rewriteRoutedCustomToolsForUpstream
        if config.supports_responses_custom_tools != Some(true) && has_custom_tool_surface(doc) {
            return blocked(
                "D2:rewrite_routed_custom_tools",
                StageGroup::D,
                "routed custom tool lowering requires Layer-2 custom-tool compatibility state",
            );
        }

        // D3: rewriteRoutedToolSearchForUpstream
        if has_tool_search_surface(doc) {
            return blocked(
                "D3:rewrite_routed_tool_search",
                StageGroup::D,
                "routed tool_search lowering requires Layer-2 tool-search compatibility state",
            );
        }

        // D4: compilePlaintextV2 (non-canonical)
        if config.plaintext_v2_agent_messages
            && !config.compaction_request
            && config.supports_plaintext_v2_agent_messages
        {
            return blocked(
                "D4:compile_plaintext_v2_agent_messages",
                StageGroup::D,
                "plaintext v2 agent messages compiler requires Layer-2 alias tracking",
            );
        }

        // D5: rewriteRoutedNamespaceToolsForUpstream
        if has_namespace_tool_surface(doc) {
            return blocked(
                "D5:rewrite_routed_namespace_tools",
                StageGroup::D,
                "routed namespace tool flattening requires Layer-2 alias tracking",
            );
        }

        // D6: normalizeXaiResponsesWebSearch + injectXaiResponsesXSearch
        if (config.is_xai_destination || config.is_opencode_go_responses)
            && has_xai_web_search_surface(doc)
        {
            return blocked(
                "D6:xai_web_search_and_x_search",
                StageGroup::D,
                "xAI web_search/x_search normalization requires Layer-2 xAI dialect adapter",
            );
        }

        // D7: stripArkKimiOrphanCipher + stripUnsupportedOutputInclude
        let ark_kimi = !config.forward && config.ark_kimi_model;
        if ark_kimi {
            strip_ark_kimi_orphan_cipher(doc);
        }
        if config.is_xai_destination
            || config.is_meta_ai_destination
            || config.is_azure_responses
            || is_kimi_coding_responses_https_url(&config.url)
            || ark_kimi
            || config.is_opencode_go_responses
        {
            strip_unsupported_output_include(doc);
        }

        // D8: stripOpenAiOnlyWebSearchFields + stripMuseSparkUnsupportedWebSearchFields
        if config.supports_openai_web_search_tool_fields == Some(false) {
            strip_openai_only_web_search_fields(doc);
        }
        strip_muse_spark_unsupported_web_search_fields(doc, &config.model_id, &config.url);

        // D9: rewriteMuseToolNamesForUpstream
        if config.is_meta_ai_destination {
            return blocked(
                "D9:rewrite_muse_tool_names",
                StageGroup::D,
                "Meta Muse tool-name aliasing requires Layer-2 alias table",
            );
        }

        // D10: stripCanonicalOnlyToolFields
        strip_canonical_only_tool_fields(
            doc,
            config.supports_openai_web_search_tool_fields == Some(false),
        );
    }

    // D11: promoteResponsesAdditionalTools
    let should_promote_additional = config.promote_additional_tools
        || (!config.forward && (config.is_opencode_go_responses || config.is_xai_destination));
    if should_promote_additional && has_additional_tools_item(doc) {
        return blocked(
            "D11:promote_additional_tools",
            StageGroup::D,
            "additional_tools promotion requires Layer-2 tool promotion",
        );
    }

    // D12: normalizeResponsesCodeMode
    if has_code_mode_surface(doc) {
        return blocked(
            "D12:normalize_responses_code_mode",
            StageGroup::D,
            "code_mode Responses normalization requires Layer-2 code-mode adapter",
        );
    }

    StageControl::Continue
}

fn strip_unsupported_forward_params(doc: &mut JsonDoc, canonical: bool) {
    let _ = doc.remove("metadata");
    if canonical {
        let _ = doc.remove("max_output_tokens");
        let _ = doc.remove("safety_identifier");
    }
}

fn strip_canonical_forward_sampling_params(doc: &mut JsonDoc) {
    for key in [
        "temperature",
        "top_p",
        "stop",
        "user",
        "presence_penalty",
        "frequency_penalty",
    ] {
        let _ = doc.remove(key);
    }
}

fn strip_deprecated_prompt_cache_retention(doc: &mut JsonDoc, model_id: &str) {
    if model_id == "gpt-5.6" || model_id.starts_with("gpt-5.6-") {
        let _ = doc.remove("prompt_cache_retention");
    }
}

fn strip_canonical_forward_prompt_cache_options(doc: &mut JsonDoc) {
    let _ = doc.remove("prompt_cache_options");
}

fn is_canonical_forward_system_message(item: &JsonValue) -> bool {
    let Some(obj) = item.as_object() else {
        return false;
    };
    let ty = obj.get("type").and_then(JsonValue::as_str);
    (ty.is_none() || ty == Some("message"))
        && obj.get("role").and_then(JsonValue::as_str) == Some("system")
}

fn canonical_forward_system_text(obj: &JsonObject) -> Option<String> {
    match obj.get("content") {
        None => Some(String::new()),
        Some(JsonValue::String(s)) => Some(s.to_string_lossy().into_owned()),
        Some(JsonValue::Array(blocks)) => {
            let mut text = String::new();
            for block in blocks {
                let bobj = block.as_object()?;
                let ty = bobj.get("type").and_then(JsonValue::as_str)?;
                if ty != "input_text" && ty != "text" {
                    return None;
                }
                let s = bobj.get("text").and_then(JsonValue::as_js_str)?;
                text.push_str(&s.to_string_lossy());
            }
            Some(text)
        }
        _ => None,
    }
}

fn normalize_canonical_forward_prompt_envelope(doc: &mut JsonDoc) {
    let Some(root) = doc.root_mut().as_object_mut() else {
        return;
    };
    let strip_truncation = root.contains_key("truncation");
    let Some(input) = root.get("input").and_then(JsonValue::as_array) else {
        if strip_truncation {
            root.remove("truncation");
        }
        return;
    };
    let mut folded_parts = Vec::new();
    let mut saw_system = false;
    let mut can_fold_all = true;
    for item in input {
        if !is_canonical_forward_system_message(item) {
            continue;
        }
        saw_system = true;
        if let Some(text) = item.as_object().and_then(canonical_forward_system_text) {
            folded_parts.push(text);
        } else {
            can_fold_all = false;
            break;
        }
    }
    if !strip_truncation && (!saw_system || !can_fold_all) {
        return;
    }
    if strip_truncation {
        root.remove("truncation");
    }
    if saw_system && can_fold_all {
        let filtered: Vec<JsonValue> = root
            .get("input")
            .and_then(JsonValue::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|item| !is_canonical_forward_system_message(item))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        root.set("input", JsonValue::Array(filtered));
        let folded = folded_parts.join("\n\n");
        if !folded.is_empty() {
            let existing = root
                .get("instructions")
                .and_then(JsonValue::as_js_str)
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            let merged = if !existing.is_empty() {
                format!("{existing}\n\n{folded}")
            } else {
                folded
            };
            root.set("instructions", JsonValue::from(merged));
        }
    }
}

fn strip_prompt_cache_breakpoints_rec(
    value: &JsonValue,
    nodes: &mut usize,
    depth: usize,
) -> Option<(JsonValue, bool)> {
    *nodes += 1;
    if depth > POSIT_CACHE_MARKER_MAX_DEPTH || *nodes > POSIT_CACHE_MARKER_MAX_NODES {
        return None;
    }
    match value {
        JsonValue::Array(items) => {
            let mut changed = false;
            let mut next = Vec::with_capacity(items.len());
            for entry in items {
                let (v, c) = strip_prompt_cache_breakpoints_rec(entry, nodes, depth + 1)?;
                changed |= c;
                next.push(v);
            }
            Some((
                if changed {
                    JsonValue::Array(next)
                } else {
                    value.clone()
                },
                changed,
            ))
        }
        JsonValue::Object(obj) => {
            let mut changed = obj.contains_key("prompt_cache_breakpoint");
            let mut next = obj.clone();
            next.remove("prompt_cache_breakpoint");
            for (k, v) in obj.iter() {
                if k.as_str() == Some("prompt_cache_breakpoint") {
                    continue;
                }
                let (nv, c) = strip_prompt_cache_breakpoints_rec(v, nodes, depth + 1)?;
                if c {
                    changed = true;
                    next.set(k.into_owned(), nv);
                }
            }
            Some((
                if changed {
                    JsonValue::Object(next)
                } else {
                    value.clone()
                },
                changed,
            ))
        }
        _ => Some((value.clone(), false)),
    }
}

fn normalize_canonical_forward_continuation_envelope(doc: &mut JsonDoc) {
    let Some(root) = doc.root_mut().as_object_mut() else {
        return;
    };
    let Some(input) = root.get("input").and_then(JsonValue::as_array) else {
        return;
    };
    let mut working = input.to_vec();
    let mut changed = false;
    if root.get("store") == Some(&JsonValue::Bool(false)) {
        let before = working.len();
        working.retain(|item| {
            item.as_object()
                .and_then(|o| o.get("type"))
                .and_then(JsonValue::as_str)
                != Some("item_reference")
        });
        if working.len() != before {
            changed = true;
        }
    }
    let mut nodes = 0;
    if let Some((mut val, marker_changed)) =
        strip_prompt_cache_breakpoints_rec(&JsonValue::Array(working.clone()), &mut nodes, 0)
        && marker_changed
        && let Some(arr) = val.as_array_mut()
    {
        working = std::mem::take(arr);
        changed = true;
    }
    if changed {
        root.set("input", JsonValue::Array(working));
    }
}

fn strip_rejected_sampling_params(doc: &mut JsonDoc, no_stop: bool, no_penalty: bool) {
    if no_stop {
        let _ = doc.remove("stop");
    }
    if no_penalty {
        let _ = doc.remove("presence_penalty");
        let _ = doc.remove("frequency_penalty");
    }
}

fn apply_openai_messages_output_floor(doc: &mut JsonDoc) {
    let Some(n) = doc.get("max_output_tokens").and_then(JsonValue::as_f64) else {
        return;
    };
    if n.is_finite() && n.fract() == 0.0 && n > 0.0 && n < 16.0 {
        let _ = doc.set("max_output_tokens", JsonValue::Number(16.0));
    }
}

fn repair_oversized_replay_call_ids(doc: &mut JsonDoc) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    let mut occupied: HashSet<String> = HashSet::new();
    for item in input.iter() {
        if let Some(id) = item
            .as_object()
            .and_then(|o| o.get("call_id"))
            .and_then(JsonValue::as_js_str)
            && id.utf16_len() <= MAX_RESPONSES_CALL_ID_LENGTH
        {
            occupied.insert(id.to_string_lossy().into_owned());
        }
    }
    let mut aliases: HashMap<String, String> = HashMap::new();
    for item in input.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let Some(original_js) = obj.get("call_id").and_then(JsonValue::as_js_str) else {
            continue;
        };
        if original_js.utf16_len() <= MAX_RESPONSES_CALL_ID_LENGTH {
            continue;
        }
        let original = original_js.to_string_lossy().into_owned();
        let alias = if let Some(existing) = aliases.get(&original) {
            existing.clone()
        } else {
            let mut salt = 0u64;
            let computed = loop {
                let hash_input = if salt == 0 {
                    original.clone()
                } else {
                    format!("{original}\0{salt}")
                };
                let digest = sha256_hex(hash_input.as_bytes());
                let candidate = format!(
                    "{REPAIRED_CALL_ID_PREFIX}{}",
                    &digest[..REPAIRED_CALL_ID_DIGEST_LENGTH]
                );
                salt += 1;
                if !occupied.contains(&candidate) {
                    break candidate;
                }
            };
            occupied.insert(computed.clone());
            aliases.insert(original, computed.clone());
            computed
        };
        obj.set("call_id", JsonValue::from(alias));
    }
}

fn strip_unsupported_reasoning_summary_delivery(doc: &mut JsonDoc) {
    let remove_whole = match doc
        .get_mut("stream_options")
        .and_then(JsonValue::as_object_mut)
    {
        Some(so) if so.contains_key("reasoning_summary_delivery") => {
            so.remove("reasoning_summary_delivery");
            so.is_empty()
        }
        _ => return,
    };
    if remove_whole {
        let _ = doc.remove("stream_options");
    }
}

fn strip_none_reasoning_summary(doc: &mut JsonDoc) {
    let remove_whole = match doc.get_mut("reasoning").and_then(JsonValue::as_object_mut) {
        Some(r) if r.get("summary").and_then(JsonValue::as_str) == Some("none") => {
            r.remove("summary");
            r.is_empty()
        }
        _ => return,
    };
    if remove_whole {
        let _ = doc.remove("reasoning");
    }
}

fn backfill_web_search_queries(doc: &mut JsonDoc) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        if obj.get("type").and_then(JsonValue::as_str) != Some("web_search_call") {
            continue;
        }
        let Some(action) = obj.get_mut("action").and_then(JsonValue::as_object_mut) else {
            continue;
        };
        if action.get("type").and_then(JsonValue::as_str) != Some("search") {
            continue;
        }
        let query_str = action.get("query").and_then(JsonValue::as_js_str).cloned();
        let queries_arr = action
            .get("queries")
            .and_then(JsonValue::as_array)
            .map(<[JsonValue]>::to_vec);
        if let Some(queries) = queries_arr {
            if queries.is_empty() {
                let q = query_str.unwrap_or_else(|| JsString::from(""));
                action.set("query", JsonValue::String(q.clone()));
                action.set("queries", JsonValue::Array(vec![JsonValue::String(q)]));
            } else if query_str.is_none()
                && queries.iter().all(|e| e.as_js_str().is_some())
                && let Some(first) = queries[0].as_js_str()
            {
                action.set("query", JsonValue::String(first.clone()));
            }
        } else if let Some(q) = query_str {
            action.set("queries", JsonValue::Array(vec![JsonValue::String(q)]));
        }
    }
}

fn has_web_search_call_with_id(doc: &JsonDoc) -> bool {
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("web_search_call")
                        && o.get("id").and_then(JsonValue::as_js_str).is_some()
                })
            })
        })
}

fn any_tool_matching(doc: &JsonDoc, pred: impl Fn(&JsonObject) -> bool) -> bool {
    if let Some(tools) = doc.get("tools").and_then(JsonValue::as_array)
        && tools.iter().any(|t| t.as_object().is_some_and(&pred))
    {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("additional_tools")
                        && o.get("tools")
                            .and_then(JsonValue::as_array)
                            .is_some_and(|tools| {
                                tools.iter().any(|t| t.as_object().is_some_and(&pred))
                            })
                })
            })
        })
}

fn has_image_gen_client_tools(doc: &JsonDoc) -> bool {
    any_tool_matching(doc, |t| {
        matches!(
            t.get("type").and_then(JsonValue::as_str),
            Some("image_generation" | "image_gen")
        )
    })
}

fn has_custom_tool_surface(doc: &JsonDoc) -> bool {
    if any_tool_matching(doc, |t| {
        t.get("type").and_then(JsonValue::as_str) == Some("custom")
            || (t.get("type").and_then(JsonValue::as_str) == Some("namespace")
                && t.get("tools")
                    .and_then(JsonValue::as_array)
                    .is_some_and(|arr| {
                        arr.iter().any(|c| {
                            c.as_object()
                                .and_then(|o| o.get("type"))
                                .and_then(JsonValue::as_str)
                                == Some("custom")
                        })
                    }))
    }) {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                matches!(
                    item.as_object()
                        .and_then(|o| o.get("type"))
                        .and_then(JsonValue::as_str),
                    Some("custom_tool_call" | "custom_tool_call_output")
                )
            })
        })
}

fn has_tool_search_surface(doc: &JsonDoc) -> bool {
    if any_tool_matching(doc, |t| {
        t.get("type").and_then(JsonValue::as_str) == Some("tool_search")
    }) {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                matches!(
                    item.as_object()
                        .and_then(|o| o.get("type"))
                        .and_then(JsonValue::as_str),
                    Some("tool_search_call" | "tool_search_output")
                )
            })
        })
}

fn has_namespace_tool_surface(doc: &JsonDoc) -> bool {
    if any_tool_matching(doc, |t| {
        t.get("type").and_then(JsonValue::as_str) == Some("namespace")
    }) {
        return true;
    }
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object()
                    .is_some_and(|o| o.get("namespace").and_then(JsonValue::as_str).is_some())
            })
        })
}

fn has_xai_web_search_surface(doc: &JsonDoc) -> bool {
    any_tool_matching(doc, |t| {
        t.get("type")
            .and_then(JsonValue::as_str)
            .is_some_and(|ty| ty.starts_with("web_search") || ty == "x_search")
    })
}

fn has_additional_tools_item(doc: &JsonDoc) -> bool {
    doc.get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object()
                    .and_then(|o| o.get("type"))
                    .and_then(JsonValue::as_str)
                    == Some("additional_tools")
            })
        })
}

fn has_code_mode_surface(doc: &JsonDoc) -> bool {
    any_tool_matching(doc, |t| {
        matches!(t.get("type").and_then(JsonValue::as_str), Some("code_mode"))
            || t.get("name").and_then(JsonValue::as_str) == Some("exec")
    })
}
