//! Pure model visibility filtering, dated-variant matching, and native visibility.

use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use serde_json::{Value, json};

use super::metadata::{
    CODEX_CUSTOM_MODEL_CATALOG_KIND, CODEX_NATIVE_ALIAS_CATALOG_KIND, COMBO_NAMESPACE,
    supported_native_openai_slugs, trusted_account_bound_slug,
};
pub use super::slug_codec::{
    catalog_model_slug, encode_routed_model_id, has_routed_slug, routed_slug, slug_equals,
    slug_equivalence_key, slugs_equivalent,
};
use super::types::{
    CatalogEnv, CatalogError, CatalogModel, ClientModelVisibility, ClientVisibilityMode, RawEntry,
    VisibilityConfig, VisibilityProviderConfig,
};

pub const ROUTED_MODEL_COMPATIBILITY_EXCLUSIONS: &[&str] = &[
    "opencode-go/hy3-preview",
    "opencode-go/mimo-v2-omni",
    "opencode-go/mimo-v2-pro",
    "command-code/deepseek-deepseek-v4-pro",
    "commandcode/deepseek-deepseek-v4-pro",
    "orcarouter/deepseek-deepseek-v4-pro",
    "cline-pass/cline-pass-deepseek-v4-pro",
    "baseten/deepseek-ai-DeepSeek-V4-Pro",
    "digitalocean/deepseek-v4-pro",
    "qoder/DeepSeek-V4-Pro",
    "codebuddy/deepseek-v4-pro",
];

const GEMINI_IMAGE_CHAT_MODEL_IDS: &[&str] = &[
    "gemini-3.1-flash-image",
    "gemini-2.0-flash-preview-image-generation",
    "gemini-3-pro-image-preview",
];

const MEDIA_GEN_FAMILIES: &[&str] = &[
    "dall-e",
    "dalle",
    "imagen",
    "sora",
    "veo",
    "flux",
    "kling",
    "seedance",
    "hailuo",
    "stable-diffusion",
    "sdxl",
    "midjourney",
];

fn is_leap_year(year: u32) -> bool {
    year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400))
}

fn is_valid_calendar_date(year: Option<u32>, month: u32, day: u32) -> bool {
    if let Some(y) = year
        && !(1..=9999).contains(&y)
    {
        return false;
    }
    if !(1..=12).contains(&month) || day < 1 {
        return false;
    }
    let feb = if year.is_none_or(is_leap_year) {
        29
    } else {
        28
    };
    let days = [31, feb, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    day <= days[(month - 1) as usize]
}

fn is_dated_variant_suffix(suffix: &str) -> bool {
    let bytes = suffix.as_bytes();
    if !bytes.iter().all(u8::is_ascii_digit) {
        return false;
    }
    match bytes.len() {
        8 => {
            let y: u32 = suffix[0..4].parse().unwrap_or(0);
            let m: u32 = suffix[4..6].parse().unwrap_or(0);
            let d: u32 = suffix[6..8].parse().unwrap_or(0);
            is_valid_calendar_date(Some(y), m, d)
        }
        6 if bytes[0] == b'2' => {
            let yy: u32 = suffix[0..2].parse().unwrap_or(0);
            let m: u32 = suffix[2..4].parse().unwrap_or(0);
            let d: u32 = suffix[4..6].parse().unwrap_or(0);
            is_valid_calendar_date(Some(2000 + yy), m, d)
        }
        4 => {
            let first: u32 = suffix[0..2].parse().unwrap_or(0);
            let second: u32 = suffix[2..4].parse().unwrap_or(0);
            is_valid_calendar_date(None, first, second)
                || ((20..=29).contains(&first) && (1..=12).contains(&second))
        }
        _ => false,
    }
}

pub fn is_dated_variant_id(live_id: &str, configured_id: &str) -> bool {
    live_id
        .strip_prefix(configured_id)
        .and_then(|rest| rest.strip_prefix('-'))
        .is_some_and(is_dated_variant_suffix)
}

pub fn should_expose_provider_model(provider_name: &str, model_id: &str) -> bool {
    !(provider_name == "xai"
        && matches!(
            model_id,
            "grok-4.20-multi-agent-beta-latest" | "grok-4.7-build-fast"
        ))
}

pub fn is_callable_configured_compatibility_model(provider_name: &str, model_id: &str) -> bool {
    match provider_name {
        "codebuddy" => model_id == "default-model",
        "codebuddy-cn" => model_id == "default",
        "minimax" | "minimax-cn" => model_id == "MiniMax-M3.1-Flash",
        "kimi" => matches!(
            model_id,
            "k3[1m]" | "kimi-k2.7-code" | "kimi-k2.7-code-highspeed" | "kimi-k2.6" | "kimi-k2.5"
        ),
        "xai" => matches!(
            model_id,
            "grok-4.3"
                | "grok-4.20-multi-agent-0309"
                | "grok-4.20-0309-reasoning"
                | "grok-4.20-0309-non-reasoning"
                | "grok-build-0.1"
                | "grok-composer-2.5-fast"
        ),
        _ => false,
    }
}

pub fn model_in_list(list: Option<&[String]>, model_id: &str) -> bool {
    let Some(list) = list else {
        return false;
    };
    let lower = model_id.to_ascii_lowercase();
    list.iter()
        .any(|entry| entry == model_id || entry.to_ascii_lowercase() == lower)
}

pub fn should_retain_configured_provider_model(
    provider_name: &str,
    model_id: &str,
    retain_models: Option<&[String]>,
) -> bool {
    is_callable_configured_compatibility_model(provider_name, model_id)
        || model_in_list(retain_models, model_id)
}

pub fn is_routed_model_compatibility_excluded(slug: &str) -> bool {
    ROUTED_MODEL_COMPATIBILITY_EXCLUSIONS.contains(&slug)
}

fn is_media_sep(b: u8) -> bool {
    matches!(b, b'/' | b'_' | b'-')
}

pub fn is_media_generation_model_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        if i > 0 && !is_media_sep(bytes[i - 1]) {
            continue;
        }
        for kw in ["image", "video"] {
            if lower[i..].starts_with(kw) {
                let end = i + kw.len();
                if end == bytes.len() || is_media_sep(bytes[end]) {
                    return true;
                }
            }
        }
        for fam in MEDIA_GEN_FAMILIES {
            if lower[i..].starts_with(fam) {
                let end = i + fam.len();
                if end == bytes.len() || is_media_sep(bytes[end]) || bytes[end].is_ascii_digit() {
                    return true;
                }
            }
        }
    }
    false
}

