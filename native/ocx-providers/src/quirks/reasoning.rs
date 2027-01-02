//! OpenAI-Chat reasoning replay, effort mapping, thinking toggles/budgets, and `reasoning_split`.
//! Mirrors `src/adapters/openai-chat/reasoning-replay.ts`, `src/adapters/openai-chat/reasoning-wire.ts`,
//! and `src/reasoning-effort.ts`.

use std::collections::{HashMap, HashSet};

use ocx_wire::{JsonDoc, JsonObject, JsonValue};
use url::Url;

use crate::definition::{ProviderConfig, ProviderRegistryEntry};
use crate::quirks::destination::mistral::is_canonical_mistral_chat;
use crate::resolve_merge::{legacy_model_value, model_in_list};
use crate::resolve_reasoning::reasoning_capabilities_from_config;

pub const REASONING_EFFORT_OMIT_SENTINEL: &str = "__omit__";
const CODEX_REASONING_ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];

pub fn is_deepseek_thinking_model(model_id: &str) -> bool {
    let lower = model_id.to_ascii_lowercase();
    let tail = lower.rsplit('/').next().unwrap_or(&lower);
    let Some(rest) = tail.strip_prefix("deepseek-") else {
        return false;
    };
    let after_ver = if let Some(vrest) = rest.strip_prefix('v') {
        let bytes = vrest.as_bytes();
        let mut i = 0;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == 0 {
            return false;
        }
        while i < bytes.len() && bytes[i] == b'.' {
            let dot = i;
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i == start {
                i = dot;
                break;
            }
        }
        match vrest.get(i..).and_then(|s| s.strip_prefix('-')) {
            Some(after) => after,
            None => return false,
        }
    } else {
        rest
    };
    for token in ["flash", "pro"] {
        if let Some(rem) = after_ver.strip_prefix(token)
            && (rem.is_empty()
                || rem.starts_with('-')
                || rem.starts_with('_')
                || rem.starts_with(':'))
        {
            return true;
        }
    }
    false
}

pub fn is_reflection_thinking_model(model_id: &str) -> bool {
    let lower = model_id.to_ascii_lowercase();
    let tail = lower.rsplit('/').next().unwrap_or(&lower);
    for token in ["reflection", "stealth"] {
        if let Some(rem) = tail.strip_prefix(token)
            && (rem.is_empty()
                || rem.starts_with('-')
                || rem.starts_with('_')
                || rem.starts_with(':')
                || rem.starts_with('/')
                || rem.starts_with('.'))
        {
            return true;
        }
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReasoningReplayPolicy {
    pub preserve: bool,
    pub placeholder: bool,
}

pub fn chat_reasoning_replay_policy(
    provider: &ProviderConfig,
    model_id: &str,
) -> ReasoningReplayPolicy {
    let preserve = match provider.preserve_reasoning_content_models.as_deref() {
        None => is_deepseek_thinking_model(model_id) || is_reflection_thinking_model(model_id),
        Some(list) => model_in_list(Some(list), model_id),
    };
    let placeholder = preserve
        && match provider.requires_reasoning_placeholder_models.as_deref() {
            None => true,
            Some(list) => model_in_list(Some(list), model_id),
        };
    ReasoningReplayPolicy {
        preserve,
        placeholder,
    }
}

/// Replays `reasoning_content` onto assistant messages when required by policy.
/// Skips canonical Mistral Chat and `reasoningDetailsModels` (0 bytes changed).
pub fn apply_chat_reasoning_replay(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    model_id: &str,
    cached_by_call_id: &HashMap<String, String>,
) -> bool {
    let policy = chat_reasoning_replay_policy(provider, model_id);
    if !policy.preserve
        || is_canonical_mistral_chat(provider)
        || model_in_list(provider.reasoning_details_models.as_deref(), model_id)
    {
        return false;
    }
    let has_tools = doc
        .get("tools")
        .and_then(JsonValue::as_array)
        .is_some_and(|t| !t.is_empty());
    let Some(messages) = doc.get_mut("messages").and_then(JsonValue::as_array_mut) else {
        return false;
    };

    let mut changed = false;
    for msg in messages.iter_mut() {
        let Some(obj) = msg.as_object_mut() else {
            continue;
        };
        if obj.get("role").and_then(JsonValue::as_str) != Some("assistant") {
            continue;
        }
        if obj
            .get("reasoning_content")
            .and_then(JsonValue::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            continue;
        }
        let parts: Vec<String> = if let Some(r) = obj
            .get("reasoning")
            .and_then(JsonValue::as_str)
            .filter(|s| !s.is_empty())
        {
            vec![r.to_owned()]
        } else {
            let calls = obj
                .get("tool_calls")
                .and_then(JsonValue::as_array)
                .unwrap_or(&[]);
            if calls.is_empty()
                && !(has_tools && is_deepseek_thinking_model(model_id))
                && !is_reflection_thinking_model(model_id)
            {
                continue;
            }
            let mut seen = HashSet::new();
            let mut found = Vec::new();
            for call in calls {
                if let Some(id) = call
                    .as_object()
                    .and_then(|c| c.get("id"))
                    .and_then(JsonValue::as_str)
                    && let Some(text) = cached_by_call_id.get(id)
                    && !text.is_empty()
                    && seen.insert(text.as_str())
                {
                    found.push(text.clone());
                }
            }
            if !found.is_empty() {
                found
            } else if policy.placeholder {
                vec![" ".to_owned()]
            } else {
                Vec::new()
            }
        };
        if !parts.is_empty() {
            obj.set("reasoning_content", JsonValue::from(parts.join("\n")));
            changed = true;
        }
    }
    changed
}

pub fn apply_reasoning_split(doc: &mut JsonDoc, provider: &ProviderConfig, model_id: &str) -> bool {
    if !model_in_list(provider.reasoning_split_models.as_deref(), model_id) {
        return false;
    }
    if doc.get("reasoning_split").and_then(JsonValue::as_bool) == Some(true) {
        return false;
    }
    let _ = doc.set("reasoning_split", JsonValue::Bool(true));
    true
}

pub fn codex_effort_rank(effort: &str) -> Option<usize> {
    CODEX_REASONING_ORDER.iter().position(|&e| e == effort)
}

pub fn resolve_effort_at_or_below<'a>(requested: &str, supported: &'a [String]) -> Option<&'a str> {
    if let Some(exact) = supported.iter().find(|s| s.as_str() == requested) {
        return Some(exact.as_str());
    }
    let req_rank = codex_effort_rank(requested);
    let mut ranked: Vec<(&str, usize)> = supported
        .iter()
        .filter_map(|s| codex_effort_rank(s).map(|r| (s.as_str(), r)))
        .collect();
    ranked.sort_by_key(|&(_, r)| r);
    if ranked.is_empty() {
        return None;
    }
    if let Some(rr) = req_rank
        && let Some(&(best, _)) = ranked.iter().rev().find(|&&(_, r)| r <= rr)
    {
        return Some(best);
    }
    Some(ranked[0].0)
}

