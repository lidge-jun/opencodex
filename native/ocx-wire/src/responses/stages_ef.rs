//! Responses passthrough Groups E (`up.edit.compaction`) and F (`up.edit.finalize`).
#![forbid(unsafe_code)]

use std::collections::HashSet;

use crate::envelopes::{
    append_checkpoint_continuation_note_js, compaction_item_to_text_js,
    decode_compaction_summary_js, expand_retained_compaction_input, is_compaction_item_type,
    is_js_whitespace,
};
use crate::json_doc::{JsString, JsonDoc, JsonObject, JsonValue};
use crate::responses::destination_strips::{
    strip_invalid_item_ids, strip_item_ids_when_unstored, strip_unsupported_output_include,
    strip_unsupported_search_content_types,
};
use crate::responses::pairing::{
    external_task_input_responses_content, is_repairable_tool_output, orphaned_tool_output_content,
};
use crate::responses::reasoning_sanitize::{
    normalize_configured_reasoning_summary_delivery, sanitize_reasoning_input_content,
    strip_disabled_reasoning_summaries, strip_disabled_verbosity, strip_internal_reasoning_enabled,
};
use crate::responses::surface_guards::has_custom_tool_surface;
use crate::responses::tool_catalog::{normalize_tool_schemas, strip_unsupported_hosted_tools};
use crate::responses::wire_projection::{
    declares_hosted_web_search, normalize_opengateway_responses_input,
    normalize_zai_responses_input, project_hosted_search_history,
    render_compaction_search_history_items,
};
use crate::responses::{
    PipelineConfig, PipelineError, PipelineState, ReasoningWireFormat, StageControl, StageGroup,
    blocked, has_compaction_checkpoint_in_input, make_input_text_part, make_user_message,
    parse_http_url_parts,
};

const COMPACT_PROMPT: &str = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nInclude:\n- Current progress and key decisions made\n- Important context, constraints, or user preferences\n- What remains to be done (clear next steps)\n- Any critical data, examples, or references needed to continue\n\nBe concise, structured, and focused on helping the next LLM seamlessly continue the work.";
const CODEX_FORWARD_RESPONSES_URL: &str = "https://chatgpt.com/backend-api/codex/responses";
const CODEX_RESPONSES_LITE_METADATA_KEY: &str =
    "ws_request_header_x_openai_internal_codex_responses_lite";

pub fn run_group_e(
    doc: &mut JsonDoc,
    config: &PipelineConfig,
    state: &mut PipelineState,
) -> StageControl {
    // E1: budgetCompactionHistory
    if !config.is_openai_operated
        && config
            .compaction_history_max_tokens
            .is_some_and(|m| m >= 256)
        && doc.root().is_object()
        && has_compaction_checkpoint_in_input(doc)
    {
        return blocked(
            "E1:budget_compaction_history",
            StageGroup::E,
            "compaction history token budgeting requires Layer-2 token estimator",
        );
    }

    // E2: buildRoutedCompactionBody
    if config.compaction_request
        && (!config.supports_native_compaction_trigger || config.portable_compaction)
    {
        let prompt = config
            .routed_compaction_prompt
            .as_deref()
            .unwrap_or(COMPACT_PROMPT);
        build_routed_compaction_body(doc, config.responses_lite == Some(true), prompt);
    }

    // E3: repairUnidentifiedToolOutputItems
    repair_unidentified_tool_output_items(doc);

    // E4: stripKimiEmptyAssistantMessages
    strip_kimi_empty_assistant_messages(doc, &config.url);

    // E5: compilePlaintextV2 (canonical forward)
    if config.plaintext_v2_agent_messages && config.is_canonical_forward {
        return blocked(
            "E5:compile_plaintext_v2_canonical",
            StageGroup::E,
            "plaintext v2 agent messages compiler requires Layer-2 alias tracking",
        );
    }

    // E6: scrubOcxCompactionItems
    let strip_native_compaction = config.strip_native_compaction_encrypted_content
        || config.strip_reasoning_encrypted_content;
    if let Err(err) = scrub_ocx_compaction_items(
        doc,
        config.destination_decodes_native_compaction_blob,
        strip_native_compaction,
        !config.compaction_request,
    ) {
        return StageControl::Error(err);
    }

    // E7: sanitizeReasoningInputContent
    let req_plaintext = config.requires_plaintext_reasoning_replay();
    sanitize_reasoning_input_content(
        doc,
        config.preserve_responses_reasoning_content,
        !config.is_openai_operated,
        config.strip_reasoning_encrypted_content || req_plaintext,
        config.drop_foreign_reasoning_item_ids,
        req_plaintext,
        state,
    );

    // E8: stripUnsupportedHostedTools
    strip_unsupported_hosted_tools(
        doc,
        &config.base_url,
        &config.unsupported_hosted_tools,
        &config.unsupported_hosted_tools_with_client_tools,
    );

    // E9: stripInvalidItemIds
    strip_invalid_item_ids(doc);

    // E10: stripItemIdsWhenUnstored
    strip_item_ids_when_unstored(
        doc,
        config.is_xai_destination,
        config.preserve_responses_input_item_ids,
    );

    // E11: normalizeToolSchemas
    let chat_defaults = config.chat_completions_input && config.is_openai_operated;
    if let Some(ctrl) = normalize_tool_schemas(doc, config.is_xai_schema_target, chat_defaults) {
        return ctrl;
    }

    StageControl::Continue
}