pub fn should_expose_routed_model(provider: &str, id: &str) -> bool {
    if is_routed_model_compatibility_excluded(&format!("{provider}/{id}")) {
        return false;
    }
    if GEMINI_IMAGE_CHAT_MODEL_IDS.contains(&id) {
        return true;
    }
    let check_id = if provider == "openai-api"
        && let Some(rest) = id.strip_prefix("ft:")
    {
        rest.split(':').next().unwrap_or(rest)
    } else {
        id
    };
    !is_media_generation_model_id(check_id)
}

fn is_uuid_v4(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    b.iter().enumerate().all(|(i, &ch)| match i {
        8 | 13 | 18 | 23 => ch == b'-',
        14 => ch == b'4',
        19 => matches!(ch, b'8' | b'9' | b'a' | b'b' | b'A' | b'B'),
        _ => ch.is_ascii_hexdigit(),
    })
}

pub fn initial_model_selection_pending(provider: Option<&VisibilityProviderConfig>) -> bool {
    let Some(sel) = provider.and_then(|p| p.initial_model_selection.as_ref()) else {
        return false;
    };
    sel.version == 1 && is_uuid_v4(&sel.registration_id) && sel.status == "pending"
}

pub fn antigravity_effort_family_ids(row: &CatalogModel) -> Option<Vec<String>> {
    if row.custom == Some(true)
        || row.catalog_kind.as_deref() == Some(CODEX_CUSTOM_MODEL_CATALOG_KIND)
    {
        return None;
    }
    let map = row.antigravity_effort_wire_model_ids.as_ref()?;
    let (low, med, high) = (
        format!("{}-low", row.id),
        format!("{}-medium", row.id),
        format!("{}-high", row.id),
    );
    if map.low.as_deref() != Some(low.as_str())
        || map.medium.as_deref() != Some(med.as_str())
        || map.high.as_deref() != Some(high.as_str())
    {
        return None;
    }
    let mut ids = vec![low, med, high];
    if let Some(xhigh) = &map.xhigh {
        let expected = format!("{}-xhigh", row.id);
        if xhigh != &expected {
            return None;
        }
        ids.push(expected);
    }
    Some(ids)
}

pub fn collapse_antigravity_public_models(rows: &[CatalogModel]) -> Vec<CatalogModel> {
    let mut hidden: BTreeMap<&str, BTreeSet<String>> = BTreeMap::new();
    for row in rows {
        if let Some(ids) = antigravity_effort_family_ids(row) {
            hidden.entry(row.provider.as_str()).or_default().extend(ids);
        }
    }
    rows.iter()
        .filter(|row| {
            row.custom == Some(true)
                || row.catalog_kind.as_deref() == Some(CODEX_CUSTOM_MODEL_CATALOG_KIND)
                || antigravity_effort_family_ids(row).is_some()
                || !hidden
                    .get(row.provider.as_str())
                    .is_some_and(|set| set.contains(&row.id))
        })
        .cloned()
        .collect()
}

