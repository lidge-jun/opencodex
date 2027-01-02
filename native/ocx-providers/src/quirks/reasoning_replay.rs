//! OpenAI-Chat reasoning replay and `reasoning_split` quirks.
//! Mirrors `src/adapters/openai-chat/reasoning-replay.ts`.

use std::collections::{HashMap, HashSet};

use ocx_wire::{JsonDoc, JsonValue};

use crate::definition::ProviderConfig;
use crate::quirks::destination::mistral::is_canonical_mistral_chat;
use crate::resolve_merge::model_in_list;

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