pub fn run_group_f(
    doc: &mut JsonDoc,
    config: &PipelineConfig,
    state: &mut PipelineState,
) -> StageControl {
    // F1: reasoning summary delivery + disabled summaries + disabled verbosity
    if let Some(delivery) = &config.model_reasoning_summary_delivery {
        normalize_configured_reasoning_summary_delivery(doc, delivery);
    }
    if config.model_supports_reasoning_summaries == Some(false) {
        strip_disabled_reasoning_summaries(doc);
    }
    if config.model_supports_verbosity == Some(false) {
        strip_disabled_verbosity(doc);
    }

    // F2: modelSuffixBracketStrip
    if config.model_suffix_bracket_strip
        && let Some(model) = doc
            .get("model")
            .and_then(JsonValue::as_str)
            .map(str::to_owned)
    {
        let stripped = strip_bracketed_model_suffix(&model);
        if stripped != model {
            let _ = doc.set("model", JsonValue::from(stripped));
        }
    }

    // F3: normalizeMuseToolChoice
    if config.is_meta_ai_destination
        && let Err(err) = normalize_muse_tool_choice(doc, config.original_tool_choice.as_ref())
    {
        return StageControl::Error(err);
    }

    // F4: canonical forward stream + GPT-6.2/6.3 instructions->developer spread + pool metadata
    if config.is_canonical_forward {
        if doc.root().is_object() && doc.get("stream") != Some(&JsonValue::Bool(true)) {
            let _ = doc.set("stream", JsonValue::Bool(true));
        }
        if config.anthropic_inbound && !config.compaction_request {
            apply_gpt62_63_instructions_developer_spread(doc);
        }
        if config.codex_account_override_non_main_pool
            && doc
                .get("client_metadata")
                .and_then(JsonValue::as_object)
                .is_some()
        {
            return blocked(
                "F4:canonical_forward_stream_and_instructions_spread",
                StageGroup::F,
                "Codex pool client_metadata isolation requires account installation-id derivation",
            );
        }
    }

    // F5: projectHostedSearchHistory
    if doc.root().is_object() {
        let lite_selected = config
            .responses_lite
            .unwrap_or_else(|| client_metadata_responses_lite(doc));
        let project_lite = config.project_responses_lite_hosted_search_history
            && config.url == CODEX_FORWARD_RESPONSES_URL
            && !config.portable_compaction
            && lite_selected;
        if project_lite || !declares_hosted_web_search(doc) {
            project_hosted_search_history(doc);
        }
    }

    // F6: normalizeOpenGatewayResponsesInput + normalizeZaiResponsesInput
    if let Err(err) = normalize_opengateway_responses_input(doc, &config.url, state) {
        return StageControl::Error(err);
    }
    normalize_zai_responses_input(doc, &config.url);

    // F7: validateFinalCustomToolCompatibility
    if !config.is_canonical_forward
        && config.supports_responses_custom_tools == Some(false)
        && has_custom_tool_surface(doc)
    {
        return blocked(
            "F7:validate_final_custom_tool_compat",
            StageGroup::F,
            "final custom-tool compatibility validation requires Layer-2 policy",
        );
    }

    // F8: applyGithubCopilotContextTier
    if config.is_github_copilot {
        return blocked(
            "F8:github_copilot_context_tier",
            StageGroup::F,
            "GitHub Copilot context tier shaping requires Layer-2 Copilot adapter",
        );
    }

    // F9: stripInternalReasoningEnabled + modelCapabilities strips
    if config.is_openai_operated
        || config.reasoning_wire_format != ReasoningWireFormat::GatewayObject
    {
        strip_internal_reasoning_enabled(doc);
    }
    if config.model_cap_responses_output_encrypted_content == Some(false) {
        strip_unsupported_output_include(doc);
    }
    if config.model_cap_responses_web_search_content_types == Some(false) {
        strip_unsupported_search_content_types(doc);
    }

    // F10: xAI continuation replay guard
    if !config.forward
        && !config.stateless
        && config.is_xai_destination
        && doc
            .get("previous_response_id")
            .and_then(JsonValue::as_js_str)
            .is_some()
        && doc.get("instructions").is_some()
    {
        return StageControl::Error(PipelineError::ContinuationReplayRequired);
    }

    // F11: normalizePersistentHistory
    if config.is_openai_operated
        && let Some(ctrl) =
            normalize_persistent_history(doc, config.persistent_history_clamp.as_deref())
    {
        return ctrl;
    }

    StageControl::Continue
}

