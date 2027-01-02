//! Search admission, Memories relay, and Context-History/Notes disabled-relay parity (P14-48).
//!
//! Mirrors `src/server/search.ts`, `src/server/memories.ts`, `src/server/context-history.ts`,
//! `src/codex/context-compat.ts`, and `src/codex/quota-rejection.ts`.

use std::collections::HashSet;

use serde_json::{Value, json};

use crate::media_and_sidecar::images_artifacts::KeyScopeRule;

pub use super::context_owner::{
    CONTEXT_OWNER_MAX_BYTES, CONTEXT_OWNER_MAX_ENTRIES, CONTEXT_OWNER_TTL_MS,
    ContextOutboundEvidence, ContextOwnerKind, ContextOwnerObservation, ContextSessionOwner,
    ContextSessionOwnerStore, is_valid_context_id,
};
pub use super::context_toml::context_experimental_enabled;

pub const CONTEXT_BACKEND_PREFIX: &str = "/backend-api/codex";
pub const SEARCH_RESPONSE_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const SEARCH_UPSTREAM_TIMEOUT_MS: u64 = 200_000;
pub const MEMORIES_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const MEMORIES_DEFAULT_DEADLINE_MS: u64 = 120_000;
pub const CONTEXT_MAX_REQUEST_BYTES: usize = 16 * 1024 * 1024;
pub const CONTEXT_MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
pub const CONTEXT_RELAY_DEADLINE_MS: u64 = 35_000;
pub const NATIVE_RESERVE_MODEL: &str = "gpt-5.3-codex-spark";

const CONTEXT_ENDPOINTS: &[&str] = &[
    "alpha/history/v2/list_windows",
    "alpha/history/v2/list_items",
    "alpha/history/v2/read_item",
    "alpha/history/v2/search_contents",
    "alpha/notes/v2/thread_hint",
    "alpha/notes/v2/list_files_by_prefix",
    "alpha/notes/v2/read_file",
    "alpha/notes/v2/search_contents",
    "alpha/notes/v2/append_to_file",
    "alpha/notes/v2/write_file",
];

/// Exact 7-code `USAGE_LIMIT_CODES` set from `src/codex/quota-rejection.ts`.
const USAGE_LIMIT_CODES: &[&str] = &[
    "usage_limit_exceeded",
    "insufficient_quota",
    "credit_balance_exhausted",
    "organization_spend_limit_exceeded",
    "project_spend_limit_exceeded",
    "organization_usage_limit_exceeded",
    "usage_limit_reached",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayErrorResponse {
    pub status: u16,
    pub body: Value,
}

impl RelayErrorResponse {
    pub fn format(status: u16, error_type: &str, code: &str, message: &str) -> Self {
        Self {
            status,
            body: json!({
                "error": {
                    "message": message,
                    "type": error_type,
                    "code": code,
                }
            }),
        }
    }
}

/// Exact disabled-relay response matching `handleContextHistory` when the opt-in is off,
/// the endpoint is unknown, or the HTTP method is not `POST`.
pub fn disabled_context_relay_response() -> RelayErrorResponse {
    RelayErrorResponse::format(404, "not_found", "not_found", "Unknown context endpoint")
}

/// Rewrites `/backend-api/codex` prefix to `/v1`, matching `codexCompatibleUrl`.
pub fn rewrite_codex_compatible_pathname(pathname: &str) -> String {
    if pathname == CONTEXT_BACKEND_PREFIX {
        "/v1".to_string()
    } else if let Some(rest) = pathname.strip_prefix("/backend-api/codex/") {
        format!("/v1/{rest}")
    } else {
        pathname.to_string()
    }
}

/// Returns the relative endpoint when `pathname` is one of the 10 allowlisted context endpoints.
pub fn match_context_endpoint(pathname: &str) -> Option<&'static str> {
    let rewritten = rewrite_codex_compatible_pathname(pathname);
    let endpoint = rewritten.strip_prefix("/v1/")?;
    CONTEXT_ENDPOINTS.iter().copied().find(|e| *e == endpoint)
}

#[derive(Debug, Clone)]
pub struct ContextHistoryRequestCheck<'a> {
    pub method: &'a str,
    pub pathname: &'a str,
    pub relay_activated: bool,
    pub principal_id: Option<&'a str>,
    pub session_id: Option<&'a str>,
    pub root_header: Option<&'a str>,
    pub destination_url: &'a str,
    pub substitute_main_credential: bool,
    pub revalidated_principal_id: Option<&'a str>,
    pub relay_still_activated_before_dispatch: bool,
}

