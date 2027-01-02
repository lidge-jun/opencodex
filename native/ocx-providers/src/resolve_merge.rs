//! Merge primitives, provenance sources, model-key lookups, and wire hard-pins.
//! Mirrors `src/providers/resolved-model-policy-merge.ts`, `src/types/wire.ts`,
//! `src/types/tools.ts` (`modelInList`), `src/providers/fast-opt-in.ts`, and
//! `src/providers/static-model-discovery.ts`.

use std::collections::{HashMap, HashSet};

use crate::definition::{
    InboundWire, ModelWireDefault, ProviderAuthKind, ProviderConfig, ProviderRegistryEntry,
};
use crate::destination::{
    OPENCODE_GO_BASE_URL, has_unresolved_placeholder, is_opencode_go_gemini_destination,
    opencode_zen_base_url, opencode_zen_key_base_url, wire_pin_normalized_endpoint,
};
use crate::ordered_map::OrderedMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StaticPolicySource {
    Operator,
    OperatorCapability,
    CapturedAuth,
    Registry,
    HardPin,
    ProviderDefault,
    Unknown,
}

impl StaticPolicySource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Operator => "operator",
            Self::OperatorCapability => "operator-capability",
            Self::CapturedAuth => "captured-auth",
            Self::Registry => "registry",
            Self::HardPin => "hard-pin",
            Self::ProviderDefault => "provider-default",
            Self::Unknown => "unknown",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "operator" => Some(Self::Operator),
            "operator-capability" => Some(Self::OperatorCapability),
            "captured-auth" => Some(Self::CapturedAuth),
            "registry" => Some(Self::Registry),
            "hard-pin" => Some(Self::HardPin),
            "provider-default" => Some(Self::ProviderDefault),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

pub const MODEL_ADAPTER_OVERRIDE_ALLOWED: &[&str] = &["openai-chat", "openai-responses"];

pub fn is_model_adapter_override_allowed(adapter: &str) -> bool {
    MODEL_ADAPTER_OVERRIDE_ALLOWED.contains(&adapter)
}

/// Case-sensitive exact or colon-prefix match mirroring `modelInList` (`src/types/tools.ts`).
pub fn model_in_list(list: Option<&[String]>, model_id: &str) -> bool {
    let Some(list) = list else { return false };
    if list.is_empty() {
        return false;
    }
    if list.iter().any(|item| item == model_id) {
        return true;
    }
    if let Some(colon) = model_id.find(':')
        && colon > 0
    {
        let prefix = &model_id[..colon];
        return list.iter().any(|item| item == prefix);
    }
    false
}

pub fn scalar<T: Clone>(
    operator: Option<&T>,
    registry: Option<&T>,
) -> (Option<T>, StaticPolicySource) {
    if let Some(v) = operator {
        return (Some(v.clone()), StaticPolicySource::Operator);
    }
    if let Some(v) = registry {
        return (Some(v.clone()), StaticPolicySource::Registry);
    }
    (None, StaticPolicySource::Unknown)
}

pub fn map_fill<T: Clone>(
    registry: Option<&OrderedMap<T>>,
    operator: Option<&OrderedMap<T>>,
) -> (Option<OrderedMap<T>>, StaticPolicySource) {
    if registry.is_none() && operator.is_none() {
        return (None, StaticPolicySource::Unknown);
    }
    let claimed: HashSet<String> = operator
        .map(|op| op.keys().map(str::to_lowercase).collect())
        .unwrap_or_default();
    let mut merged = OrderedMap::new();
    if let Some(reg) = registry {
        for (k, v) in reg.iter() {
            if !claimed.contains(&k.to_lowercase()) {
                merged.insert(k.to_owned(), v.clone());
            }
        }
    }
    if let Some(op) = operator {
        for (k, v) in op.iter() {
            merged.insert(k.to_owned(), v.clone());
        }
    }
    let source = if operator.is_some() {
        StaticPolicySource::Operator
    } else {
        StaticPolicySource::Registry
    };
    (Some(merged), source)
}