/// Iterative replacement of every `input_image` object with a compaction placeholder (stack-safe).
fn strip_input_images_deep(root: &JsonValue) -> JsonValue {
    let mut cloned = root.clone();
    let mut stack: Vec<&mut JsonValue> = vec![&mut cloned];
    while let Some(val) = stack.pop() {
        let is_image = val
            .as_object()
            .and_then(|obj| obj.get("type"))
            .and_then(JsonValue::as_str)
            == Some("input_image");
        if is_image {
            *val = make_input_text_part("[image omitted for compaction]");
            continue;
        }
        match val {
            JsonValue::Array(items) => {
                for item in items.iter_mut().rev() {
                    stack.push(item);
                }
            }
            JsonValue::Object(obj) => {
                for (_, v) in obj.entries.iter_mut().rev() {
                    stack.push(v);
                }
                for (_, v) in obj.indices.iter_mut().rev() {
                    stack.push(v);
                }
            }
            _ => {}
        }
    }
    cloned
}

fn build_routed_compaction_body(doc: &mut JsonDoc, responses_lite: bool, prompt: &str) {
    let Some(root) = doc.root_mut().as_object_mut() else {
        return;
    };
    let input_items = root
        .get("input")
        .and_then(JsonValue::as_array)
        .map(<[JsonValue]>::to_vec)
        .unwrap_or_default();
    root.remove("tools");
    root.remove("tool_choice");
    root.remove("parallel_tool_calls");
    root.remove("text");

    let filtered: Vec<JsonValue> = input_items
        .into_iter()
        .filter(|item| {
            !item.as_object().is_some_and(|o| {
                matches!(
                    o.get("type").and_then(JsonValue::as_str),
                    Some("compaction_trigger" | "additional_tools")
                )
            })
        })
        .collect();
    let projected = render_compaction_search_history_items(&filtered, None);
    let mut final_input: Vec<JsonValue> = projected.iter().map(strip_input_images_deep).collect();
    final_input.push(make_user_message(vec![make_input_text_part(prompt)]));

    if responses_lite {
        root.set("parallel_tool_calls", JsonValue::Bool(false));
    }
    root.set("input", JsonValue::Array(final_input));
}

fn repair_unidentified_tool_output_items(doc: &mut JsonDoc) {
    let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) else {
        return;
    };
    for item in input.iter_mut() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let ty = obj.get("type").and_then(JsonValue::as_str);
        if !matches!(ty, Some("function_call_output" | "custom_tool_call_output")) {
            continue;
        }
        if obj
            .get("call_id")
            .and_then(JsonValue::as_js_str)
            .is_some_and(|s| !s.is_empty())
        {
            continue;
        }
        if let Some(task_input) = external_task_input_responses_content(obj) {
            *item = make_user_message(task_input);
            continue;
        }
        if !is_repairable_tool_output(obj.get("output")) {
            continue;
        }
        *item = make_user_message(orphaned_tool_output_content(obj.get("output"), ""));
    }
}

fn is_kimi_coding_responses_url(url: &str) -> bool {
    let Some((_, host, _, path, _)) = parse_http_url_parts(url) else {
        return false;
    };
    host == "api.kimi.com" && (path == "/coding/v1/responses" || path == "/coding/v1/responses/")
}

fn is_empty_kimi_text_part(part: &JsonValue) -> bool {
    let Some(obj) = part.as_object() else {
        return false;
    };
    if !matches!(
        obj.get("type").and_then(JsonValue::as_str),
        Some("text" | "input_text" | "output_text")
    ) || obj
        .get("text")
        .and_then(JsonValue::as_js_str)
        .is_none_or(|s| !s.is_empty())
    {
        return false;
    }
    obj.indices.is_empty()
        && obj.entries.iter().all(|(k, v)| {
            matches!(k.as_str(), Some("type" | "text"))
                || (matches!(k.as_str(), Some("annotations" | "logprobs"))
                    && v.as_array().is_some_and(|a| a.is_empty()))
        })
}