/// Evaluates context-history admission, opt-in gate, ownership, and pre-dispatch revalidation.
pub fn evaluate_context_history_admission(
    req: &ContextHistoryRequestCheck<'_>,
    store: &mut ContextSessionOwnerStore,
    now_ms: i64,
) -> Result<ContextSessionOwner, RelayErrorResponse> {
    if match_context_endpoint(req.pathname).is_none()
        || req.method != "POST"
        || !req.relay_activated
    {
        return Err(disabled_context_relay_response());
    }
    let Some(principal) = req.principal_id.filter(|p| !p.is_empty()) else {
        return Err(RelayErrorResponse::format(
            403,
            "context_principal_required",
            "permission_denied",
            "Context history requires an opencodex API key on the request; admission alone carries no caller identity",
        ));
    };
    let Some(session_id) = req.session_id.filter(|s| is_valid_context_id(s)) else {
        return Err(RelayErrorResponse::format(
            400,
            "invalid_request_error",
            "invalid_request_error",
            "context.session_id must be a bounded nonempty string",
        ));
    };
    if let Some(root) = req.root_header.map(str::trim).filter(|s| !s.is_empty())
        && root != session_id
    {
        return Err(RelayErrorResponse::format(
            409,
            "context_account_unavailable",
            "context_account_unavailable",
            "Context root does not match this request",
        ));
    }
    let Some(owner) = store.get(principal, session_id, req.destination_url, now_ms) else {
        return Err(RelayErrorResponse::format(
            409,
            "context_account_unavailable",
            "context_account_unavailable",
            "Context account ownership is unavailable; start a new session and preserve needed state before resetting context",
        ));
    };
    if owner.ambiguous || (owner.kind == ContextOwnerKind::Caller && req.substitute_main_credential)
    {
        return Err(RelayErrorResponse::format(
            409,
            "context_account_unavailable",
            "context_account_unavailable",
            "Context account ownership is unavailable; start a new session and preserve needed state before resetting context",
        ));
    }
    if req.revalidated_principal_id != Some(principal) {
        return Err(RelayErrorResponse::format(
            401,
            "authentication_error",
            "invalid_api_key",
            "opencodex API key changed during this request; retry with current credentials",
        ));
    }
    if !req.relay_still_activated_before_dispatch {
        return Err(disabled_context_relay_response());
    }
    Ok(owner)
}

#[derive(Debug, Clone)]
pub struct SearchAdmissionCheck<'a> {
    pub requested_model: Option<&'a str>,
    pub provider_name: &'a str,
    pub reserve_eligible: bool,
    pub key_scope: Option<&'a KeyScopeRule>,
    pub bearer_is_proxy_secret: bool,
    pub admission_from_bearer: bool,
}

/// Evaluates `/v1/alpha/search` admission rules matching `src/server/search.ts`.
pub fn evaluate_search_admission(
    check: &SearchAdmissionCheck<'_>,
) -> Result<(), RelayErrorResponse> {
    if !check.admission_from_bearer && check.bearer_is_proxy_secret {
        return Err(RelayErrorResponse::format(
            401,
            "authentication_error",
            "invalid_api_key",
            "proxy admission credential cannot be forwarded directly to upstream",
        ));
    }
    if check.reserve_eligible && check.requested_model == Some(NATIVE_RESERVE_MODEL) {
        return Err(RelayErrorResponse::format(
            400,
            "invalid_request_error",
            "invalid_request_error",
            "Luna Reserve compatibility is only available as a conversation model, not the standalone search relay. Choose another search model.",
        ));
    }
    if let Some(scope) = check.key_scope
        && !scope.allows(check.provider_name, check.requested_model)
    {
        return Err(RelayErrorResponse {
            status: 403,
            body: json!({
                "error": {
                    "type": "model_not_allowed_for_key",
                    "message": "API key is not allowed to use this search destination",
                    "model": check.requested_model.unwrap_or("(unnamed)"),
                }
            }),
        });
    }
    Ok(())
}

/// Evaluates `/v1/memories/trace_summarize` admission: local `"memories"` label grants no model access.
pub fn evaluate_memories_admission(
    provider_name: &str,
    key_scope: Option<&KeyScopeRule>,
    principal_before: Option<&str>,
    principal_revalidated: Option<&str>,
) -> Result<(), RelayErrorResponse> {
    if let Some(scope) = key_scope
        && !scope.allows(provider_name, None)
    {
        return Err(RelayErrorResponse {
            status: 403,
            body: json!({
                "error": {
                    "type": "model_not_allowed_for_key",
                    "message": "API key is not allowed to use memories relay",
                    "model": "(unnamed)",
                }
            }),
        });
    }
    if principal_before != principal_revalidated {
        return Err(RelayErrorResponse::format(
            401,
            "authentication_error",
            "invalid_api_key",
            "API key changed during this request; retry with current credentials",
        ));
    }
    Ok(())
}