pub fn nested_map_fill(
    registry: Option<&OrderedMap<OrderedMap<String>>>,
    operator: Option<&OrderedMap<OrderedMap<String>>>,
) -> (Option<OrderedMap<OrderedMap<String>>>, StaticPolicySource) {
    if registry.is_none() && operator.is_none() {
        return (None, StaticPolicySource::Unknown);
    }
    let claimed: HashSet<String> = operator
        .map(|op| op.keys().map(str::to_lowercase).collect())
        .unwrap_or_default();
    let mut merged: OrderedMap<OrderedMap<String>> = OrderedMap::new();
    let mut claimed_inner: HashMap<String, OrderedMap<String>> = HashMap::new();
    if let Some(reg) = registry {
        for (k, v) in reg.iter() {
            let folded = k.to_lowercase();
            if claimed.contains(&folded) {
                let entry = claimed_inner.entry(folded).or_default();
                for (ik, iv) in v.iter() {
                    entry.insert(ik.to_owned(), iv.clone());
                }
            } else {
                merged.insert(k.to_owned(), v.clone());
            }
        }
    }
    if let Some(op) = operator {
        for (k, v) in op.iter() {
            let folded = k.to_lowercase();
            let mut inner = claimed_inner
                .get(&folded)
                .cloned()
                .or_else(|| merged.get(k).cloned())
                .unwrap_or_default();
            for (ik, iv) in v.iter() {
                inner.insert(ik.to_owned(), iv.clone());
            }
            merged.insert(k.to_owned(), inner);
        }
    }
    let source = if operator.is_some() {
        StaticPolicySource::Operator
    } else {
        StaticPolicySource::Registry
    };
    (Some(merged), source)
}

pub fn positive_cap_map(
    registry: Option<&OrderedMap<f64>>,
    operator: Option<&OrderedMap<f64>>,
) -> (Option<OrderedMap<f64>>, StaticPolicySource) {
    let (Some(mut merged), source) = map_fill(registry, operator) else {
        return (None, StaticPolicySource::Unknown);
    };
    let mut registry_caps: HashMap<String, f64> = HashMap::new();
    if let Some(reg) = registry {
        for (k, &v) in reg.iter() {
            let folded = k.to_lowercase();
            registry_caps
                .entry(folded)
                .and_modify(|prev| *prev = prev.min(v))
                .or_insert(v);
        }
    }
    if let Some(op) = operator {
        for (k, &v) in op.iter() {
            let clamped = match registry_caps.get(&k.to_lowercase()) {
                Some(&cap) => cap.min(v),
                None => v,
            };
            merged.insert(k.to_owned(), clamped);
        }
    }
    (Some(merged), source)
}

pub fn stable_union(
    registry: Option<&[String]>,
    operator: Option<&[String]>,
) -> (Option<Vec<String>>, StaticPolicySource) {
    if registry.is_none() && operator.is_none() {
        return (None, StaticPolicySource::Unknown);
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for list in [registry, operator].into_iter().flatten() {
        for item in list {
            if seen.insert(item.as_str()) {
                out.push(item.clone());
            }
        }
    }
    let source = if operator.is_some() {
        StaticPolicySource::Operator
    } else {
        StaticPolicySource::Registry
    };
    (Some(out), source)
}

pub fn static_headers(
    registry: Option<&OrderedMap<String>>,
    operator: Option<&OrderedMap<String>>,
) -> (Option<OrderedMap<String>>, StaticPolicySource) {
    match (registry, operator) {
        (None, None) => (None, StaticPolicySource::Unknown),
        (None, Some(op)) => (Some(op.clone()), StaticPolicySource::Operator),
        (Some(reg), None) => (Some(reg.clone()), StaticPolicySource::Registry),
        (Some(reg), Some(op)) => {
            let claimed: HashSet<String> = op.keys().map(str::to_lowercase).collect();
            let mut merged = op.clone();
            for (k, v) in reg.iter() {
                if !claimed.contains(&k.to_lowercase()) {
                    merged.insert(k.to_owned(), v.clone());
                }
            }
            (Some(merged), StaticPolicySource::Operator)
        }
    }
}

pub fn resolved_base_url(
    entry: Option<&ProviderRegistryEntry>,
    provider: &ProviderConfig,
) -> Result<(String, StaticPolicySource), String> {
    let Some(entry) = entry else {
        return Ok((provider.base_url.clone(), StaticPolicySource::Operator));
    };
    let configured = provider.base_url.trim();
    let configured_is_resolved = !configured.is_empty() && !has_unresolved_placeholder(configured);
    if entry.allow_base_url_override == Some(true) && !configured_is_resolved {
        return Err(format!(
            "Invalid baseUrl for provider \"{}\": expected a nonblank URL without unresolved placeholders",
            entry.id
        ));
    }
    if (has_unresolved_placeholder(&entry.base_url) || entry.allow_base_url_override == Some(true))
        && configured_is_resolved
    {
        Ok((configured.to_owned(), StaticPolicySource::Operator))
    } else {
        Ok((entry.base_url.clone(), StaticPolicySource::Registry))
    }
}

pub fn without_blind_model_image_input(
    provider_wide: Option<&[String]>,
    no_vision_models: Option<&[String]>,
    model_id: &str,
) -> Option<Vec<String>> {
    let wide = provider_wide?;
    if wide.is_empty() {
        return None;
    }
    if !wide.iter().any(|m| m == "image") || !model_in_list(no_vision_models, model_id) {
        return Some(wide.to_vec());
    }
    let remaining: Vec<String> = wide
        .iter()
        .filter(|m| m.as_str() != "image")
        .cloned()
        .collect();
    if remaining.is_empty() {
        Some(vec!["text".to_owned()])
    } else {
        Some(remaining)
    }
}

pub fn same_string_array(left: Option<&[String]>, right: &[String]) -> bool {
    left.is_some_and(|l| l.len() == right.len() && l.iter().zip(right).all(|(a, b)| a == b))
}

/// Legacy config-map lookup: exact id, exact colon family (`base` of `base:tag`), then case-folded exact id.
pub fn legacy_model_value<'a, T>(
    record: Option<&'a OrderedMap<T>>,
    model_id: &str,
) -> Option<&'a T> {
    let record = record?;
    if let Some(v) = record.get(model_id) {
        return Some(v);
    }
    if let Some(colon) = model_id.find(':')
        && colon > 0
        && let Some(v) = record.get(&model_id[..colon])
    {
        return Some(v);
    }
    let folded = model_id.to_lowercase();
    record
        .iter()
        .find(|(k, _)| k.to_lowercase() == folded)
        .map(|(_, v)| v)
}

