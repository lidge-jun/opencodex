use std::collections::HashSet;

use crate::route::{
    RefusalReason, RouteApiKeyEntry, RouteConfig, RouteDecision, RouteRefusal, RouteRefusalDetails,
    compaction::route_compaction_model_with_context,
    resolve::{RouteContext, route_model_with_context},
};

pub const MODEL_NOT_ALLOWED_FOR_KEY: &str = "model_not_allowed_for_key";
pub const KEY_BUDGET_EXCEEDED: &str = "key_budget_exceeded";
pub const KEY_BUDGET_USAGE_UNAVAILABLE: &str = "key_budget_usage_unavailable";
pub const UNNAMED_DESTINATION_MODEL: &str = "(unnamed)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetExclusion {
    pub budget_id: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub resets_at_ms: Option<i64>,
    pub unavailable: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AdmissionModelScope {
    pub all_of: Vec<AdmissionModelScope>,
    pub providers: Vec<String>,
    pub models: Vec<String>,
    pub excluded: Vec<BudgetExclusion>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiKeyAdmission {
    Configured { key_id: String },
    Environment,
    Loopback,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CallerPolicy {
    pub model_scope: Option<AdmissionModelScope>,
    pub allow_metered_combo_targets: bool,
    pub metered_requires_combo_opt_in: bool,
}

fn normalize(value: &str) -> String {
    value.trim().to_ascii_lowercase()
}

fn normalized_list(values: Option<&[String]>) -> Vec<String> {
    let Some(values) = values else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for value in values {
        let norm = normalize(value);
        if !norm.is_empty() && seen.insert(norm.clone()) {
            out.push(norm);
        }
    }
    out
}

pub fn xai_oauth_fast_logical_model(provider_name: &str, model_id: &str) -> Option<&'static str> {
    if provider_name == "xai" && model_id == "grok-4.7-build-fast" {
        Some("grok-4.7")
    } else {
        None
    }
}

fn xai_lane_logical_model(model_key: &str) -> Option<String> {
    if let Some((prefix, rest)) = model_key.split_once('/') {
        if prefix != "xai" {
            return None;
        }
        let logical = xai_oauth_fast_logical_model("xai", rest)?;
        return Some(format!("xai/{logical}"));
    }
    xai_oauth_fast_logical_model("xai", model_key).map(str::to_owned)
}

fn canonical_usage_provider_label(provider: &str) -> &str {
    match provider {
        "chatgpt" | "openai-multi" => "openai",
        _ => provider,
    }
}

fn is_codex_account_log_label(suffix: &str) -> bool {
    let bytes = suffix.as_bytes();
    bytes.len() == 7
        && bytes[0] == b'p'
        && bytes[1..]
            .iter()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn base_provider_label(provider: &str) -> &str {
    let canonical = canonical_usage_provider_label(provider);
    if canonical != provider {
        return canonical;
    }
    let Some(cut) = provider.rfind('-') else {
        return canonical;
    };
    if cut == 0 {
        return canonical;
    }
    if matches!(
        provider,
        "openai-main" | "chatgpt-main" | "openai-multi-main"
    ) {
        return canonical_usage_provider_label(&provider[..cut]);
    }
    let suffix = &provider[cut + 1..];
    if is_codex_account_log_label(suffix) {
        canonical_usage_provider_label(&provider[..cut])
    } else {
        provider
    }
}

fn budget_provider_key(provider: &str) -> String {
    let trimmed = provider.trim();
    let lower = trimmed.to_ascii_lowercase();
    let alias = canonical_usage_provider_label(&lower);
    if alias != lower {
        alias.to_owned()
    } else {
        base_provider_label(trimmed).to_owned()
    }
}

fn same_budget_provider(a: &str, b: &str) -> bool {
    budget_provider_key(a).eq_ignore_ascii_case(&budget_provider_key(b))
}

pub fn budget_covers_destination(
    exclusion: &BudgetExclusion,
    provider: &str,
    model: Option<&str>,
) -> bool {
    if let Some(budget_provider) = exclusion.provider.as_deref()
        && !same_budget_provider(budget_provider, provider)
    {
        return false;
    }
    let Some(budget_model) = exclusion.model.as_deref() else {
        return true;
    };
    let Some(model) = model else {
        return true;
    };
    let provider_key = budget_provider_key(provider).to_ascii_lowercase();
    let model_key = normalize(model);
    let wanted = normalize(budget_model);
    let matches_target = |candidate: &str| {
        candidate == model_key || candidate == format!("{provider_key}/{model_key}")
    };
    if matches_target(&wanted) {
        return true;
    }
    if provider_key == "xai"
        && let Some(logical) = xai_lane_logical_model(&wanted)
    {
        return matches_target(&logical);
    }
    false
}

fn exclusion_closes(
    exclusion: &BudgetExclusion,
    provider_name: &str,
    model_id: Option<&str>,
    now_ms: i64,
) -> bool {
    if let Some(resets_at) = exclusion.resets_at_ms
        && resets_at <= now_ms
    {
        return false;
    }
    if budget_covers_destination(exclusion, provider_name, model_id) {
        return true;
    }
    if let Some(model) = model_id
        && let Some(accounted) = xai_oauth_fast_logical_model(provider_name, model)
    {
        return budget_covers_destination(exclusion, provider_name, Some(accounted));
    }
    false
}

fn provider_allowed_by_scope(scope: &AdmissionModelScope, provider_name: &str) -> bool {
    scope.providers.is_empty()
        || scope
            .providers
            .iter()
            .any(|p| p == &normalize(provider_name))
}

fn unnamed_destination_allowed_by_scope(
    scope: &AdmissionModelScope,
    provider_name: &str,
    now_ms: i64,
) -> bool {
    provider_allowed_by_scope(scope, provider_name)
        && scope.models.is_empty()
        && !scope
            .excluded
            .iter()
            .any(|ex| exclusion_closes(ex, provider_name, None, now_ms))
        && scope
            .all_of
            .iter()
            .all(|part| unnamed_destination_allowed_by_scope(part, provider_name, now_ms))
}

pub fn admission_model_scope_of(
    entry: &RouteApiKeyEntry,
    excluded: Vec<BudgetExclusion>,
) -> Option<AdmissionModelScope> {
    let providers = normalized_list(entry.allowed_providers.as_deref());
    let models = normalized_list(entry.allowed_models.as_deref());
    if providers.is_empty() && models.is_empty() && excluded.is_empty() {
        return None;
    }
    Some(AdmissionModelScope {
        all_of: Vec::new(),
        providers,
        models,
        excluded,
    })
}

pub fn intersect_admission_model_scopes(
    a: Option<AdmissionModelScope>,
    b: Option<AdmissionModelScope>,
) -> Option<AdmissionModelScope> {
    match (a, b) {
        (Some(left), Some(right)) => Some(AdmissionModelScope {
            all_of: vec![left, right],
            providers: Vec::new(),
            models: Vec::new(),
            excluded: Vec::new(),
        }),
        (Some(left), None) => Some(left),
        (None, Some(right)) => Some(right),
        (None, None) => None,
    }
}

pub fn resolve_admission_model_scope(
    config: &RouteConfig,
    admission: Option<&ApiKeyAdmission>,
    caller_policy: Option<&CallerPolicy>,
    active_exclusions: &[BudgetExclusion],
) -> Option<AdmissionModelScope> {
    let entry_scope = match admission {
        Some(ApiKeyAdmission::Configured { key_id }) => config
            .api_keys
            .iter()
            .find(|k| k.id == *key_id)
            .and_then(|entry| {
                let exclusions = if caller_policy.is_some() {
                    Vec::new()
                } else {
                    active_exclusions.to_vec()
                };
                admission_model_scope_of(entry, exclusions)
            }),
        _ => None,
    };
    let caller_scope = caller_policy.and_then(|p| p.model_scope.clone());
    intersect_admission_model_scopes(entry_scope, caller_scope)
}

pub fn route_allowed_by_scope(
    scope: Option<&AdmissionModelScope>,
    provider_name: &str,
    model_id: &str,
    now_ms: i64,
) -> bool {
    let Some(scope) = scope else {
        return true;
    };
    if scope
        .all_of
        .iter()
        .any(|part| !route_allowed_by_scope(Some(part), provider_name, model_id, now_ms))
    {
        return false;
    }
    if !provider_allowed_by_scope(scope, provider_name) {
        return false;
    }
    if scope
        .excluded
        .iter()
        .any(|ex| exclusion_closes(ex, provider_name, Some(model_id), now_ms))
    {
        return false;
    }
    if scope.models.is_empty() {
        return true;
    }
    let model = normalize(model_id);
    let qualified = format!("{}/{model}", normalize(provider_name));
    scope.models.iter().any(|m| m == &model || m == &qualified)
}

pub fn destination_allowed_by_scope(
    scope: Option<&AdmissionModelScope>,
    provider_name: &str,
    model_id: Option<&str>,
    now_ms: i64,
) -> bool {
    let Some(scope) = scope else {
        return true;
    };
    match model_id {
        None => unnamed_destination_allowed_by_scope(scope, provider_name, now_ms),
        Some(model) => route_allowed_by_scope(Some(scope), provider_name, model, now_ms),
    }
}

fn without_budgets(scope: &AdmissionModelScope) -> AdmissionModelScope {
    AdmissionModelScope {
        all_of: scope.all_of.iter().map(without_budgets).collect(),
        providers: scope.providers.clone(),
        models: scope.models.clone(),
        excluded: Vec::new(),
    }
}

fn covering_budget_exclusions<'a>(
    scope: &'a AdmissionModelScope,
    provider_name: &str,
    model_id: Option<&str>,
    now_ms: i64,
) -> Vec<&'a BudgetExclusion> {
    let mut out = Vec::new();
    for part in &scope.all_of {
        out.extend(covering_budget_exclusions(
            part,
            provider_name,
            model_id,
            now_ms,
        ));
    }
    for ex in &scope.excluded {
        if exclusion_closes(ex, provider_name, model_id, now_ms) {
            out.push(ex);
        }
    }
    out
}

