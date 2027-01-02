use std::collections::{BTreeMap, HashMap, HashSet};

pub use crate::route::registry::{decode_cold_roster_fallback, known_model_ids_for_provider};
use crate::route::{
    OrderedMap, RefusalReason, RegistryCatalog, RouteConfig, RouteProviderConfig, RouteRefusal,
};

const MAX_ALIAS_TEMPLATE_LENGTH: usize = 128;

const BUILTIN_ALIAS_NAMES: &[&str] = &[
    "opus", "sonnet", "haiku", "g3p", "g3f", "ds41", "ds4", "dsf", "grok",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AliasSource {
    User,
    Builtin,
    Template,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveModelAlias {
    pub alias: String,
    pub source: AliasSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AliasTemplateSkip {
    NoProviderAlias,
    InvalidAlias,
    ReservedPrefix,
    Collision,
    Reserved,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TemplateAliasSkipEntry {
    pub id: String,
    pub candidate: Option<String>,
    pub reason: AliasTemplateSkip,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TemplateAliasPlan {
    pub accepted: OrderedMap<String>,
    pub skipped: Vec<TemplateAliasSkipEntry>,
}

pub fn is_prototype_key(key: &str) -> bool {
    matches!(key, "__proto__" | "prototype" | "constructor")
}

pub fn is_valid_model_alias(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn has_reserved_alias_prefix(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    ["gpt-", "o1-", "o3-", "o4-", "codex-"]
        .iter()
        .any(|p| lower.starts_with(p))
}

pub fn effective_provider_alias(
    provider_name: &str,
    provider: Option<&RouteProviderConfig>,
    config: Option<&RouteConfig>,
    registry: &RegistryCatalog,
) -> Option<String> {
    if let Some(alias) = provider.and_then(|p| p.alias.as_deref()) {
        let trimmed = alias.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    let reg_alias = registry.find(provider_name)?.alias.as_deref()?;
    if let Some(cfg) = config {
        let lower = reg_alias.to_ascii_lowercase();
        let claimed = cfg.providers.iter().any(|(name, p)| {
            name != provider_name
                && (name.eq_ignore_ascii_case(&lower)
                    || p.alias
                        .as_deref()
                        .is_some_and(|a| a.trim().eq_ignore_ascii_case(&lower)))
        });
        if claimed {
            return None;
        }
    }
    Some(reg_alias.to_owned())
}

pub fn resolve_provider_selector_name(
    config: &RouteConfig,
    requested_provider: &str,
    registry: &RegistryCatalog,
) -> Result<Option<String>, RouteRefusal> {
    if is_prototype_key(requested_provider) {
        return Ok(None);
    }
    if config.providers.contains_key(requested_provider) {
        return Ok(Some(requested_provider.to_owned()));
    }
    let requested_lower = requested_provider.to_ascii_lowercase();
    let mut configured: Vec<&str> = config
        .providers
        .iter()
        .filter(|(name, p)| {
            !is_prototype_key(name)
                && p.alias
                    .as_deref()
                    .is_some_and(|a| a.trim().to_ascii_lowercase() == requested_lower)
        })
        .map(|(name, _)| name)
        .collect();
    if configured.len() == 1 {
        return Ok(Some(configured[0].to_owned()));
    }
    if configured.len() > 1 {
        configured.sort_unstable();
        return Err(RouteRefusal::simple(
            RefusalReason::AmbiguousProviderAlias,
            404,
            "invalid_request_error",
            requested_provider,
            format!(
                "provider alias '{requested_provider}' is ambiguous: {}",
                configured.join(", ")
            ),
        ));
    }
    let mut reg_matches: Vec<&str> = config
        .providers
        .iter()
        .filter(|(name, p)| {
            if is_prototype_key(name) || p.alias.is_some() {
                return false;
            }
            let Some(reg_alias) = registry.find(name).and_then(|e| e.alias.as_deref()) else {
                return false;
            };
            if reg_alias.to_ascii_lowercase() != requested_lower {
                return false;
            }
            !config.providers.iter().any(|(other, op)| {
                other != *name
                    && (other.to_ascii_lowercase() == requested_lower
                        || op
                            .alias
                            .as_deref()
                            .is_some_and(|a| a.trim().to_ascii_lowercase() == requested_lower))
            })
        })
        .map(|(name, _)| name)
        .collect();
    if reg_matches.len() == 1 {
        return Ok(Some(reg_matches[0].to_owned()));
    }
    if reg_matches.len() > 1 {
        reg_matches.sort_unstable();
        return Err(RouteRefusal::simple(
            RefusalReason::AmbiguousProviderAlias,
            404,
            "invalid_request_error",
            requested_provider,
            format!(
                "provider alias '{requested_provider}' is ambiguous across registry fallbacks: {}",
                reg_matches.join(", ")
            ),
        ));
    }
    Ok(None)
}

pub fn default_aliases_enabled(config: &RouteConfig, provider: &RouteProviderConfig) -> bool {
    provider
        .default_aliases
        .or(config.default_model_aliases)
        .unwrap_or(false)
}

fn matches_gemini_3_suffix(candidate: &str, suffix: &str) -> bool {
    let Some(rest) = candidate.strip_prefix("gemini-3") else {
        return false;
    };
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        digits > 0 && after_dot[digits..].starts_with(suffix)
    } else {
        rest.starts_with(suffix)
    }
}

fn builtin_alias_for_segment(seg: &str) -> Option<&'static str> {
    if seg.starts_with("claude-opus-5") {
        Some("opus")
    } else if seg.starts_with("claude-sonnet-5") {
        Some("sonnet")
    } else if seg.starts_with("claude-haiku") {
        Some("haiku")
    } else if matches_gemini_3_suffix(seg, "-pro") {
        Some("g3p")
    } else if matches_gemini_3_suffix(seg, "-flash") {
        Some("g3f")
    } else if seg.starts_with("deepseek-v4.1") {
        Some("ds41")
    } else if seg.starts_with("deepseek-v4") {
        Some("ds4")
    } else if seg.starts_with("deepseek-flash") {
        Some("dsf")
    } else if seg.starts_with("grok-4") {
        Some("grok")
    } else {
        None
    }
}

pub fn builtin_alias_for(id: &str) -> Option<&'static str> {
    let tail = id.rsplit_once('/').map_or(id, |(_, t)| t);
    BUILTIN_ALIAS_NAMES.iter().copied().find(|&rule| {
        builtin_alias_for_segment(id) == Some(rule) || builtin_alias_for_segment(tail) == Some(rule)
    })
}

pub fn model_basename(id: &str) -> String {
    id.rsplit_once('/').map_or(id, |(_, t)| t).replace(':', "-")
}

pub fn alias_template_error(template: &str) -> Option<String> {
    if template.trim().is_empty() {
        return Some("template must be a non-empty string".to_owned());
    }
    if template.len() > MAX_ALIAS_TEMPLATE_LENGTH {
        return Some(format!(
            "template must be at most {MAX_ALIAS_TEMPLATE_LENGTH} characters"
        ));
    }
    let mut rest = template;
    let mut placeholders = Vec::new();
    let mut stripped = String::new();
    while let Some(open) = rest.find('{') {
        stripped.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            return Some("template has an unbalanced or nested brace".to_owned());
        };
        let inside = &after[..close];
        if inside.contains('{') {
            return Some("template has an unbalanced or nested brace".to_owned());
        }
        placeholders.push(inside);
        rest = &after[close + 1..];
    }
    stripped.push_str(rest);
    if stripped.contains('{') || stripped.contains('}') {
        return Some("template has an unbalanced or nested brace".to_owned());
    }
    for name in &placeholders {
        if !matches!(*name, "providerAlias" | "modelBasename") {
            return Some(format!(
                "unknown placeholder {{{name}}}; use {{providerAlias}} and {{modelBasename}}"
            ));
        }
    }
    if !template.contains("{modelBasename}") {
        return Some("template must include {modelBasename}".to_owned());
    }
    None
}

pub fn expand_alias_template(
    template: &str,
    provider_alias: Option<&str>,
    id: &str,
) -> Result<String, AliasTemplateSkip> {
    if template.contains("{providerAlias}") && provider_alias.is_none() {
        return Err(AliasTemplateSkip::NoProviderAlias);
    }
    let basename = model_basename(id);
    let mut alias = String::with_capacity(template.len() + basename.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        alias.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        if let Some(close) = after.find('}') {
            match &after[..close] {
                "providerAlias" => {
                    if let Some(pa) = provider_alias {
                        alias.push_str(pa);
                    }
                }
                "modelBasename" => alias.push_str(&basename),
                _ => {}
            }
            rest = &after[close + 1..];
        } else {
            alias.push_str(&rest[open..]);
            rest = "";
        }
    }
    alias.push_str(rest);
    if !is_valid_model_alias(&alias) {
        return Err(AliasTemplateSkip::InvalidAlias);
    }
    if has_reserved_alias_prefix(&alias) {
        return Err(AliasTemplateSkip::ReservedPrefix);
    }
    Ok(alias)
}

fn collect_reserved_aliases(
    config: &RouteConfig,
    provider_name: &str,
    known_ids: &[String],
    existing: &OrderedMap<EffectiveModelAlias>,
    registry: &RegistryCatalog,
) -> HashSet<String> {
    let mut reserved = HashSet::new();
    let mut reserve = |value: &str| {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            reserved.insert(trimmed.to_ascii_lowercase());
        }
    };
    for id in known_ids {
        reserve(id);
    }
    for (_, value) in existing.iter() {
        reserve(&value.alias);
    }
    for &rule in BUILTIN_ALIAS_NAMES {
        reserve(rule);
    }
    for (name, other) in config.providers.iter() {
        reserve(name);
        if let Some(a) = other.alias.as_deref() {
            reserve(a);
        }
        if let Some(eff) = effective_provider_alias(name, Some(other), Some(config), registry) {
            reserve(&eff);
        }
        if name != provider_name
            && let Some(aliases) = &other.model_aliases
        {
            for (_, a) in aliases.iter() {
                reserve(a);
            }
        }
    }
    for (id, combo) in config.combos.iter() {
        reserve(id);
        if let Some(a) = combo.alias.as_deref() {
            reserve(a);
        }
    }
    reserved
}

pub fn template_alias_plan(
    config: &RouteConfig,
    provider: &RouteProviderConfig,
    provider_name: &str,
    known_ids: &[String],
    existing: &OrderedMap<EffectiveModelAlias>,
    registry: &RegistryCatalog,
) -> TemplateAliasPlan {
    let mut plan = TemplateAliasPlan::default();
    let Some(template) = provider.alias_template.as_deref() else {
        return plan;
    };
    if alias_template_error(template).is_some() {
        return plan;
    }
    let provider_alias =
        effective_provider_alias(provider_name, Some(provider), Some(config), registry);
    let reserved = collect_reserved_aliases(config, provider_name, known_ids, existing, registry);
    let mut sorted_unique: Vec<&str> = known_ids.iter().map(String::as_str).collect();
    sorted_unique.sort_unstable();
    sorted_unique.dedup();

    let mut candidates: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
    let mut order_keys: Vec<String> = Vec::new();
    for id in sorted_unique {
        if existing.contains_key(id) {
            continue;
        }
        match expand_alias_template(template, provider_alias.as_deref(), id) {
            Err(skip) => plan.skipped.push(TemplateAliasSkipEntry {
                id: id.to_owned(),
                candidate: None,
                reason: skip,
            }),
            Ok(alias) => {
                let key = alias.to_ascii_lowercase();
                if !candidates.contains_key(&key) {
                    order_keys.push(key.clone());
                }
                candidates
                    .entry(key)
                    .or_default()
                    .push((id.to_owned(), alias));
            }
        }
    }
    for key in order_keys {
        if let Some(rows) = candidates.get(&key) {
            if rows.len() > 1 {
                for (id, alias) in rows {
                    plan.skipped.push(TemplateAliasSkipEntry {
                        id: id.clone(),
                        candidate: Some(alias.clone()),
                        reason: AliasTemplateSkip::Collision,
                    });
                }
            } else if reserved.contains(&key) {
                let (id, alias) = &rows[0];
                plan.skipped.push(TemplateAliasSkipEntry {
                    id: id.clone(),
                    candidate: Some(alias.clone()),
                    reason: AliasTemplateSkip::Reserved,
                });
            } else {
                let (id, alias) = &rows[0];
                plan.accepted.insert(id.clone(), alias.clone());
            }
        }
    }
    plan.skipped.sort_by(|a, b| a.id.cmp(&b.id));
    plan
}

pub fn effective_model_aliases(
    config: &RouteConfig,
    provider: &RouteProviderConfig,
    known_ids: &[String],
    provider_name: Option<&str>,
    registry: &RegistryCatalog,
) -> OrderedMap<EffectiveModelAlias> {
    let mut result = OrderedMap::default();
    if let Some(manual) = &provider.model_aliases {
        for (id, alias) in manual.iter() {
            if is_valid_model_alias(alias) {
                result.insert(
                    id.to_owned(),
                    EffectiveModelAlias {
                        alias: alias.to_owned(),
                        source: AliasSource::User,
                    },
                );
            }
        }
    }
    if default_aliases_enabled(config, provider) {
        let mut claims: HashMap<String, Vec<&str>> = HashMap::new();
        let mut claim_order: Vec<String> = Vec::new();
        for id in known_ids {
            if result.contains_key(id) {
                continue;
            }
            let Some(alias) = builtin_alias_for(id) else {
                continue;
            };
            let key = alias.to_ascii_lowercase();
            if !claims.contains_key(&key) {
                claim_order.push(key.clone());
            }
            claims.entry(key).or_default().push(id.as_str());
        }
        for key in claim_order {
            if let Some(ids) = claims.get(&key)
                && ids.len() == 1
                && !known_ids.iter().any(|c| c.eq_ignore_ascii_case(&key))
                && !result
                    .iter()
                    .any(|(_, v)| v.alias.eq_ignore_ascii_case(&key))
                && let Some(alias) = builtin_alias_for(ids[0])
            {
                result.insert(
                    ids[0].to_owned(),
                    EffectiveModelAlias {
                        alias: alias.to_owned(),
                        source: AliasSource::Builtin,
                    },
                );
            }
        }
    }
    if let Some(prov_name) = provider_name
        && provider.alias_template.is_some()
    {
        let plan = template_alias_plan(config, provider, prov_name, known_ids, &result, registry);
        for (id, alias) in plan.accepted.iter() {
            result.insert(
                id.to_owned(),
                EffectiveModelAlias {
                    alias: alias.to_owned(),
                    source: AliasSource::Template,
                },
            );
        }
    }
    result
}

pub fn resolve_model_alias(
    config: &RouteConfig,
    provider: &RouteProviderConfig,
    known_ids: &[String],
    requested: &str,
    provider_name: Option<&str>,
    registry: &RegistryCatalog,
) -> Option<String> {
    let needle = requested.to_ascii_lowercase();
    effective_model_aliases(config, provider, known_ids, provider_name, registry)
        .iter()
        .find(|(_, v)| v.alias.to_ascii_lowercase() == needle)
        .map(|(id, _)| id.to_owned())
}