pub fn legacy_model_source<T: Clone>(
    operator: Option<&OrderedMap<T>>,
    registry: Option<&OrderedMap<T>>,
    model_id: &str,
) -> StaticPolicySource {
    if registry.is_none() {
        let Some(op) = operator else {
            return StaticPolicySource::Unknown;
        };
        if op.contains_key(model_id) {
            return StaticPolicySource::Operator;
        }
        if let Some(colon) = model_id.find(':')
            && colon > 0
            && op.contains_key(&model_id[..colon])
        {
            return StaticPolicySource::Operator;
        }
        let folded = model_id.to_lowercase();
        return if op.keys().any(|k| k.to_lowercase() == folded) {
            StaticPolicySource::Operator
        } else {
            StaticPolicySource::Unknown
        };
    }
    let (Some(merged), _) = map_fill(registry, operator) else {
        return StaticPolicySource::Unknown;
    };
    let mut winning_key: Option<&str> = None;
    if merged.contains_key(model_id) {
        winning_key = Some(model_id);
    }
    if winning_key.is_none()
        && let Some(colon) = model_id.find(':')
        && colon > 0
        && merged.contains_key(&model_id[..colon])
    {
        winning_key = Some(&model_id[..colon]);
    }
    if winning_key.is_none() {
        let folded = model_id.to_lowercase();
        winning_key = merged.keys().find(|k| k.to_lowercase() == folded);
    }
    let Some(key) = winning_key else {
        return StaticPolicySource::Unknown;
    };
    if operator.is_some_and(|op| op.contains_key(key)) {
        StaticPolicySource::Operator
    } else {
        StaticPolicySource::Registry
    }
}

pub fn anthropic_family_context_window(record: Option<&OrderedMap<f64>>, id: &str) -> Option<f64> {
    let record = record?;
    if !id.to_lowercase().starts_with("claude-") {
        return None;
    }
    let mut candidate = id;
    loop {
        let cut = candidate.rfind('-')?;
        if cut == 0 {
            return None;
        }
        let tail = &candidate[cut + 1..];
        if tail.is_empty() || !tail.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        candidate = &candidate[..cut];
        let val = record.get(candidate).copied().or_else(|| {
            let folded = candidate.to_lowercase();
            record
                .iter()
                .find(|(k, _)| k.to_lowercase() == folded)
                .map(|(_, &v)| v)
        });
        if let Some(v) = val
            && v > 0.0
        {
            return Some(v);
        }
    }
}

pub fn wire_default(
    declared: Option<&ModelWireDefault>,
    provider: &ProviderConfig,
    entry: Option<&ProviderRegistryEntry>,
    inbound: InboundWire,
    effective_auth_mode: Option<ProviderAuthKind>,
) -> Option<String> {
    let declared = declared?;
    if !is_model_adapter_override_allowed(&provider.adapter) {
        return None;
    }
    let wire = match declared {
        ModelWireDefault::Wire(w) => w.as_str(),
        ModelWireDefault::Scoped {
            wire,
            inbound: allowed_inbound,
            auth_modes,
            ..
        } => {
            if !allowed_inbound.contains(&inbound) {
                return None;
            }
            let auth_mode = effective_auth_mode
                .or(provider.auth_mode)
                .or_else(|| entry.map(|e| e.auth_kind));
            if let (Some(modes), Some(mode)) = (auth_modes, auth_mode)
                && !modes.contains(&mode)
            {
                return None;
            }
            wire.as_str()
        }
    };
    is_model_adapter_override_allowed(wire).then(|| wire.to_owned())
}

