//! OpenAI-Chat sampling parameter quirks (`temperature`, `top_p`, `stop`, penalties).
//! Mirrors `src/adapters/openai-chat/reasoning-sampling.ts` and `src/adapters/openai-chat/passthrough.ts`.

use ocx_wire::{JsonDoc, JsonValue};
use url::Url;

use crate::definition::ProviderConfig;
use crate::resolve_merge::model_in_list;

const DEFAULT_NONE_CAPABLE_MODELS: &[&str] = &[
    "gpt-5.1",
    "gpt-5.2",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.6-terra",
    "gpt-6.1-terra",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SamplingEffortClass {
    None,
    Default,
    On,
}

pub fn sampling_effort_class(effort: Option<&str>) -> SamplingEffortClass {
    let Some(raw) = effort else {
        return SamplingEffortClass::Default;
    };
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        SamplingEffortClass::Default
    } else if normalized == "none" {
        SamplingEffortClass::None
    } else {
        SamplingEffortClass::On
    }
}

/// True when `model_id` matches `/^(?:o[1-9]\d*(?:-|$)|gpt-(?:[5-9]|[1-9]\d+)(?:[.-]|$))/i`
/// and does not contain `-chat`.
pub fn is_openai_reasoning_model(model_id: &str) -> bool {
    let normalized = model_id.trim().to_ascii_lowercase();
    if normalized.contains("-chat") {
        return false;
    }
    let bytes = normalized.as_bytes();
    if bytes.starts_with(b"o") && bytes.len() >= 2 && (b'1'..=b'9').contains(&bytes[1]) {
        let mut i = 2;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        return i == bytes.len() || bytes[i] == b'-';
    }
    if let Some(rest) = normalized.strip_prefix("gpt-") {
        let rb = rest.as_bytes();
        if rb.is_empty() || !rb[0].is_ascii_digit() {
            return false;
        }
        let mut i = 0;
        while i < rb.len() && rb[i].is_ascii_digit() {
            i += 1;
        }
        let major_ok = if i == 1 {
            (b'5'..=b'9').contains(&rb[0])
        } else {
            rb[0] != b'0'
        };
        return major_ok && (i == rb.len() || rb[i] == b'.' || rb[i] == b'-');
    }
    false
}

pub fn applies_openai_reasoning_sampling_rules(provider: &ProviderConfig) -> bool {
    if provider.adapter == "azure-openai" {
        return true;
    }
    let trimmed = provider.base_url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    let has_subdomain = |suffix: &str| {
        host.len() > suffix.len() && host.ends_with(suffix) && !host.starts_with('.')
    };
    host == "api.openai.com"
        || host == "api.githubcopilot.com"
        || has_subdomain(".githubcopilot.com")
        || has_subdomain(".openai.azure.com")
        || has_subdomain(".cognitiveservices.azure.com")
}

fn strip_trailing_iso_date(value: &str) -> &str {
    let bytes = value.as_bytes();
    if bytes.len() > 11
        && bytes[bytes.len() - 11] == b'-'
        && bytes[bytes.len() - 6] == b'-'
        && bytes[bytes.len() - 3] == b'-'
        && bytes[bytes.len() - 10..bytes.len() - 6]
            .iter()
            .all(u8::is_ascii_digit)
        && bytes[bytes.len() - 5..bytes.len() - 3]
            .iter()
            .all(u8::is_ascii_digit)
        && bytes[bytes.len() - 2..].iter().all(u8::is_ascii_digit)
    {
        &value[..bytes.len() - 11]
    } else {
        value
    }
}

fn openai_reasoning_model_supports_none_effort(model_id: &str) -> bool {
    let normalized = model_id.trim().to_ascii_lowercase();
    let base = strip_trailing_iso_date(&normalized);
    DEFAULT_NONE_CAPABLE_MODELS.contains(&base)
}

pub fn strip_openai_reasoning_sampling(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    model_id: &str,
    effort: Option<&str>,
) -> bool {
    if doc.get("temperature").is_none() && doc.get("top_p").is_none() {
        return false;
    }
    if !applies_openai_reasoning_sampling_rules(provider) || !is_openai_reasoning_model(model_id) {
        return false;
    }
    let cls = sampling_effort_class(effort);
    if cls == SamplingEffortClass::None {
        return false;
    }
    if cls == SamplingEffortClass::Default && openai_reasoning_model_supports_none_effort(model_id)
    {
        return false;
    }
    let mut changed = false;
    if doc.remove("temperature").ok().flatten().is_some() {
        changed = true;
    }
    if doc.remove("top_p").ok().flatten().is_some() {
        changed = true;
    }
    changed
}

/// Applies provider list filters (`noTemperatureModels`, `noTopPModels`, `noStopModels`,
/// `noPenaltyModels`) plus OpenAI reasoning sampling stripping. Returns `false` (0 bytes changed)
/// when nothing applies.
pub fn apply_sampling_quirks(doc: &mut JsonDoc, provider: &ProviderConfig, model_id: &str) -> bool {
    let mut changed = false;
    if model_in_list(provider.no_temperature_models.as_deref(), model_id)
        && doc.remove("temperature").ok().flatten().is_some()
    {
        changed = true;
    }
    if model_in_list(provider.no_top_p_models.as_deref(), model_id)
        && doc.remove("top_p").ok().flatten().is_some()
    {
        changed = true;
    }
    let effort = doc
        .get("reasoning_effort")
        .and_then(JsonValue::as_str)
        .map(str::to_owned);
    if strip_openai_reasoning_sampling(doc, provider, model_id, effort.as_deref()) {
        changed = true;
    }
    if model_in_list(provider.no_stop_models.as_deref(), model_id)
        && doc.remove("stop").ok().flatten().is_some()
    {
        changed = true;
    }
    if model_in_list(provider.no_penalty_models.as_deref(), model_id) {
        if doc.remove("presence_penalty").ok().flatten().is_some() {
            changed = true;
        }
        if doc.remove("frequency_penalty").ok().flatten().is_some() {
            changed = true;
        }
    }
    changed
}