pub fn map_reasoning_effort(
    provider: &ProviderConfig,
    model_id: &str,
    requested: Option<&str>,
) -> Option<String> {
    let requested = requested?;
    if model_in_list(provider.no_reasoning_models.as_deref(), model_id) {
        return None;
    }
    let mut boundary = if requested == "ultra" {
        "max"
    } else {
        requested
    };
    if boundary == "persistent" || boundary == "disabled" {
        let has_persistent =
            legacy_model_value(provider.model_reasoning_efforts.as_ref(), model_id)
                .is_some_and(|list| list.iter().any(|e| e == "persistent"));
        if has_persistent {
            return Some("disabled".to_owned());
        }
        boundary = "max";
    }
    let wire_map = legacy_model_value(provider.model_reasoning_effort_map.as_ref(), model_id)
        .or(provider.reasoning_effort_map.as_ref());
    if let Some(mapped) = wire_map.and_then(|m| m.get(boundary)) {
        return (mapped != REASONING_EFFORT_OMIT_SENTINEL).then(|| mapped.clone());
    }
    let supported = legacy_model_value(provider.model_reasoning_efforts.as_ref(), model_id)
        .map(Vec::as_slice)
        .or(provider.reasoning_efforts.as_deref());
    let codex_effort = match boundary {
        "none" => None,
        "minimal" => Some("low"),
        other if codex_effort_rank(other).is_some() => Some(other),
        _ => None,
    }?;
    let clamped = match supported {
        Some(list) if !list.is_empty() => resolve_effort_at_or_below(codex_effort, list)?,
        Some(_) => return None,
        None => codex_effort,
    };
    let wire = if clamped == "ultra" { "max" } else { clamped };
    if let Some(mapped) = wire_map.and_then(|m| m.get(wire)) {
        return (mapped != REASONING_EFFORT_OMIT_SENTINEL).then(|| mapped.clone());
    }
    (wire != REASONING_EFFORT_OMIT_SENTINEL).then(|| wire.to_owned())
}

pub fn thinking_budget_for_effort(
    requested: Option<&str>,
    wire_effort: &str,
    max_output_tokens: Option<u64>,
) -> Option<u64> {
    if requested == Some("minimal") {
        return Some(0);
    }
    let max_budget = max_output_tokens.unwrap_or(32_768) as f64;
    let fraction = match wire_effort {
        "low" => 0.20,
        "medium" => 0.50,
        "high" => 0.75,
        "xhigh" => 0.90,
        "max" => 1.0,
        _ => return None,
    };
    Some(((max_budget * fraction).floor() as u64).max(1))
}