#[derive(Debug, Clone, Copy)]
struct BudgetClosing {
    resets_at_ms: Option<i64>,
    unavailable: bool,
}

fn budget_closing(
    scope: &AdmissionModelScope,
    provider_name: &str,
    model_id: Option<&str>,
    now_ms: i64,
) -> Option<BudgetClosing> {
    let stripped = without_budgets(scope);
    if !destination_allowed_by_scope(Some(&stripped), provider_name, model_id, now_ms) {
        return None;
    }
    let covering = covering_budget_exclusions(scope, provider_name, model_id, now_ms);
    if covering.is_empty() {
        return None;
    }
    let exhausted: Vec<&BudgetExclusion> =
        covering.into_iter().filter(|ex| !ex.unavailable).collect();
    if exhausted.is_empty() {
        return Some(BudgetClosing {
            resets_at_ms: None,
            unavailable: true,
        });
    }
    if exhausted.iter().any(|ex| ex.resets_at_ms.is_none()) {
        return Some(BudgetClosing {
            resets_at_ms: None,
            unavailable: false,
        });
    }
    let max_reset = exhausted.iter().filter_map(|ex| ex.resets_at_ms).max();
    Some(BudgetClosing {
        resets_at_ms: max_reset,
        unavailable: false,
    })
}