pub fn project_antigravity_selected_models(
    provider: &str,
    selected: &[String],
    rows: &[CatalogModel],
) -> Vec<String> {
    let mut projected = selected.to_vec();
    let keys: BTreeSet<String> = selected
        .iter()
        .map(|id| slug_equivalence_key(&routed_slug(provider, id)))
        .collect();
    let bases: BTreeSet<&str> = rows
        .iter()
        .filter(|r| r.provider == provider && antigravity_effort_family_ids(r).is_some())
        .map(|r| r.id.as_str())
        .collect();
    for row in rows {
        if row.provider != provider {
            continue;
        }
        let Some(ids) = antigravity_effort_family_ids(row) else {
            continue;
        };
        let base_key = slug_equivalence_key(&routed_slug(provider, &row.id));
        if keys.contains(&base_key) || projected.contains(&row.id) {
            continue;
        }
        if ids.iter().any(|id| {
            !bases.contains(id.as_str())
                && keys.contains(&slug_equivalence_key(&routed_slug(provider, id)))
        }) {
            projected.push(row.id.clone());
        }
    }
    projected
}

pub fn antigravity_family_disabled(
    config: &VisibilityConfig,
    row: &CatalogModel,
    rows: &[CatalogModel],
) -> bool {
    let Some(ids) = antigravity_effort_family_ids(row) else {
        return false;
    };
    if config
        .disabled_models
        .iter()
        .any(|s| slug_equals(s, &row.provider, &row.id))
    {
        return true;
    }
    let Some(baseline) = config
        .model_discovery
        .as_ref()
        .and_then(|d| d.known_models.get(&row.provider))
    else {
        return false;
    };
    let known: BTreeSet<&str> = baseline
        .ids
        .iter()
        .chain(baseline.removed.iter())
        .map(String::as_str)
        .collect();
    if known.contains(row.id.as_str()) {
        return false;
    }
    let bases: BTreeSet<&str> = rows
        .iter()
        .filter(|c| c.provider == row.provider && antigravity_effort_family_ids(c).is_some())
        .map(|c| c.id.as_str())
        .collect();
    let prior_tiers: Vec<&String> = ids
        .iter()
        .filter(|id| known.contains(id.as_str()) && !bases.contains(id.as_str()))
        .collect();
    !prior_tiers.is_empty()
        && prior_tiers.iter().all(|id| {
            config
                .disabled_models
                .iter()
                .any(|s| slug_equals(s, &row.provider, id))
        })
}

pub fn filter_catalog_visible_models(
    models: &[CatalogModel],
    config: &VisibilityConfig,
) -> Vec<CatalogModel> {
    let disabled: BTreeSet<String> = config.disabled_models.iter().cloned().collect();
    let mut allow_by_provider: BTreeMap<&str, BTreeSet<String>> = BTreeMap::new();
    for (name, prov) in &config.providers {
        if let Some(selected) = &prov.selected_models
            && !selected.is_empty()
        {
            let projected = project_antigravity_selected_models(name, selected, models);
            let keys: BTreeSet<String> = projected
                .iter()
                .map(|id| slug_equivalence_key(&routed_slug(name, id)))
                .collect();
            allow_by_provider.insert(name.as_str(), keys);
        }
    }
    collapse_antigravity_public_models(models)
        .into_iter()
        .filter(|m| {
            let prov = config.providers.get(&m.provider);
            if initial_model_selection_pending(prov) || prov.and_then(|p| p.disabled) == Some(true)
            {
                return false;
            }
            if antigravity_family_disabled(config, m, models) {
                return false;
            }
            let native_alias = m.provider == COMBO_NAMESPACE && m.native_alias == Some(true);
            if m.alias.is_some() && !native_alias && disabled.contains(&catalog_model_slug(m)) {
                return false;
            }
            if has_routed_slug(&disabled, &m.provider, &m.id) {
                return false;
            }
            allow_by_provider
                .get(m.provider.as_str())
                .is_none_or(|allow| {
                    allow.contains(&slug_equivalence_key(&routed_slug(&m.provider, &m.id)))
                })
        })
        .collect()
}

pub fn filter_client_visible_models(
    models: Vec<CatalogModel>,
    visibility: Option<&ClientModelVisibility>,
) -> Vec<CatalogModel> {
    let Some(vis) = visibility else {
        return models;
    };
    let routes: BTreeSet<String> = vis.routes.iter().cloned().collect();
    models
        .into_iter()
        .filter(|m| {
            let native_alias = m.provider == COMBO_NAMESPACE && m.native_alias == Some(true);
            let public_slug = catalog_model_slug(m);
            let matched = has_routed_slug(&routes, &m.provider, &m.id)
                || (m.alias.is_some() && !native_alias && routes.contains(&public_slug));
            match vis.mode {
                ClientVisibilityMode::Include => matched,
                ClientVisibilityMode::Exclude => !matched,
            }
        })
        .collect()
}

