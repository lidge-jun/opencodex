//! ACP session config options: model and thought-level selection and Gemini/Claude model proof.
//!
//! Mirrors `src/adapters/agy-acp/options.ts`.

use serde_json::Value;

const MAX_OPTIONS: usize = 64;
const MAX_VALUES: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpSelectValue {
    pub value: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AcpConfigOption {
    pub id: String,
    pub name: String,
    pub category: Option<String>,
    pub kind: String,
    pub current_value: Value,
    pub values: Vec<AcpSelectValue>,
}

fn flat_select_values(raw: &[Value]) -> Option<Vec<AcpSelectValue>> {
    if raw.len() > MAX_VALUES {
        return None;
    }
    let mut out = Vec::with_capacity(raw.len());
    for entry in raw {
        let obj = entry.as_object()?;
        if obj.get("options").is_some_and(Value::is_array) {
            return None;
        }
        let value = obj.get("value")?.as_str()?;
        if value.is_empty() {
            return None;
        }
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(value)
            .to_string();
        out.push(AcpSelectValue {
            value: value.to_string(),
            name,
        });
    }
    Some(out)
}

fn select_values(raw: Option<&Value>) -> Option<Vec<AcpSelectValue>> {
    let arr = raw?.as_array()?;
    if arr.len() > MAX_VALUES {
        return None;
    }
    let grouped = arr
        .first()
        .and_then(Value::as_object)
        .is_some_and(|first| first.get("options").is_some_and(Value::is_array));
    if !grouped {
        return flat_select_values(arr);
    }
    let mut out = Vec::new();
    for group in arr {
        let opts = group.as_object()?.get("options")?.as_array()?;
        let values = flat_select_values(opts)?;
        if out.len() + values.len() > MAX_VALUES {
            return None;
        }
        out.extend(values);
    }
    Some(out)
}

/// Parse a `configOptions` array; returns `None` if absent or malformed.
pub fn parse_config_options(raw: Option<&Value>) -> Option<Vec<AcpConfigOption>> {
    let arr = raw?.as_array()?;
    if arr.len() > MAX_OPTIONS {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    let mut seen_ids = std::collections::HashSet::with_capacity(arr.len());
    for entry in arr {
        let obj = entry.as_object()?;
        let id = obj.get("id")?.as_str()?;
        if id.is_empty() || !seen_ids.insert(id.to_string()) {
            return None;
        }
        let kind = obj.get("type")?.as_str()?;
        let values = if kind == "select" {
            select_values(obj.get("options"))?
        } else {
            Vec::new()
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string();
        let category = obj
            .get("category")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let current_value = obj.get("currentValue").cloned().unwrap_or(Value::Null);
        out.push(AcpConfigOption {
            id: id.to_string(),
            name,
            category,
            kind: kind.to_string(),
            current_value,
            values,
        });
    }
    Some(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectorLookupError {
    Missing,
    Ambiguous,
}

/// Find the unique select option matching `category`, falling back to matching `id`.
pub fn find_selector<'a>(
    state: &'a [AcpConfigOption],
    category: &str,
) -> Result<&'a AcpConfigOption, SelectorLookupError> {
    let selects: Vec<&AcpConfigOption> = state.iter().filter(|o| o.kind == "select").collect();
    let by_cat: Vec<&AcpConfigOption> = selects
        .iter()
        .copied()
        .filter(|o| o.category.as_deref() == Some(category))
        .collect();
    if by_cat.len() > 1 {
        return Err(SelectorLookupError::Ambiguous);
    }
    if let Some(&only) = by_cat.first() {
        return Ok(only);
    }
    let by_id: Vec<&AcpConfigOption> = selects
        .iter()
        .copied()
        .filter(|o| o.id == category)
        .collect();
    match by_id.len() {
        0 => Err(SelectorLookupError::Missing),
        1 => Ok(by_id[0]),
        _ => Err(SelectorLookupError::Ambiguous),
    }
}

/// Lowercase, trimmed, collapsing runs of whitespace and dots to `-`.
pub fn normalize_label(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut in_sep = false;
    for ch in value.trim().chars() {
        if ch.is_whitespace() || ch == '.' {
            if !in_sep {
                out.push('-');
                in_sep = true;
            }
        } else {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            in_sep = false;
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueMatchError {
    None,
    Ambiguous,
}

pub fn match_value<'a>(
    values: &'a [AcpSelectValue],
    wanted: &[&str],
) -> Result<&'a AcpSelectValue, ValueMatchError> {
    let exact: Vec<&AcpSelectValue> = values
        .iter()
        .filter(|v| wanted.contains(&v.value.as_str()))
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0]);
    }
    if exact.len() > 1 {
        return Err(ValueMatchError::Ambiguous);
    }
    let normalized: Vec<String> = wanted.iter().map(|w| normalize_label(w)).collect();
    let loose: Vec<&AcpSelectValue> = values
        .iter()
        .filter(|v| {
            let nv = normalize_label(&v.value);
            let nn = normalize_label(&v.name);
            normalized.iter().any(|w| w == &nv || w == &nn)
        })
        .collect();
    match loose.len() {
        0 => Err(ValueMatchError::None),
        1 => Ok(loose[0]),
        _ => Err(ValueMatchError::Ambiguous),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ModelFamily {
    Gemini,
    Claude,
    Other,
}

fn starts_with_prefix_boundary(segment_lower: &str, prefix: &str) -> bool {
    let Some(rest) = segment_lower.strip_prefix(prefix) else {
        return false;
    };
    rest.is_empty()
        || rest.starts_with('-')
        || rest.starts_with('.')
        || rest.starts_with('/')
        || rest.starts_with(char::is_whitespace)
}

fn starts_with_allowed_prefix(segment_lower: &str, prefix: &str) -> bool {
    let Some(rest) = segment_lower.strip_prefix(prefix) else {
        return false;
    };
    rest.starts_with('-') || rest.starts_with('.') || rest.starts_with(char::is_whitespace)
}

fn classify_model_family(raw: &str) -> Option<ModelFamily> {
    const NON_ALLOWED: &[&str] = &[
        "gpt", "o1", "o3", "o4", "grok", "deepseek", "qwen", "llama", "gemma", "mistral", "mixtral",
    ];
    let mut allowed: Option<ModelFamily> = None;
    for segment in raw.split('/').map(str::trim).filter(|s| !s.is_empty()) {
        let lower = segment.to_ascii_lowercase();
        if NON_ALLOWED
            .iter()
            .any(|p| starts_with_prefix_boundary(&lower, p))
        {
            return Some(ModelFamily::Other);
        }
        let hit = if starts_with_allowed_prefix(&lower, "gemini") {
            Some(ModelFamily::Gemini)
        } else if starts_with_allowed_prefix(&lower, "claude") {
            Some(ModelFamily::Claude)
        } else {
            None
        };
        if let Some(family) = hit {
            if let Some(prev) = allowed
                && prev != family
            {
                return Some(ModelFamily::Other);
            }
            allowed = Some(family);
        }
    }
    allowed
}

/// True when `value` identifies a Gemini or Claude model without contradiction.
pub fn is_allowed_model_value(value: &AcpSelectValue) -> bool {
    let vf = classify_model_family(&value.value);
    let nf = classify_model_family(&value.name);
    if matches!(vf, Some(ModelFamily::Other)) || matches!(nf, Some(ModelFamily::Other)) {
        return false;
    }
    if let (Some(a), Some(b)) = (vf, nf)
        && a != b
    {
        return false;
    }
    matches!(vf, Some(ModelFamily::Gemini | ModelFamily::Claude))
        || matches!(nf, Some(ModelFamily::Gemini | ModelFamily::Claude))
}

/// True when a requested bare model id starts with `gemini-`/`gemini.`/`claude-`/`claude.`.
pub fn is_requested_model_supported_family(requested: &str) -> bool {
    let lower = requested.to_ascii_lowercase();
    lower.starts_with("gemini-")
        || lower.starts_with("gemini.")
        || lower.starts_with("claude-")
        || lower.starts_with("claude.")
}

pub fn current_selection(selector: &AcpConfigOption) -> Option<&AcpSelectValue> {
    let cur = selector.current_value.as_str()?;
    let matches: Vec<&AcpSelectValue> = selector.values.iter().filter(|v| v.value == cur).collect();
    if matches.len() == 1 {
        Some(matches[0])
    } else {
        None
    }
}

pub fn effort_labels(effort: &str) -> Option<&'static [&'static str]> {
    match effort.trim().to_ascii_lowercase().as_str() {
        "minimal" => Some(&["minimal"]),
        "low" => Some(&["low"]),
        "medium" => Some(&["medium"]),
        "high" => Some(&["high"]),
        "xhigh" => Some(&["extra", "xhigh", "extra-high"]),
        "max" => Some(&["max"]),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelPhase {
    Initial,
    Pending,
    Selected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelProofError {
    NoSelector,
    AmbiguousSelector,
    UnknownCurrent,
    NotAllowedFamily,
    RequestedNotOffered,
    RequestedAmbiguous,
    NotRequested,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ModelProof<'a> {
    pub selector: &'a AcpConfigOption,
    pub target: Option<&'a AcpSelectValue>,
}

fn match_value_refs<'a>(
    values: &[&'a AcpSelectValue],
    wanted: &[&str],
) -> Result<&'a AcpSelectValue, ValueMatchError> {
    let exact: Vec<&'a AcpSelectValue> = values
        .iter()
        .copied()
        .filter(|v| wanted.contains(&v.value.as_str()))
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0]);
    }
    if exact.len() > 1 {
        return Err(ValueMatchError::Ambiguous);
    }
    let normalized: Vec<String> = wanted.iter().map(|w| normalize_label(w)).collect();
    let loose: Vec<&'a AcpSelectValue> = values
        .iter()
        .copied()
        .filter(|v| {
            let nv = normalize_label(&v.value);
            let nn = normalize_label(&v.name);
            normalized.iter().any(|w| w == &nv || w == &nn)
        })
        .collect();
    match loose.len() {
        0 => Err(ValueMatchError::None),
        1 => Ok(loose[0]),
        _ => Err(ValueMatchError::Ambiguous),
    }
}

/// Phase-aware Gemini/Claude model proof matching `proveModel` in `options.ts`.
pub fn prove_model<'a>(
    state: &'a [AcpConfigOption],
    phase: ModelPhase,
    requested: Option<&str>,
) -> Result<ModelProof<'a>, ModelProofError> {
    let selector = find_selector(state, "model").map_err(|e| match e {
        SelectorLookupError::Missing => ModelProofError::NoSelector,
        SelectorLookupError::Ambiguous => ModelProofError::AmbiguousSelector,
    })?;
    let current = current_selection(selector).ok_or(ModelProofError::UnknownCurrent)?;
    if phase == ModelPhase::Pending {
        return Ok(ModelProof {
            selector,
            target: None,
        });
    }
    let allowed_values: Vec<&'a AcpSelectValue> = selector
        .values
        .iter()
        .filter(|v| is_allowed_model_value(v))
        .collect();
    if phase == ModelPhase::Initial {
        let Some(req) = requested else {
            return if is_allowed_model_value(current) {
                Ok(ModelProof {
                    selector,
                    target: Some(current),
                })
            } else {
                Err(ModelProofError::NotAllowedFamily)
            };
        };
        let target = match_value_refs(&allowed_values, &[req]).map_err(|e| match e {
            ValueMatchError::None => ModelProofError::RequestedNotOffered,
            ValueMatchError::Ambiguous => ModelProofError::RequestedAmbiguous,
        })?;
        // Reject if another option shares the same wire value (ambiguous selection).
        if selector
            .values
            .iter()
            .filter(|v| v.value == target.value)
            .count()
            != 1
        {
            return Err(ModelProofError::RequestedAmbiguous);
        }
        return Ok(ModelProof {
            selector,
            target: Some(target),
        });
    }
    if !is_allowed_model_value(current) {
        return Err(ModelProofError::NotAllowedFamily);
    }
    if let Some(req) = requested {
        let matched =
            match_value_refs(&allowed_values, &[req]).map_err(|_| ModelProofError::NotRequested)?;
        if current.value != matched.value {
            return Err(ModelProofError::NotRequested);
        }
    }
    Ok(ModelProof {
        selector,
        target: Some(current),
    })
}
