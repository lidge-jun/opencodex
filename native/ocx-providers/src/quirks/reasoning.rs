//! OpenAI-Chat reasoning effort mapping, thinking toggles/budgets, and wire policy.
//! Mirrors `src/adapters/openai-chat/reasoning-wire.ts`, `src/clients/reasoning-controls.ts`,
//! and `src/reasoning-effort.ts`.

use ocx_wire::{JsonDoc, JsonObject, JsonValue};
use url::Url;

use crate::definition::{ProviderConfig, ProviderRegistryEntry};
use crate::resolve_merge::{
    legacy_model_value, map_fill, model_in_list, nested_map_fill, stable_union,
};
use crate::resolve_reasoning::{
    declared_model_capabilities, merge_reasoning_model_capabilities,
    reasoning_capabilities_from_config,
};

pub use crate::quirks::reasoning_replay::{
    ReasoningReplayPolicy, apply_chat_reasoning_replay, apply_reasoning_split,
    chat_reasoning_replay_policy, is_deepseek_thinking_model, is_reflection_thinking_model,
};

pub const REASONING_EFFORT_OMIT_SENTINEL: &str = "__omit__";
const CODEX_REASONING_ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];
const NOT_A_LEVEL: &[&str] = &[
    "enabled",
    "disabled",
    "on",
    "off",
    "true",
    "false",
    "auto",
    "default",
    "persistent",
];

pub fn codex_effort_rank(effort: &str) -> Option<usize> {
    CODEX_REASONING_ORDER.iter().position(|&e| e == effort)
}

pub fn is_declared_reasoning_effort(effort: &str) -> bool {
    effort == "none" || effort == "minimal" || codex_effort_rank(effort).is_some()
}

/// True for a provider-defined reasoning level name outside the standard Codex ladder.
pub fn is_new_reasoning_level(effort: &str) -> bool {
    let bytes = effort.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 || !bytes[0].is_ascii_lowercase() {
        return false;
    }
    if !bytes
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    {
        return false;
    }
    !NOT_A_LEVEL.contains(&effort) && !is_declared_reasoning_effort(effort)
}

pub fn is_listable_reasoning_level(effort: &str) -> bool {
    is_declared_reasoning_effort(effort) || is_new_reasoning_level(effort)
}