pub const MAX_CLIENT_VISIBILITY_ROUTES: usize = 5000;

fn is_client_visibility_route(route: &str) -> bool {
    route.contains('/')
        && !route.starts_with('/')
        && !route.ends_with('/')
        && !route.chars().any(|c| c.is_whitespace() || c == '\u{FEFF}')
}

fn read_codex_model_visibility(
    visibility: Option<&ClientModelVisibility>,
) -> Option<&ClientModelVisibility> {
    let vis = visibility?;
    if vis.routes.len() > MAX_CLIENT_VISIBILITY_ROUTES {
        return None;
    }
    if !vis.routes.iter().all(|r| is_client_visibility_route(r)) {
        return None;
    }
    Some(vis)
}

pub fn filter_codex_catalog_visible_models(
    models: &[CatalogModel],
    config: &VisibilityConfig,
) -> Vec<CatalogModel> {
    let globally_visible = filter_catalog_visible_models(models, config);
    filter_client_visible_models(
        globally_visible,
        read_codex_model_visibility(config.codex_model_visibility.as_ref()),
    )
}

pub fn apply_native_visibility(
    entries: &mut [RawEntry],
    disabled_models: &BTreeSet<String>,
    hide_bare_native: bool,
    observed_native_slugs: &BTreeSet<String>,
    env: &CatalogEnv,
) {
    let supported = supported_native_openai_slugs(env);
    for entry in entries.iter_mut() {
        if entry.get("opencodex_catalog_kind").and_then(Value::as_str)
            == Some(CODEX_NATIVE_ALIAS_CATALOG_KIND)
        {
            continue;
        }
        let slug = entry
            .get("slug")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let account_bound = trusted_account_bound_slug(entry);
        let native_slug = account_bound.as_deref().unwrap_or(&slug);
        if native_slug.is_empty()
            || (account_bound.is_none() && slug.contains('/'))
            || (!supported.contains(native_slug) && !observed_native_slugs.contains(native_slug))
        {
            continue;
        }
        let disabled = disabled_models.contains(native_slug)
            || (account_bound.is_some() && disabled_models.contains(&slug));
        let vis = if disabled || (account_bound.is_none() && hide_bare_native) {
            "hide"
        } else {
            "list"
        };
        entry.insert("visibility".to_string(), Value::String(vis.to_string()));
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum VisibilityRequest {
    #[serde(rename_all = "camelCase")]
    FilterCatalogVisible {
        models: Vec<CatalogModel>,
        config: VisibilityConfig,
        #[serde(default)]
        codex_client: bool,
    },
    #[serde(rename_all = "camelCase")]
    ApplyNativeVisibility {
        entries: Vec<RawEntry>,
        #[serde(default)]
        disabled_models: BTreeSet<String>,
        #[serde(default)]
        hide_bare_native: bool,
        #[serde(default)]
        observed_native_slugs: BTreeSet<String>,
        #[serde(default)]
        env: CatalogEnv,
    },
    #[serde(rename_all = "camelCase")]
    IsDatedVariant {
        live_id: String,
        configured_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ShouldExposeProviderModel {
        provider_name: String,
        model_id: String,
    },
}

pub fn handle_visibility_request(req: &VisibilityRequest) -> Result<Value, CatalogError> {
    match req {
        VisibilityRequest::FilterCatalogVisible {
            models,
            config,
            codex_client,
        } => {
            let out = if *codex_client {
                filter_codex_catalog_visible_models(models, config)
            } else {
                filter_catalog_visible_models(models, config)
            };
            Ok(json!({ "models": out }))
        }
        VisibilityRequest::ApplyNativeVisibility {
            entries,
            disabled_models,
            hide_bare_native,
            observed_native_slugs,
            env,
        } => {
            let mut next = entries.clone();
            apply_native_visibility(
                &mut next,
                disabled_models,
                *hide_bare_native,
                observed_native_slugs,
                env,
            );
            Ok(json!({ "entries": next }))
        }
        VisibilityRequest::IsDatedVariant {
            live_id,
            configured_id,
        } => Ok(json!({ "dated": is_dated_variant_id(live_id, configured_id) })),
        VisibilityRequest::ShouldExposeProviderModel {
            provider_name,
            model_id,
        } => Ok(json!({ "expose": should_expose_provider_model(provider_name, model_id) })),
    }
}