fn is_empty_kimi_assistant_message(item: &JsonValue) -> bool {
    let Some(obj) = item.as_object() else {
        return false;
    };
    if obj.get("role").and_then(JsonValue::as_str) != Some("assistant")
        || !matches!(
            obj.get("type").and_then(JsonValue::as_str),
            None | Some("message")
        )
    {
        return false;
    }
    if !obj.indices.is_empty()
        || !obj.entries.iter().all(|(k, _)| {
            matches!(
                k.as_str(),
                Some("type" | "role" | "content" | "id" | "status" | "phase")
            )
        })
    {
        return false;
    }
    match obj.get("content") {
        Some(JsonValue::String(s)) => s.is_empty(),
        Some(JsonValue::Array(parts)) => parts.iter().all(is_empty_kimi_text_part),
        _ => false,
    }
}

fn strip_kimi_empty_assistant_messages(doc: &mut JsonDoc, url: &str) {
    if !is_kimi_coding_responses_url(url) {
        return;
    }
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
    let kept: Vec<JsonValue> = input
        .iter()
        .filter(|item| {
            !is_empty_kimi_assistant_message(item)
                || item
                    .as_object()
                    .and_then(|o| o.get("id"))
                    .and_then(JsonValue::as_js_str)
                    .is_some_and(|id| referenced.contains(id))
        })
        .cloned()
        .collect();
    if kept.len() != input.len() {
        let _ = doc.set("input", JsonValue::Array(kept));
    }
}

fn scrub_ocx_compaction_items(
    doc: &mut JsonDoc,
    destination_decodes_native_blob: bool,
    thread_serving_identity_changed: bool,
    add_continuation_note: bool,
) -> Result<(), PipelineError> {
    let Some(input) = doc.get("input").and_then(JsonValue::as_array) else {
        return Ok(());
    };
    let expanded_opt = expand_retained_compaction_input(input)?;
    let mut changed = expanded_opt.is_some();
    let working = expanded_opt.unwrap_or_else(|| input.to_vec());
    let mut decoded_checkpoint = false;
    let mut next_input = Vec::with_capacity(working.len());
    for item in working {
        let Some(obj) = item.as_object() else {
            next_input.push(item);
            continue;
        };
        if !obj
            .get("type")
            .and_then(JsonValue::as_str)
            .is_some_and(is_compaction_item_type)
        {
            next_input.push(item);
            continue;
        }
        let Some(encrypted) = obj.get("encrypted_content").and_then(JsonValue::as_js_str) else {
            next_input.push(item);
            continue;
        };
        let decoded = decode_compaction_summary_js(encrypted);
        if decoded.is_none() && destination_decodes_native_blob && !thread_serving_identity_changed
        {
            next_input.push(item);
            continue;
        }
        changed = true;
        if decoded.is_some() {
            decoded_checkpoint = true;
        }
        let text = compaction_item_to_text_js(Some(encrypted));
        next_input.push(make_user_message(vec![make_input_text_part(text)]));
    }
    if !changed {
        return Ok(());
    }
    let _ = doc.set("input", JsonValue::Array(next_input));
    if add_continuation_note && decoded_checkpoint {
        let existing = doc.get("instructions").and_then(JsonValue::as_js_str);
        let note = append_checkpoint_continuation_note_js(existing);
        let _ = doc.set("instructions", JsonValue::String(note));
    }
    Ok(())
}

fn strip_bracketed_model_suffix(model_id: &str) -> String {
    let trimmed_end = model_id.trim_end_matches(is_js_whitespace);
    let suffix_end = trimmed_end.len();
    if suffix_end == 0 || !trimmed_end.ends_with(']') {
        return model_id.to_owned();
    }
    let bytes = model_id.as_bytes();
    let mut i = suffix_end - 1;
    let mut suffix_start = None;
    while i > 0 {
        i -= 1;
        if bytes[i] == b']' {
            break;
        }
        if bytes[i] == b'[' {
            suffix_start = Some(i);
        }
    }
    match suffix_start {
        Some(idx) => model_id[..idx].to_owned(),
        None => model_id.to_owned(),
    }
}

