use std::collections::{BTreeMap, BTreeSet, HashSet};

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

const SALVAGEABLE_SECTIONS: &[&str] = &["routingProfiles", "combos"];
const SALVAGEABLE_CLAUDE_CODE_FIELDS: &[&str] = &[
    "desktopProfile",
    "desktopModelVisibility",
    "cliModelVisibility",
    "appendOnlyToolLoadingModels",
    "chatToolDispatchModels",
];

const RESERVED_PROVIDER_NAMES: &[&str] = &[
    "__proto__",
    "constructor",
    "prototype",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "policy",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StructuralIssue {
    pub path: Vec<String>,
    pub message: String,
    pub unsalvageable: bool,
}

impl StructuralIssue {
    fn new(path: impl IntoIterator<Item = String>, message: impl Into<String>) -> Self {
        Self {
            path: path.into_iter().collect(),
            message: message.into(),
            unsalvageable: false,
        }
    }

    fn unsalvageable(path: impl IntoIterator<Item = String>, message: impl Into<String>) -> Self {
        Self {
            path: path.into_iter().collect(),
            message: message.into(),
            unsalvageable: true,
        }
    }

    pub fn format_summary(&self) -> String {
        if self.path.is_empty() {
            self.message.clone()
        } else {
            format!("{}: {}", self.path.join("."), self.message)
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SalvageResult {
    pub doc: JsonDoc,
    pub dropped: Vec<String>,
    pub issues: Vec<String>,
}

pub fn is_valid_provider_name(name: &str) -> bool {
    if name.is_empty() || RESERVED_PROVIDER_NAMES.contains(&name) {
        return false;
    }
    name.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn validate_required_structure(doc: &JsonDoc) -> Vec<StructuralIssue> {
    let mut issues = Vec::new();
    let Some(root) = doc.root().as_object() else {
        issues.push(StructuralIssue::new(
            std::iter::empty::<String>(),
            "config root must be a JSON object",
        ));
        return issues;
    };

    let Some(providers_val) = root.get("providers") else {
        issues.push(StructuralIssue::new(
            ["providers".to_owned()],
            "providers is required",
        ));
        return issues;
    };
    let Some(providers) = providers_val.as_object() else {
        issues.push(StructuralIssue::new(
            ["providers".to_owned()],
            "providers must be an object",
        ));
        return issues;
    };

    for (name, val) in providers.iter() {
        let Some(name_str) = name.as_str() else {
            issues.push(StructuralIssue::new(
                ["providers".to_owned()],
                "provider name must be valid UTF-8",
            ));
            continue;
        };
        if !is_valid_provider_name(name_str) {
            issues.push(StructuralIssue::new(
                ["providers".to_owned(), name_str.to_owned()],
                "invalid provider name",
            ));
            continue;
        }
        let Some(provider) = val.as_object() else {
            issues.push(StructuralIssue::new(
                ["providers".to_owned(), name_str.to_owned()],
                "provider entry must be an object",
            ));
            continue;
        };
        let adapter_ok = provider
            .get("adapter")
            .and_then(JsonValue::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if !adapter_ok {
            issues.push(StructuralIssue::new(
                [
                    "providers".to_owned(),
                    name_str.to_owned(),
                    "adapter".to_owned(),
                ],
                "provider adapter must be a non-empty string",
            ));
        }
        let base_url_ok = provider
            .get("baseUrl")
            .and_then(JsonValue::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if !base_url_ok {
            issues.push(StructuralIssue::new(
                [
                    "providers".to_owned(),
                    name_str.to_owned(),
                    "baseUrl".to_owned(),
                ],
                "provider baseUrl must be a non-empty string",
            ));
        }
        if provider.contains_key("virtualModels") {
            issues.push(StructuralIssue::new(
                [
                    "providers".to_owned(),
                    name_str.to_owned(),
                    "virtualModels".to_owned(),
                ],
                "virtualModels is registry-only and must not be persisted",
            ));
        }
    }

    match root.get("defaultProvider").and_then(JsonValue::as_str) {
        Some(dp) if !dp.is_empty() && providers.contains_key(dp) => {}
        Some(dp) if !dp.is_empty() => {
            issues.push(StructuralIssue::new(
                ["defaultProvider".to_owned()],
                "defaultProvider must exist in providers",
            ));
        }
        _ => {
            issues.push(StructuralIssue::new(
                ["defaultProvider".to_owned()],
                "defaultProvider must be a non-empty string",
            ));
        }
    }

    validate_combos(root, providers, &mut issues);
    validate_routing_profiles(root, &mut issues);
    validate_claude_code(root, &mut issues);
    issues
}

fn validate_combos(root: &JsonObject, providers: &JsonObject, issues: &mut Vec<StructuralIssue>) {
    let Some(combos_val) = root.get("combos") else {
        return;
    };
    let Some(combos) = combos_val.as_object() else {
        issues.push(StructuralIssue::new(
            ["combos".to_owned()],
            "combos must be an object",
        ));
        return;
    };
    let namespaces_exact: HashSet<String> = root
        .get("codexAccountNamespaces")
        .and_then(JsonValue::as_object)
        .map(|ns| {
            ns.iter()
                .filter_map(|(k, _)| k.as_str().map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default();

    for (id, val) in combos.iter() {
        let Some(id_str) = id.as_str() else {
            continue;
        };
        let Some(combo) = val.as_object() else {
            issues.push(StructuralIssue::new(
                ["combos".to_owned(), id_str.to_owned()],
                "combo entry must be an object",
            ));
            continue;
        };
        if let Some(alias) = combo.get("alias").and_then(JsonValue::as_str) {
            let trimmed = alias.trim();
            let prefix_collision = trimmed
                .find('/')
                .filter(|&slash| slash > 0)
                .is_some_and(|slash| namespaces_exact.contains(&trimmed[..slash]));
            if prefix_collision {
                issues.push(StructuralIssue::unsalvageable(
                    ["combos".to_owned(), id_str.to_owned(), "alias".to_owned()],
                    "combo alias must not use a configured Codex account namespace",
                ));
            }
        }
        let targets_ok = combo
            .get("targets")
            .and_then(JsonValue::as_array)
            .is_some_and(|targets| {
                !targets.is_empty()
                    && targets.iter().all(|target| {
                        target.as_object().is_some_and(|t| {
                            let provider_ok = t
                                .get("provider")
                                .and_then(JsonValue::as_str)
                                .is_some_and(|p| {
                                    !p.trim().is_empty()
                                        && (providers.contains_key(p)
                                            || namespaces_exact.contains(p))
                                });
                            let model_ok = t
                                .get("model")
                                .and_then(JsonValue::as_str)
                                .is_some_and(|m| !m.trim().is_empty());
                            provider_ok && model_ok
                        })
                    })
            });
        if !targets_ok {
            issues.push(StructuralIssue::new(
                ["combos".to_owned(), id_str.to_owned(), "targets".to_owned()],
                "combo must define at least one valid target referencing a configured provider",
            ));
        }
    }
}

fn validate_routing_profiles(root: &JsonObject, issues: &mut Vec<StructuralIssue>) {
    let Some(profiles_val) = root.get("routingProfiles") else {
        return;
    };
    let Some(profiles) = profiles_val.as_object() else {
        issues.push(StructuralIssue::new(
            ["routingProfiles".to_owned()],
            "routingProfiles must be an object",
        ));
        return;
    };
    for (id, val) in profiles.iter() {
        let Some(id_str) = id.as_str() else {
            continue;
        };
        let valid = val.as_object().is_some_and(|obj| {
            obj.get("candidates")
                .and_then(JsonValue::as_array)
                .is_some_and(|items| !items.is_empty())
        });
        if !valid {
            issues.push(StructuralIssue::new(
                ["routingProfiles".to_owned(), id_str.to_owned()],
                "routing profile must be an object with non-empty candidates",
            ));
        }
    }
}

fn validate_claude_code(root: &JsonObject, issues: &mut Vec<StructuralIssue>) {
    let Some(claude_val) = root.get("claudeCode") else {
        return;
    };
    let Some(claude) = claude_val.as_object() else {
        issues.push(StructuralIssue::new(
            ["claudeCode".to_owned()],
            "claudeCode must be an object",
        ));
        return;
    };
    for &field in &[
        "desktopProfile",
        "desktopModelVisibility",
        "cliModelVisibility",
    ] {
        if let Some(val) = claude.get(field)
            && !val.is_object()
        {
            issues.push(StructuralIssue::new(
                ["claudeCode".to_owned(), field.to_owned()],
                format!("claudeCode.{field} must be an object"),
            ));
        }
    }
    for &field in &["appendOnlyToolLoadingModels", "chatToolDispatchModels"] {
        if let Some(val) = claude.get(field) {
            let valid = val.as_array().is_some_and(|items| {
                items.len() <= 128
                    && items.iter().all(|item| {
                        item.as_str()
                            .is_some_and(|s| !s.trim().is_empty() && s.len() <= 512)
                    })
            });
            if !valid {
                issues.push(StructuralIssue::new(
                    ["claudeCode".to_owned(), field.to_owned()],
                    format!("claudeCode.{field} must be an array of up to 128 model selectors"),
                ));
            }
        }
    }
}

fn is_salvageable_path(section: &str, id: &str) -> bool {
    SALVAGEABLE_SECTIONS.contains(&section)
        || (section == "claudeCode" && SALVAGEABLE_CLAUDE_CODE_FIELDS.contains(&id))
}

fn count_salvageable_entries(doc: &JsonDoc) -> usize {
    let Some(root) = doc.root().as_object() else {
        return 0;
    };
    let mut total = 0usize;
    for &section in SALVAGEABLE_SECTIONS {
        if let Some(obj) = root.get(section).and_then(JsonValue::as_object) {
            total += obj.len();
        }
    }
    if let Some(claude) = root.get("claudeCode").and_then(JsonValue::as_object) {
        for &field in SALVAGEABLE_CLAUDE_CODE_FIELDS {
            if claude.contains_key(field) {
                total += 1;
            }
        }
    }
    total
}

/// Drops failing entries in salvageable sections iteratively until the document validates.
/// Mirrors `salvageConfigCandidate()` in `src/config/salvage.ts`.
pub fn salvage_config_doc(
    doc: &JsonDoc,
    initial_issues: &[StructuralIssue],
) -> Option<SalvageResult> {
    let mut candidate = doc.clone();
    let mut current_issues = initial_issues.to_vec();
    let mut dropped = Vec::new();
    let mut recorded_issues = Vec::new();
    let budget = count_salvageable_entries(&candidate) + 1;

    for _ in 0..budget {
        let mut doomed: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for issue in &current_issues {
            if issue.unsalvageable || issue.path.len() < 2 {
                return None;
            }
            let section = &issue.path[0];
            let id = &issue.path[1];
            if !is_salvageable_path(section, id) {
                return None;
            }
            doomed
                .entry(section.clone())
                .or_default()
                .insert(id.clone());
        }
        if doomed.is_empty() {
            return None;
        }

        let root = candidate.root_mut().as_object_mut()?;
        let mut pass_dropped = 0usize;
        for (section, ids) in &doomed {
            let container = root.get_mut(section).and_then(JsonValue::as_object_mut)?;
            for id in ids {
                if container.remove(id).is_some() {
                    dropped.push(format!("{section}.{id}"));
                    pass_dropped += 1;
                }
            }
        }
        if pass_dropped == 0 {
            return None;
        }

        for issue in &current_issues {
            recorded_issues.push(issue.format_summary());
        }

        let next_issues = validate_required_structure(&candidate);
        if next_issues.is_empty() {
            return Some(SalvageResult {
                doc: candidate,
                dropped,
                issues: recorded_issues,
            });
        }
        current_issues = next_issues;
    }

    None
}