fn json_has_duplicate_keys(text: &str) -> bool {
    fn skip_ws(b: &[u8], mut i: usize) -> usize {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
            i += 1;
        }
        i
    }
    fn scan_str(b: &[u8], start: usize) -> Option<(usize, String)> {
        if b.get(start) != Some(&b'"') {
            return None;
        }
        let mut i = start + 1;
        while i < b.len() {
            match b[i] {
                b'\\' => i += 2,
                b'"' => {
                    let s: String = serde_json::from_slice(&b[start..=i]).ok()?;
                    return Some((i + 1, s));
                }
                _ => i += 1,
            }
        }
        None
    }
    fn scan_val(b: &[u8], start: usize) -> Option<(usize, bool)> {
        let i = skip_ws(b, start);
        match *b.get(i)? {
            b'{' => {
                let mut cur = skip_ws(b, i + 1);
                if b.get(cur) == Some(&b'}') {
                    return Some((cur + 1, false));
                }
                let mut keys = HashSet::new();
                let mut dup = false;
                loop {
                    let (after_k, k) = scan_str(b, cur)?;
                    if !keys.insert(k) {
                        dup = true;
                    }
                    cur = skip_ws(b, after_k);
                    if b.get(cur) != Some(&b':') {
                        return None;
                    }
                    let (after_v, sub_dup) = scan_val(b, cur + 1)?;
                    dup |= sub_dup;
                    cur = skip_ws(b, after_v);
                    match *b.get(cur)? {
                        b'}' => return Some((cur + 1, dup)),
                        b',' => cur = skip_ws(b, cur + 1),
                        _ => return None,
                    }
                }
            }
            b'[' => {
                let mut cur = skip_ws(b, i + 1);
                if b.get(cur) == Some(&b']') {
                    return Some((cur + 1, false));
                }
                let mut dup = false;
                loop {
                    let (after_v, sub_dup) = scan_val(b, cur)?;
                    dup |= sub_dup;
                    cur = skip_ws(b, after_v);
                    match *b.get(cur)? {
                        b']' => return Some((cur + 1, dup)),
                        b',' => cur = skip_ws(b, cur + 1),
                        _ => return None,
                    }
                }
            }
            b'"' => scan_str(b, i).map(|(n, _)| (n, false)),
            _ => {
                let mut end = i;
                while end < b.len()
                    && !matches!(b[end], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n')
                {
                    end += 1;
                }
                Some((end, false))
            }
        }
    }
    let bytes = text.as_bytes();
    match scan_val(bytes, 0) {
        Some((next, dup)) => dup || skip_ws(bytes, next) != bytes.len(),
        None => true,
    }
}

fn exact_usage_limit_code(container: &serde_json::Map<String, Value>) -> bool {
    let has_code = container.contains_key("code");
    let has_type = container.contains_key("type");
    if !has_code && !has_type {
        return false;
    }
    let code = container.get("code");
    let ty = container.get("type");
    if (has_code && !code.is_some_and(Value::is_string))
        || (has_type && !ty.is_some_and(Value::is_string))
    {
        return false;
    }
    let code_str = code.and_then(Value::as_str);
    let type_str = ty.and_then(Value::as_str);
    if let (Some(c), Some(t)) = (code_str, type_str)
        && c != t
    {
        return false;
    }
    let Some(val) = code_str.or(type_str) else {
        return false;
    };
    USAGE_LIMIT_CODES.contains(&val)
}

/// Search 429 rule matching `codexUsageLimitNamed` in `src/codex/quota-rejection.ts`:
/// rejects duplicate JSON keys, root+error ambiguity, and disagreeing `code`/`type`.
pub fn search_429_should_cooldown_model_account(
    status: u16,
    oversized: bool,
    body_bytes: &[u8],
) -> bool {
    if status != 429 || oversized {
        return false;
    }
    let Ok(text) = std::str::from_utf8(body_bytes) else {
        return false;
    };
    if json_has_duplicate_keys(text) {
        return false;
    }
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    let has_root_disc = root.contains_key("code") || root.contains_key("type");
    if !root.contains_key("error") {
        return exact_usage_limit_code(&root);
    }
    if has_root_disc {
        return false;
    }
    let Some(Value::Object(nested)) = root.get("error") else {
        return false;
    };
    exact_usage_limit_code(nested)
}
