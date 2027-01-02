//! OpenAI-Chat prompt cache key injection and image count / detail / minimum-edge constraints.
//! Mirrors `src/adapters/openai-chat/image-limit.ts` and `prompt_cache_key` handling in
//! `src/adapters/openai-chat/passthrough.ts`.

use ocx_wire::{JsonDoc, JsonObject, JsonValue};
use url::Url;

use crate::definition::{ProviderConfig, ProviderRegistryEntry};
use crate::resolve_reasoning::{declared_model_capabilities, merge_reasoning_model_capabilities};

pub const MISTRAL_DEFAULT_MAX_IMAGES: u64 = 8;

/// Injects `prompt_cache_key` ONLY when the provider explicitly opts in via `promptCacheKey: true`.
/// Leaves unrelated providers byte-identical (`false`).
pub fn apply_prompt_cache_key(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    cache_key: Option<&str>,
) -> bool {
    if provider.prompt_cache_key != Some(true) {
        return false;
    }
    let Some(key) = cache_key else {
        return false;
    };
    if doc.get("prompt_cache_key").and_then(JsonValue::as_str) == Some(key) {
        return false;
    }
    let _ = doc.set("prompt_cache_key", JsonValue::from(key));
    true
}

pub fn is_mistral_chat_host(base_url: &str) -> bool {
    Url::parse(base_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h == "api.mistral.ai"))
        .unwrap_or(false)
}

pub fn chat_max_images(
    provider: &ProviderConfig,
    registry_entry: Option<&ProviderRegistryEntry>,
    model_id: &str,
) -> Option<u64> {
    if let Some(cap) = declared_model_capabilities(provider.model_capabilities.as_ref(), model_id)
        .and_then(|c| c.max_images_per_request)
    {
        return Some(cap);
    }
    if !is_mistral_chat_host(&provider.base_url) {
        return None;
    }
    let (merged, _) = merge_reasoning_model_capabilities(
        registry_entry.and_then(|e| e.model_capabilities.as_ref()),
        provider.model_capabilities.as_ref(),
    );
    Some(
        declared_model_capabilities(merged.as_ref(), model_id)
            .and_then(|c| c.mistral_max_images)
            .unwrap_or(MISTRAL_DEFAULT_MAX_IMAGES),
    )
}

fn has_usable_image_url(part: &JsonObject) -> bool {
    if part.get("type").and_then(JsonValue::as_str) != Some("image_url") {
        return false;
    }
    match part.get("image_url") {
        Some(JsonValue::String(s)) => !s.is_empty(),
        Some(JsonValue::Object(o)) => o
            .get("url")
            .and_then(JsonValue::as_str)
            .is_some_and(|u| !u.is_empty()),
        _ => false,
    }
}

fn text_note(message: &str) -> JsonValue {
    let mut obj = JsonObject::new();
    obj.set("type", JsonValue::from("text"));
    obj.set("text", JsonValue::from(message));
    JsonValue::Object(obj)
}

/// Applies per-request image count limits (keeping the most recent `max_images`, reverse-dropping older
/// ones) and `omitImageDetail`. Leaves unrelated providers byte-identical (`false`).
pub fn prepare_chat_images(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    registry_entry: Option<&ProviderRegistryEntry>,
    model_id: &str,
) -> bool {
    let max_images = chat_max_images(provider, registry_entry, model_id);
    let omit_detail = provider.omit_image_detail == Some(true);
    if max_images.is_none() && !omit_detail {
        return false;
    }
    let Some(messages) = doc.get_mut("messages").and_then(JsonValue::as_array_mut) else {
        return false;
    };

    let who = if is_mistral_chat_host(&provider.base_url) {
        "Mistral"
    } else {
        "the provider"
    };
    let limit_note = max_images.map(|limit| {
        format!(
            "[image omitted: {who} accepts at most {limit} images per request for this model; older images were dropped]"
        )
    });
    let missing_note = "[image omitted: missing or malformed image URL]";

    let mut images_kept: u64 = 0;
    let mut changed = false;

    for msg in messages.iter_mut().rev() {
        let Some(content) = msg
            .as_object_mut()
            .and_then(|o| o.get_mut("content"))
            .and_then(JsonValue::as_array_mut)
        else {
            continue;
        };
        for part in content.iter_mut().rev() {
            let Some(part_obj) = part.as_object() else {
                continue;
            };
            if part_obj.get("type").and_then(JsonValue::as_str) != Some("image_url") {
                continue;
            }
            if let Some(limit) = max_images {
                if !has_usable_image_url(part_obj) {
                    *part = text_note(missing_note);
                    changed = true;
                    continue;
                }
                if images_kept >= limit {
                    *part = text_note(limit_note.as_deref().unwrap_or(""));
                    changed = true;
                    continue;
                }
                images_kept += 1;
            }
            if omit_detail
                && let Some(part_mut) = part.as_object_mut()
                && let Some(img_obj) = part_mut
                    .get_mut("image_url")
                    .and_then(JsonValue::as_object_mut)
                && img_obj.remove("detail").is_some()
            {
                changed = true;
            }
        }
    }

    changed
}

/// Returns `true` when an image dimension falls below the provider's `minImageEdge` requirement
/// (e.g., Venice requires `minImageEdge: 64`) and requires padding/upscaling.
pub fn violates_min_image_edge(width: u64, height: u64, min_image_edge: Option<u64>) -> bool {
    match min_image_edge {
        Some(min_edge) if min_edge > 0 => width < min_edge || height < min_edge,
        _ => false,
    }
}