fn normalize_muse_tool_choice(
    doc: &mut JsonDoc,
    original_choice: Option<&JsonValue>,
) -> Result<(), PipelineError> {
    let kind = |val: Option<&JsonValue>| -> Result<bool, PipelineError> {
        match val {
            None => Ok(false),
            Some(JsonValue::String(s)) if s == "auto" => Ok(false),
            Some(JsonValue::String(s)) if s == "none" => Ok(true),
            _ => Err(PipelineError::MuseToolChoiceCompatibility),
        }
    };
    let orig_none = kind(original_choice)?;
    let eff_none = kind(doc.get("tool_choice"))?;
    if !orig_none && !eff_none {
        return Ok(());
    }
    let Some(root) = doc.root_mut().as_object_mut() else {
        return Ok(());
    };
    root.remove("tool_choice");
    root.remove("parallel_tool_calls");
    root.set("tools", JsonValue::Array(Vec::new()));
    if let Some(input) = root.get_mut("input").and_then(JsonValue::as_array_mut) {
        input.retain(|item| {
            item.as_object()
                .and_then(|o| o.get("type"))
                .and_then(JsonValue::as_str)
                != Some("additional_tools")
        });
    }
    Ok(())
}

/// Preserves exact JS destructuring key order:
/// `const { instructions, input, ...rest } = finalBody; finalBody = { ...rest, input: [dev, ...input] };`
fn apply_gpt62_63_instructions_developer_spread(doc: &mut JsonDoc) {
    let Some(root) = doc.root_mut().as_object_mut() else {
        return;
    };
    let is_target_model = matches!(
        root.get("model").and_then(JsonValue::as_str),
        Some("gpt-6.2-sol" | "gpt-6.2-astra" | "gpt-6.3-astra")
    );
    if !is_target_model {
        return;
    }
    let has_nonempty_instr = root
        .get("instructions")
        .and_then(JsonValue::as_js_str)
        .is_some_and(|s| !s.is_empty());
    let has_input_arr = root.get("input").and_then(JsonValue::as_array).is_some();
    if !has_nonempty_instr || !has_input_arr {
        return;
    }
    let Some(instr) = root
        .remove("instructions")
        .and_then(|v| v.as_js_str().cloned())
    else {
        return;
    };
    let Some(mut removed_input) = root.remove("input") else {
        return;
    };
    let Some(old_input) = removed_input.as_array_mut().map(std::mem::take) else {
        return;
    };
    let mut dev = JsonObject::new();
    dev.set("type", JsonValue::from("message"));
    dev.set("role", JsonValue::from("developer"));
    dev.set(
        "content",
        JsonValue::Array(vec![make_input_text_part(instr)]),
    );
    let mut new_input = Vec::with_capacity(old_input.len() + 1);
    new_input.push(JsonValue::Object(dev));
    new_input.extend(old_input);
    root.set("input", JsonValue::Array(new_input));
}

fn client_metadata_responses_lite(doc: &JsonDoc) -> bool {
    let Some(cm) = doc.get("client_metadata").and_then(JsonValue::as_object) else {
        return false;
    };
    cm.iter().all(|(_, v)| v.as_js_str().is_some())
        && cm
            .get(CODEX_RESPONSES_LITE_METADATA_KEY)
            .and_then(JsonValue::as_str)
            == Some("true")
}

fn normalize_persistent_history(doc: &mut JsonDoc, clamp: Option<&str>) -> Option<StageControl> {
    doc.get("model").and_then(JsonValue::as_str)?;
    let has_persistent_cfg = doc
        .get("input")
        .and_then(JsonValue::as_array)
        .is_some_and(|input| {
            input.iter().any(|item| {
                item.as_object().is_some_and(|o| {
                    o.get("type").and_then(JsonValue::as_str) == Some("configuration_update")
                        && o.get("reasoning")
                            .and_then(JsonValue::as_object)
                            .and_then(|r| r.get("effort"))
                            .and_then(JsonValue::as_str)
                            == Some("disabled")
                })
            })
        });
    if !has_persistent_cfg {
        return None;
    }
    let Some(effort) = clamp else {
        return Some(blocked(
            "F11:normalize_persistent_history",
            StageGroup::F,
            "persistent history clamp requires native catalog effort table",
        ));
    };
    if let Some(input) = doc.get_mut("input").and_then(JsonValue::as_array_mut) {
        for item in input.iter_mut() {
            if let Some(o) = item.as_object_mut()
                && o.get("type").and_then(JsonValue::as_str) == Some("configuration_update")
                && let Some(r) = o.get_mut("reasoning").and_then(JsonValue::as_object_mut)
                && r.get("effort").and_then(JsonValue::as_str) == Some("disabled")
            {
                r.set("effort", JsonValue::from(effort));
            }
        }
    }
    None
}