pub fn fast_switch_off(provider: &ProviderConfig, entry: Option<&ProviderRegistryEntry>) -> bool {
    if provider.fast_enabled == Some(false) {
        return true;
    }
    if provider.fast_enabled == Some(true) {
        return false;
    }
    entry.is_some_and(|e| e.fast_opt_in == Some(true))
}

pub fn registry_entry_supports_live_model_discovery(entry: &ProviderRegistryEntry) -> bool {
    entry.id != "cline-pass" && entry.id != "mimo-free"
}

pub fn resolve_provider_auth_transport(
    adapter: &str,
    mode: ProviderAuthKind,
    api_key_transport: Option<&str>,
) -> &'static str {
    match mode {
        ProviderAuthKind::Oauth => "oauth_bearer",
        ProviderAuthKind::Forward => "forwarded_authorization",
        ProviderAuthKind::Local => "none",
        ProviderAuthKind::Key => {
            if adapter == "anthropic" && api_key_transport != Some("bearer") {
                "x_api_key"
            } else {
                "authorization_bearer"
            }
        }
    }
}

const OPENCODE_GO_MODEL_WIRES: &[(&str, &str)] = &[
    ("gemini-4-argon-contributor", "google"),
    ("claude-haiku-5-5", "anthropic"),
    ("minimax-m2.7", "anthropic"),
    ("minimax-m3", "anthropic"),
    ("qwen3.7-plus", "anthropic"),
    ("qwen3.8-max", "anthropic"),
    ("qwen3.8-flash", "anthropic"),
    ("gpt-6-luna", "openai-responses"),
    ("gpt-5.6-luna", "openai-responses"),
    ("grok-4.6", "openai-responses"),
    ("grok-4.7", "openai-responses"),
    ("muse-spark-1.2-contributor", "openai-responses"),
    ("muse-spark-1.3-contributor", "openai-responses"),
    ("minimax-m2.5", "anthropic"),
    ("union-alpha", "anthropic"),
];

const OPENCODE_GO_LEGACY_NAME_PINS: &[&str] = &[
    "claude-haiku-5-5",
    "minimax-m2.5",
    "minimax-m2.7",
    "minimax-m3",
    "union-alpha",
];

/// Mirrors `pinnedWireAdapter` (`src/types/wire.ts`).
pub fn pinned_wire_adapter(
    provider_name: &str,
    model_id: &str,
    provider: &ProviderConfig,
) -> Option<&'static str> {
    if provider_name == "opencode-go" {
        let gemini_dest = is_opencode_go_gemini_destination(
            OPENCODE_GO_BASE_URL,
            provider.auth_mode,
            provider.google_mode.as_deref(),
        );
        for &(id, wire) in OPENCODE_GO_MODEL_WIRES {
            if id == model_id
                && ((wire == "anthropic" && OPENCODE_GO_LEGACY_NAME_PINS.contains(&id))
                    || (wire != "openai-responses" && gemini_dest))
            {
                return Some(wire);
            }
        }
    }
    match provider_name {
        "workbuddy-ai" => return Some("workbuddy-ai"),
        "dsh-account" => return Some("dsh-account"),
        "m365-copilot" => return Some("m365-copilot"),
        _ => {}
    }
    let folded = model_id.to_lowercase();
    if provider_name == "opencode-zen"
        && opencode_zen_key_base_url(&provider.base_url, provider.auth_mode).is_some()
    {
        if opencode_zen_base_url(
            &provider.base_url,
            provider.auth_mode,
            provider.google_mode.as_deref(),
        )
        .is_some()
            && folded.starts_with("gemini-")
        {
            return Some("google");
        }
        if folded.starts_with("claude-") {
            return Some("anthropic");
        }
        return None;
    }
    let endpoint_rule: Option<&str> = match provider_name {
        "commandcode" => Some("https://api.commandcode.ai/provider/v1"),
        "tokenlab" => Some("https://api.tokenlab.sh/v1"),
        _ => None,
    };
    if let Some(expected_endpoint) = endpoint_rule
        && wire_pin_normalized_endpoint(&provider.base_url).as_deref() == Some(expected_endpoint)
        && folded.starts_with("claude-")
    {
        return Some("anthropic");
    }
    None
}