fn is_valid_client_model_segment(seg: &str) -> bool {
    let mut bytes = seg.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn client_facing_model_label(requested_model: Option<&str>) -> String {
    match requested_model {
        None => UNNAMED_DESTINATION_MODEL.to_owned(),
        Some(raw) => {
            if raw.len() <= 128 {
                let mut parts = raw.split('/');
                let mut count = 0usize;
                let mut valid = true;
                for seg in &mut parts {
                    count += 1;
                    if count > 4 || !is_valid_client_model_segment(seg) {
                        valid = false;
                        break;
                    }
                }
                if valid && count >= 1 {
                    return raw.to_owned();
                }
            }
            "the requested model".to_owned()
        }
    }
}

fn format_utc_iso_ms(epoch_ms: i64) -> String {
    let total_secs = epoch_ms.div_euclid(1000);
    let millis = epoch_ms.rem_euclid(1000);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn ceil_div_1000(ms: i64) -> i64 {
    let q = ms.div_euclid(1000);
    if ms.rem_euclid(1000) > 0 { q + 1 } else { q }
}

pub fn enforce_admission_scope(
    scope: Option<&AdmissionModelScope>,
    requested_model: Option<&str>,
    provider_name: &str,
    model_id: Option<&str>,
    now_ms: i64,
) -> Result<(), RouteRefusal> {
    let Some(scope) = scope else {
        return Ok(());
    };
    if destination_allowed_by_scope(Some(scope), provider_name, model_id, now_ms) {
        return Ok(());
    }
    let label = client_facing_model_label(requested_model);
    let closing = budget_closing(scope, provider_name, model_id, now_ms);
    let (reason, wire_code, message, resets_at_secs) = match closing {
        Some(BudgetClosing {
            unavailable: true, ..
        }) => (
            RefusalReason::KeyBudgetUsageUnavailable,
            Some(KEY_BUDGET_USAGE_UNAVAILABLE),
            format!(
                "API key budget usage is temporarily unavailable for model {label}; retry shortly"
            ),
            None,
        ),
        Some(BudgetClosing {
            resets_at_ms,
            unavailable: false,
        }) => {
            let resets_secs = resets_at_ms.map(ceil_div_1000);
            let msg = match resets_at_ms {
                Some(ms) => format!(
                    "API key budget exhausted for model {label} until {}",
                    format_utc_iso_ms(ms)
                ),
                None => format!("API key budget exhausted for model {label}"),
            };
            (
                RefusalReason::KeyBudgetExceeded,
                Some(KEY_BUDGET_EXCEEDED),
                msg,
                resets_secs,
            )
        }
        None => (
            RefusalReason::ModelNotAllowedForKey,
            None,
            format!("model {label} is not allowed for this API key"),
            None,
        ),
    };
    Err(
        RouteRefusal::simple(reason, 403, MODEL_NOT_ALLOWED_FOR_KEY, label, message)
            .with_wire_code(wire_code)
            .with_details(RouteRefusalDetails {
                resets_at_secs,
                denied_provider: Some(provider_name.to_owned()),
                denied_model: Some(model_id.unwrap_or(UNNAMED_DESTINATION_MODEL).to_owned()),
                policy_entry: None,
            }),
    )
}

pub fn resolve_scoped_model(
    config: &RouteConfig,
    model_id: &str,
    scope: Option<&AdmissionModelScope>,
    ctx: &RouteContext,
    now_ms: i64,
) -> Result<RouteDecision, RouteRefusal> {
    let decision = route_model_with_context(config, model_id, ctx)?;
    enforce_admission_scope(
        scope,
        Some(model_id),
        &decision.provider_id,
        Some(&decision.actual_model),
        now_ms,
    )?;
    Ok(decision)
}

pub fn resolve_scoped_compaction_model(
    config: &RouteConfig,
    model_id: &str,
    scope: Option<&AdmissionModelScope>,
    ctx: &RouteContext,
    now_ms: i64,
) -> Result<RouteDecision, RouteRefusal> {
    let decision = route_compaction_model_with_context(config, model_id, ctx)?;
    enforce_admission_scope(
        scope,
        Some(model_id),
        &decision.provider_id,
        Some(&decision.actual_model),
        now_ms,
    )?;
    Ok(decision)
}