fn is_native_openai_chat_host(base_url: &str) -> bool {
    Url::parse(base_url)
        .ok()
        .and_then(|u| {
            u.host_str()
                .map(|h| h.eq_ignore_ascii_case("api.openai.com"))
        })
        .unwrap_or(false)
}

/// Applies provider reasoning wire policy (`noReasoningModels`, `gateway-object`,
/// `thinkingToggleModels`, `thinkingBudgetModels`, `omitReasoningEffortWithToolsModels`).
pub fn apply_chat_reasoning_wire_policy(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    registry_entry: Option<&ProviderRegistryEntry>,
    model_id: &str,
    requested_effort: Option<&str>,
    max_output_tokens: Option<u64>,
) -> bool {
    let caps = reasoning_capabilities_from_config(provider, model_id, None);
    let disabled = model_in_list(provider.no_reasoning_models.as_deref(), model_id)
        || caps.supports_reasoning == Some(false)
        || (caps.supports_thinking_toggle == Some(false)
            && caps.supports_reasoning_effort == Some(false));
    if disabled {
        let a = doc.remove("reasoning_effort").ok().flatten().is_some();
        let b = doc.remove("reasoning").ok().flatten().is_some();
        let c = doc.remove("thinking").ok().flatten().is_some();
        return a || b || c;
    }

    let has_tools = doc
        .get("tools")
        .and_then(JsonValue::as_array)
        .is_some_and(|t| !t.is_empty());
    if has_tools
        && model_in_list(
            provider.omit_reasoning_effort_with_tools_models.as_deref(),
            model_id,
        )
    {
        let a = doc.remove("reasoning_effort").ok().flatten().is_some();
        let b = doc.remove("reasoning").ok().flatten().is_some();
        return a || b;
    }

    let eff_req = requested_effort.map(str::to_owned).or_else(|| {
        doc.get("reasoning_effort")
            .and_then(JsonValue::as_str)
            .map(str::to_owned)
    });
    let Some(ref req) = eff_req else {
        return false;
    };

    let wire_effort = map_reasoning_effort(provider, model_id, Some(req));
    let toggle_wire = model_in_list(provider.thinking_toggle_models.as_deref(), model_id)
        || model_in_list(
            registry_entry.and_then(|e| e.thinking_toggle_models.as_deref()),
            model_id,
        );

    if toggle_wire
        && let Some(ref we) = wire_effort
        && matches!(we.as_str(), "enabled" | "disabled" | "adaptive")
    {
        let mut thinking = JsonObject::new();
        thinking.set("type", JsonValue::from(we.as_str()));
        let _ = doc.set("thinking", JsonValue::Object(thinking));
        let _ = doc.remove("reasoning_effort");
        let _ = doc.remove("reasoning");
        return true;
    }

    if provider.reasoning_wire_format.as_deref() == Some("gateway-object") {
        let native_openai = is_native_openai_chat_host(&provider.base_url);
        if req == "none" {
            if native_openai {
                let _ = doc.remove("reasoning");
                let _ = doc.set("reasoning_effort", JsonValue::from("none"));
            } else {
                let _ = doc.remove("reasoning_effort");
                let mut reasoning = JsonObject::new();
                reasoning.set("enabled", JsonValue::Bool(false));
                let _ = doc.set("reasoning", JsonValue::Object(reasoning));
            }
            return true;
        }
        if let Some(ref we) = wire_effort {
            if native_openai {
                let _ = doc.remove("reasoning");
                let _ = doc.set("reasoning_effort", JsonValue::from(we.as_str()));
            } else {
                let _ = doc.remove("reasoning_effort");
                let mut reasoning = JsonObject::new();
                reasoning.set("enabled", JsonValue::Bool(true));
                reasoning.set("effort", JsonValue::from(we.as_str()));
                let _ = doc.set("reasoning", JsonValue::Object(reasoning));
            }
            return true;
        }
        return false;
    }

    let Some(ref we) = wire_effort else {
        return false;
    };

    if model_in_list(provider.thinking_budget_models.as_deref(), model_id)
        && let Some(budget) = thinking_budget_for_effort(Some(req), we, max_output_tokens)
    {
        let _ = doc.remove("reasoning_effort");
        let _ = doc.set("thinking_budget", JsonValue::from(budget));
        return true;
    }

    if doc.get("reasoning_effort").and_then(JsonValue::as_str) == Some(we.as_str()) {
        return false;
    }
    let _ = doc.set("reasoning_effort", JsonValue::from(we.as_str()));
    true
}
