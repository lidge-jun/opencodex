//! Mistral Chat destination policy: field renames/omissions, `reasoning_content` stripping,
//! and native Chat effort clamping.
//! Mirrors `src/adapters/openai-chat/destination-policy.ts` and `src/providers/mistral-transport.ts`.

use ocx_wire::{JsonDoc, JsonValue};
use url::Url;

use crate::definition::{ProviderAuthKind, ProviderConfig};
use crate::destination::url_origin;
use crate::quirks::reasoning::resolve_effort_at_or_below;
use crate::resolve_merge::legacy_model_value;

const MISTRAL_OMIT_FIELDS: &[&str] = &[
    "user",
    "store",
    "thinking",
    "include_reasoning",
    "reasoning",
    "top_k",
];

/// True only for key-auth `openai-chat` targeting `https://api.mistral.ai/v1` (at most one trailing slash).
pub fn is_canonical_mistral_chat(provider: &ProviderConfig) -> bool {
    if provider.adapter != "openai-chat"
        || (provider.auth_mode.is_some() && provider.auth_mode != Some(ProviderAuthKind::Key))
    {
        return false;
    }
    is_canonical_mistral_destination(&provider.base_url)
}

pub fn is_canonical_mistral_destination(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url) else {
        return false;
    };
    let path = parsed.path();
    url_origin(&parsed).as_deref() == Some("https://api.mistral.ai")
        && (path == "/v1" || path == "/v1/")
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none()
}

/// Applies Mistral's final Chat wire projection on `doc` in place:
/// - renames `max_completion_tokens` -> `max_tokens` when `max_tokens` is absent/null (always deletes source)
/// - omits `user`, `store`, `thinking`, `include_reasoning`, `reasoning`, `top_k`
/// - removes `reasoning_content` from every message object in `messages`
///
/// Returns `false` (0 bytes changed) on non-Mistral providers.
pub fn apply_mistral_chat_policy(doc: &mut JsonDoc, provider: &ProviderConfig) -> bool {
    if !is_canonical_mistral_chat(provider) {
        return false;
    }
    let mut changed = false;

    if let Some(src_val) = doc.remove("max_completion_tokens").ok().flatten() {
        changed = true;
        let target_missing = match doc.get("max_tokens") {
            None | Some(JsonValue::Null) => true,
            Some(_) => false,
        };
        if target_missing {
            let _ = doc.set("max_tokens", src_val);
        }
    }

    for &field in MISTRAL_OMIT_FIELDS {
        if doc.remove(field).ok().flatten().is_some() {
            changed = true;
        }
    }

    if let Some(messages) = doc.get_mut("messages").and_then(JsonValue::as_array_mut) {
        for msg in messages.iter_mut() {
            if let Some(obj) = msg.as_object_mut()
                && obj.remove("reasoning_content").is_some()
            {
                changed = true;
            }
        }
    }

    changed
}

/// Native Chat preserves effort spelling except on canonical Mistral, which clamps to its ladder.
pub fn mistral_native_chat_effort(
    provider: &ProviderConfig,
    model_id: &str,
    effort: &str,
) -> Option<String> {
    if !is_canonical_mistral_chat(provider) || effort == "none" {
        return Some(effort.to_owned());
    }
    let supported = legacy_model_value(provider.model_reasoning_efforts.as_ref(), model_id)
        .map(Vec::as_slice)
        .or(provider.reasoning_efforts.as_deref());
    match supported {
        None => Some(effort.to_owned()),
        Some(list) => resolve_effort_at_or_below(effort, list).map(str::to_owned),
    }
}