pub fn is_thinking_toggle_type(value: &str) -> bool {
    matches!(value, "enabled" | "disabled" | "adaptive")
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
    if is_new_reasoning_level(boundary) {
        return supported
            .is_some_and(|list| list.iter().any(|e| e == boundary))
            .then(|| boundary.to_owned());
    }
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
        other if is_new_reasoning_level(other) => 0.50,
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

fn merge_provider_with_registry(
    provider: &ProviderConfig,
    registry_entry: Option<&ProviderRegistryEntry>,
) -> ProviderConfig {
    let Some(entry) = registry_entry else {
        return provider.clone();
    };
    let mut merged = provider.clone();
    merged.model_capabilities = merge_reasoning_model_capabilities(
        entry.model_capabilities.as_ref(),
        provider.model_capabilities.as_ref(),
    )
    .0;
    merged.model_reasoning_efforts = map_fill(
        entry.model_reasoning_efforts.as_ref(),
        provider.model_reasoning_efforts.as_ref(),
    )
    .0;
    merged.reasoning_efforts = provider
        .reasoning_efforts
        .clone()
        .or_else(|| entry.reasoning_efforts.clone());
    merged.reasoning_effort_map = map_fill(
        entry.reasoning_effort_map.as_ref(),
        provider.reasoning_effort_map.as_ref(),
    )
    .0;
    merged.model_reasoning_effort_map = nested_map_fill(
        entry.model_reasoning_effort_map.as_ref(),
        provider.model_reasoning_effort_map.as_ref(),
    )
    .0;
    merged.thinking_budget_models = stable_union(
        entry.thinking_budget_models.as_deref(),
        provider.thinking_budget_models.as_deref(),
    )
    .0;
    merged.no_reasoning_models = stable_union(
        entry.no_reasoning_models.as_deref(),
        provider.no_reasoning_models.as_deref(),
    )
    .0;
    merged.thinking_toggle_models = stable_union(
        entry.thinking_toggle_models.as_deref(),
        provider.thinking_toggle_models.as_deref(),
    )
    .0;
    merged
}

fn declares_independent_chat_reasoning_effort(
    provider: &ProviderConfig,
    registry_entry: Option<&ProviderRegistryEntry>,
    model_id: &str,
) -> bool {
    let explicit = declared_model_capabilities(provider.model_capabilities.as_ref(), model_id)
        .and_then(|c| c.supports_reasoning_effort);
    let registry = registry_entry
        .and_then(|e| declared_model_capabilities(e.model_capabilities.as_ref(), model_id))
        .and_then(|c| c.supports_reasoning_effort);
    explicit.or(registry) == Some(true)
}

fn declares_independent_chat_reasoning_controls(
    provider: &ProviderConfig,
    registry_entry: Option<&ProviderRegistryEntry>,
    model_id: &str,
) -> bool {
    let explicit = declared_model_capabilities(provider.model_capabilities.as_ref(), model_id);
    let registry = registry_entry
        .and_then(|e| declared_model_capabilities(e.model_capabilities.as_ref(), model_id));
    let toggle = explicit
        .as_ref()
        .and_then(|c| c.supports_thinking_toggle)
        .or_else(|| registry.as_ref().and_then(|c| c.supports_thinking_toggle));
    let effort = explicit
        .as_ref()
        .and_then(|c| c.supports_reasoning_effort)
        .or_else(|| registry.as_ref().and_then(|c| c.supports_reasoning_effort));
    toggle.is_some() || effort.is_some()
}

fn resolve_thinking_enabled(
    merged: &ProviderConfig,
    model_id: &str,
    requested_effort: Option<&str>,
    explicit_thinking_enabled: Option<bool>,
) -> Option<bool> {
    let caps = reasoning_capabilities_from_config(merged, model_id, None);
    if caps.supports_reasoning == Some(false) || caps.supports_thinking_toggle != Some(true) {
        return None;
    }
    if explicit_thinking_enabled.is_some() {
        return explicit_thinking_enabled;
    }
    let eff = requested_effort.or_else(|| {
        if caps.supports_reasoning_effort == Some(false) {
            legacy_model_value(merged.model_default_reasoning_efforts.as_ref(), model_id)
                .map(String::as_str)
        } else {
            None
        }
    });
    if let Some(req) = eff
        && is_listable_reasoning_level(req)
    {
        let key = if req == "ultra" { "max" } else { req };
        let wire_map = legacy_model_value(merged.model_reasoning_effort_map.as_ref(), model_id)
            .or(merged.reasoning_effort_map.as_ref());
        let val = wire_map
            .and_then(|m| m.get(key).map(String::as_str))
            .unwrap_or(req);
        if val == REASONING_EFFORT_OMIT_SENTINEL || val == "adaptive" {
            return None;
        }
        return Some(val != "none" && val != "disabled");
    }
    caps.default_thinking_enabled
}

fn set_thinking_type(doc: &mut JsonDoc, thinking_type: &str) -> bool {
    let mut thinking = JsonObject::new();
    thinking.set("type", JsonValue::from(thinking_type));
    let next = JsonValue::Object(thinking);
    if doc.get("thinking") == Some(&next) {
        return false;
    }
    let _ = doc.set("thinking", next);
    true
}

/// Applies provider reasoning wire policy mirroring `applyExplicitChatReasoningWirePolicy`
/// and `applyChatReasoningToBody` (`src/adapters/openai-chat/reasoning-wire.ts`).
pub fn apply_chat_reasoning_wire_policy(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    registry_entry: Option<&ProviderRegistryEntry>,
    model_id: &str,
    requested_effort: Option<&str>,
    max_output_tokens: Option<u64>,
) -> bool {
    let merged = merge_provider_with_registry(provider, registry_entry);
    let caps = reasoning_capabilities_from_config(&merged, model_id, None);
    let disabled = model_in_list(merged.no_reasoning_models.as_deref(), model_id)
        || caps.supports_reasoning == Some(false)
        || (caps.supports_thinking_toggle == Some(false)
            && caps.supports_reasoning_effort == Some(false));
    if disabled {
        let a = doc.remove("reasoning_effort").ok().flatten().is_some();
        let b = doc.remove("reasoning").ok().flatten().is_some();
        let c = doc.remove("thinking").ok().flatten().is_some();
        return a || b || c;
    }

    let toggle_wire = model_in_list(merged.thinking_toggle_models.as_deref(), model_id);
    let toggle_disabled = toggle_wire && caps.supports_thinking_toggle == Some(false);
    let independent_controls =
        declares_independent_chat_reasoning_controls(provider, registry_entry, model_id);
    let independent_effort =
        declares_independent_chat_reasoning_effort(provider, registry_entry, model_id);

    let has_tools = doc
        .get("tools")
        .and_then(JsonValue::as_array)
        .is_some_and(|t| !t.is_empty());
    let omit_with_tools = has_tools
        && model_in_list(
            merged.omit_reasoning_effort_with_tools_models.as_deref(),
            model_id,
        );
    if omit_with_tools && !independent_controls {
        let a = doc.remove("reasoning_effort").ok().flatten().is_some();
        let b = doc.remove("reasoning").ok().flatten().is_some();
        return a || b;
    }

    let eff_req = requested_effort.map(str::to_owned).or_else(|| {
        doc.get("reasoning_effort")
            .and_then(JsonValue::as_str)
            .map(str::to_owned)
    });
    let req_str = eff_req.as_deref();
    let req_strength = req_str.map(|r| if r == "ultra" { "max" } else { r });
    let mapped_wire_effort = map_reasoning_effort(&merged, model_id, req_str);
    let wire_effort = if toggle_disabled
        && mapped_wire_effort
            .as_deref()
            .is_some_and(is_thinking_toggle_type)
    {
        req_strength.map(str::to_owned)
    } else {
        mapped_wire_effort
    };

    if caps.supports_reasoning_effort == Some(false) && !toggle_wire {
        let mut changed = doc.remove("reasoning_effort").ok().flatten().is_some();
        changed |= doc.remove("reasoning").ok().flatten().is_some();
        if caps.supports_thinking_toggle == Some(false) {
            changed |= doc.remove("thinking").ok().flatten().is_some();
        }
        return changed;
    }

    let wire_map = legacy_model_value(merged.model_reasoning_effort_map.as_ref(), model_id)
        .or(merged.reasoning_effort_map.as_ref());
    let omit_independent_effort = toggle_wire
        && independent_effort
        && req_strength.is_some_and(|rs| {
            wire_map.and_then(|m| m.get(rs)).map(String::as_str)
                == Some(REASONING_EFFORT_OMIT_SENTINEL)
        });
    let mut changed = false;
    if omit_independent_effort
        && !(req_str == Some("ultra")
            && doc.get("reasoning_effort").and_then(JsonValue::as_str) == Some("ultra"))
    {
        changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
    }

    let inferred_toggle = if omit_independent_effort
        && req_strength
            .is_some_and(|rs| is_listable_reasoning_level(rs) && !is_thinking_toggle_type(rs))
    {
        Some(req_strength != Some("none"))
    } else {
        None
    };
    let resolved_thinking_enabled = if toggle_wire && !toggle_disabled {
        resolve_thinking_enabled(&merged, model_id, req_str, inferred_toggle)
    } else {
        None
    };

    if toggle_disabled {
        changed |= doc.remove("thinking").ok().flatten().is_some();
        changed |= doc.remove("reasoning").ok().flatten().is_some();
        changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
    } else if toggle_wire {
        if let Some(ref we) = wire_effort
            && is_thinking_toggle_type(we)
        {
            let t_type = match resolved_thinking_enabled {
                Some(true) => "enabled",
                Some(false) => "disabled",
                None => we.as_str(),
            };
            changed |= set_thinking_type(doc, t_type);
            changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
            changed |= doc.remove("reasoning").ok().flatten().is_some();
            return changed;
        }
        if let Some(enabled) = resolved_thinking_enabled {
            let t_type = if enabled { "enabled" } else { "disabled" };
            changed |= set_thinking_type(doc, t_type);
            if caps.supports_reasoning_effort == Some(false) {
                changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
                changed |= doc.remove("reasoning").ok().flatten().is_some();
                return changed;
            }
        }
        if caps.supports_reasoning_effort == Some(false) {
            changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
            changed |= doc.remove("reasoning").ok().flatten().is_some();
            return changed;
        }
    }

    if omit_with_tools {
        changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
        changed |= doc.remove("reasoning").ok().flatten().is_some();
        return changed;
    }

    if merged.reasoning_wire_format.as_deref() == Some("gateway-object") {
        let native_openai = is_native_openai_chat_host(&merged.base_url);
        if req_str == Some("none") {
            if omit_independent_effort {
                changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
                changed |= doc.remove("reasoning").ok().flatten().is_some();
                return changed;
            }
            if native_openai {
                changed |= doc.remove("reasoning").ok().flatten().is_some();
                if doc.get("reasoning_effort").and_then(JsonValue::as_str) != Some("none") {
                    let _ = doc.set("reasoning_effort", JsonValue::from("none"));
                    changed = true;
                }
            } else {
                let _ = doc.remove("reasoning_effort");
                let mut reasoning = JsonObject::new();
                reasoning.set(
                    "enabled",
                    JsonValue::Bool(resolved_thinking_enabled.unwrap_or(false)),
                );
                let _ = doc.set("reasoning", JsonValue::Object(reasoning));
                changed = true;
            }
            return changed;
        }
        if let Some(ref we) = wire_effort {
            if native_openai {
                changed |= doc.remove("reasoning").ok().flatten().is_some();
                if doc.get("reasoning_effort").and_then(JsonValue::as_str) != Some(we.as_str()) {
                    let _ = doc.set("reasoning_effort", JsonValue::from(we.as_str()));
                    changed = true;
                }
            } else {
                let _ = doc.remove("reasoning_effort");
                let mut reasoning = JsonObject::new();
                reasoning.set(
                    "enabled",
                    JsonValue::Bool(resolved_thinking_enabled.unwrap_or(true)),
                );
                reasoning.set("effort", JsonValue::from(we.as_str()));
                let _ = doc.set("reasoning", JsonValue::Object(reasoning));
                changed = true;
            }
            return changed;
        }
        changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
        return changed;
    }

    if toggle_disabled {
        if let Some(ref we) = wire_effort {
            let _ = doc.set("reasoning_effort", JsonValue::from(we.as_str()));
            return true;
        }
        return changed;
    }

    let Some(ref we) = wire_effort else {
        // Explicit `__omit__` / unmappable / `"none"` must strip any stale `reasoning_effort`.
        if req_str.is_some() {
            changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
        }
        return changed;
    };

    if model_in_list(merged.thinking_budget_models.as_deref(), model_id)
        && let Some(budget) = thinking_budget_for_effort(req_str, we, max_output_tokens)
    {
        let _ = doc.remove("reasoning_effort");
        let _ = doc.set("thinking_budget", JsonValue::from(budget));
        return true;
    }

    if toggle_wire && !independent_effort {
        // Non-independent toggle wire never emits `reasoning_effort` for strength values.
        changed |= doc.remove("reasoning_effort").ok().flatten().is_some();
        return changed;
    }

    if doc.get("reasoning_effort").and_then(JsonValue::as_str) == Some(we.as_str()) {
        return changed;
    }
    let _ = doc.set("reasoning_effort", JsonValue::from(we.as_str()));
    true
}
