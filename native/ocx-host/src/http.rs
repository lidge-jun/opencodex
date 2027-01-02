//! Contract-driven HTTP request dispatch enforcing the exact P13-13 precedence order:
//!
//! 1. Kernel-observed peer snapshot (captured by `listener.rs`, never from headers)
//! 2. `Authorization: AgentAssertion` refusal (400)
//! 3. Package-replacement guard (503 + `Retry-After: 5`) on `/healthz`, `/readyz`, `/v1/*`, Ollama
//! 4. `OPTIONS` preflight (404 on `/readyz`; CORS 403/204 on management vs data-plane)
//! 5. `/healthz` and strict `GET /readyz`
//! 6. `/v1/responses` WebSocket upgrade -> `426` (`upgrade_required`)
//! 7. Ollama 5 data-auth paths (`/api/{version,tags,show,chat,generate}` bypass management auth)
//! 8. Remaining `/api` & `/api/*`:
//!    **Auth (401) -> Origin (403) -> Body Size (413, incl. chunked >2 MiB) -> Sibling (409) -> Route Auth (403) -> Handler / 501 / 404**
//! 9. `/opencodex-session` (`GET` bootstrap / `POST` pairing exchange)
//! 10. Data-plane `/v1/responses` and fallback `404`

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body::Body;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::{
    ALLOW, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, HOST, HeaderMap,
    HeaderName, HeaderValue, ORIGIN, RETRY_AFTER, UPGRADE,
};
use hyper::{Method, Request, Response, StatusCode, Uri};
use serde_json::json;
use tokio::sync::Semaphore;

use crate::attestation;
use crate::auth::capability::{
    CAPABILITIES_PROOF_HEADER, CAPABILITY_BODY_LIMIT, DESKTOP_GUI_PAIR_PATH, GUI_PAIR_PATH,
    SYSTEM_CAPABILITIES_PATH, create_capabilities_proof, is_local_account_switch_path,
    verify_body_digest,
};
use crate::auth::origin::{
    apply_browser_security_headers, apply_data_plane_cors, apply_management_cors_headers,
    is_allowed_management_origin, is_allowed_request_origin, is_api_auth_required,
    is_loopback_hostname, parse_http_host, single_header_str,
};
use crate::auth::pairing::{
    ConsumePairingOutcome, CreatePairingError, GUI_PAIRING_EXCHANGE_BODY_LIMIT,
    parse_strict_pairing_body,
};
use crate::auth::peer::{peer_is_exact_loopback, trusted_loopback_for_ingress};
use crate::auth::principal::{
    AGENT_ASSERTION_UNSUPPORTED_CODE, AGENT_ASSERTION_UNSUPPORTED_MESSAGE, ManagementPrincipal,
    RouteAuthContext, authorize_principal_for_route, extract_management_credential,
    has_agent_assertion_authorization, is_data_plane_authorized,
};
use crate::auth::session::session_bootstrap_response;
use crate::auth::{RequestAdmission, resolve_request_admission};
use crate::config::MAX_REQUEST_BODY_BYTES;
use crate::dashboard::{handle_combos, handle_models, handle_providers, handle_settings};
use crate::errors::{AuthError, HostError, RequestBodyError, RouteError};
use crate::health::{
    handle_healthz, handle_package_replaced_response, handle_readyz, handle_system_memory,
    readyz_path,
};
use crate::management::{
    RespBody, VERSION, full_bytes_body, handle_logs, handle_usage, json_response,
    not_found_response, unported_route_response,
};
use crate::peer_scope::{RequestIngress, RequestPeerSnapshot};
use crate::router::{
    ManagementRouteTable, SIBLING_SKIP_MESSAGE, sibling_refuses_management_request,
};
use crate::security::is_json_content_type;
use crate::state::{HostState, USAGE_READ_FLUSH_TIMEOUT, unix_now_ms};
use crate::turn::handle_post_responses;
use crate::turn_guard::apply_data_plane_cors_headers;

pub const REQUEST_BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);
pub const MANAGEMENT_BODY_MAX_BYTES: usize = 2 * 1024 * 1024;
const SESSION_REMEMBER_PATH: &str = "/api/session/remember";
const SESSION_LOGOUT_PATH: &str = "/api/session/logout";

/// The 5 Ollama-compatible data-plane paths under `/api/*` that MUST bypass management auth.
pub fn ollama_route_method(path: &str) -> Option<Method> {
    match path {
        "/api/version" | "/api/tags" => Some(Method::GET),
        "/api/show" | "/api/chat" | "/api/generate" => Some(Method::POST),
        _ => None,
    }
}

pub fn is_ollama_native_path(path: &str) -> bool {
    ollama_route_method(path).is_some()
}

pub async fn handle_http_request(
    state: Arc<HostState>,
    req: Request<Incoming>,
) -> Response<RespBody> {
    // 1. Peer snapshot comes exclusively from `listener.rs` (kernel SocketAddr); fail closed if absent.
    let peer = req
        .extensions()
        .get::<RequestPeerSnapshot>()
        .copied()
        .unwrap_or(RequestPeerSnapshot {
            local: false,
            peer_ip: None,
            ingress: RequestIngress::Public,
        });
    let method = req.method().clone();
    let uri = req.uri().clone();
    let path = uri.path().to_owned();
    let req_headers = req.headers().clone();

    // 2. AgentAssertion refusal (`serve-options.ts:346`).
    if has_agent_assertion_authorization(&req_headers) {
        let mut resp = json_response(
            StatusCode::BAD_REQUEST,
            &json!({
                "error": {
                    "message": AGENT_ASSERTION_UNSUPPORTED_MESSAGE,
                    "type": "invalid_request_error",
                    "code": AGENT_ASSERTION_UNSUPPORTED_CODE,
                }
            }),
        );
        apply_data_plane_cors(&mut resp, &req_headers, &state.config, state.port());
        return resp;
    }

    let ready_decoded = readyz_path(&path);
    let is_ollama = is_ollama_native_path(&path);

    // 3. Package-replacement guard (503 + Retry-After: 5) on health/ready/data/Ollama paths.
    if !state.package_guard().status().is_ok()
        && (path == "/healthz" || ready_decoded.is_some() || path.starts_with("/v1/") || is_ollama)
    {
        let mut resp = handle_package_replaced_response(
            &state,
            &path,
            path == "/healthz",
            ready_decoded.is_some(),
            is_ollama,
            &req_headers,
        );
        apply_data_plane_cors(&mut resp, &req_headers, &state.config, state.port());
        return resp;
    }

    // 4. OPTIONS preflight (`serve-options.ts:424-439`).
    if method == Method::OPTIONS {
        return handle_options(&state, &peer, &path, ready_decoded, is_ollama, &req_headers);
    }

    // 5. `/healthz` and `/readyz` (before auth; loopback Host enforced when loopback-bound).
    if path == "/healthz" && method == Method::GET {
        if !has_valid_non_api_host(&req_headers, &state.config) {
            let mut resp = HostError::from(AuthError::ForbiddenHost).to_http_response(None);
            apply_browser_security_headers(&mut resp);
            return resp;
        }
        let mut resp = handle_healthz(&state, &req_headers);
        apply_browser_security_headers(&mut resp);
        return resp;
    }
    if let Some(ready_path) = ready_decoded {
        if !has_valid_non_api_host(&req_headers, &state.config) {
            let mut resp = HostError::from(AuthError::ForbiddenHost).to_http_response(None);
            apply_browser_security_headers(&mut resp);
            return resp;
        }
        let mut resp = if ready_path != "/readyz" || method != Method::GET {
            HostError::from(RouteError::NotFound {
                method: method.as_str().to_owned(),
                path,
            })
            .to_http_response(None)
        } else {
            handle_readyz(&state, &req_headers)
        };
        apply_browser_security_headers(&mut resp);
        return resp;
    }

    // 6. `/v1/responses` WebSocket upgrade -> 426 (`upgrade_required`) so Codex falls back to HTTP.
    if path == "/v1/responses" && is_websocket_upgrade(&req_headers) {
        return handle_responses_ws_upgrade(&state, &req_headers);
    }

    // 7. Ollama 5 data-auth paths bypass management auth!
    if let Some(expected_method) = ollama_route_method(&path) {
        return handle_ollama_data_route(&state, &method, expected_method, &path, &req_headers);
    }

    // 8. Remaining `/api` and `/api/*` management plane (strict order: 401 -> 403 -> 413 -> 409 -> handler/501/404).
    if path == "/api" || path.starts_with("/api/") {
        return handle_management_plane(state, req, peer, method, uri, path, req_headers).await;
    }

    // 9. `/opencodex-session` GUI session bootstrap (`GET`) & pairing redemption (`POST`).
    if path == "/opencodex-session" {
        return handle_opencodex_session(state, req, peer, method, req_headers).await;
    }

    // 10. Data-plane `/v1/responses` & fallback 404.
    if !has_valid_non_api_host(&req_headers, &state.config) {
        let mut resp = HostError::from(AuthError::ForbiddenHost).to_http_response(None);
        apply_browser_security_headers(&mut resp);
        return resp;
    }
    if !is_allowed_request_origin(&req_headers, &state.config) {
        let mut resp = HostError::from(AuthError::ForbiddenOrigin).to_http_response(None);
        apply_browser_security_headers(&mut resp);
        return resp;
    }

    match (method.clone(), path.as_str()) {
        (Method::POST, "/v1/responses") => handle_data_plane_responses(state, req).await,
        _ => {
            let mut resp = HostError::from(RouteError::NotFound {
                method: method.as_str().to_owned(),
                path,
            })
            .to_http_response(None);
            apply_browser_security_headers(&mut resp);
            resp
        }
    }
}

fn has_valid_non_api_host(headers: &HeaderMap, config: &crate::config::HostConfig) -> bool {
    let Ok(Some(host)) = single_header_str(headers, HOST.as_str()) else {
        return false;
    };
    let Some((hostname, _)) = parse_http_host(host) else {
        return false;
    };
    if is_api_auth_required(config) {
        true
    } else {
        is_loopback_hostname(&hostname)
    }
}

fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    headers.get_all(UPGRADE).iter().any(|v| {
        v.to_str()
            .ok()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("websocket"))
    })
}

fn handle_options(
    state: &HostState,
    peer: &RequestPeerSnapshot,
    path: &str,
    ready_decoded: Option<&'static str>,
    is_ollama: bool,
    req_headers: &HeaderMap,
) -> Response<RespBody> {
    if ready_decoded.is_some() {
        let mut resp = not_found_response("OPTIONS", path);
        apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
        return resp;
    }
    let management_preflight = path.starts_with("/api/") && !is_ollama;
    let allowed = if management_preflight {
        is_allowed_management_origin(peer, req_headers, &state.config, state.proxy_declaration())
    } else {
        is_allowed_request_origin(req_headers, &state.config)
    };
    if !allowed {
        let mut resp = Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(full_bytes_body(Bytes::new()))
            .expect("valid forbidden preflight");
        apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
        return resp;
    }
    let mut resp = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .body(full_bytes_body(Bytes::new()))
        .expect("valid preflight response");
    if management_preflight {
        apply_management_cors_headers(
            &mut resp,
            req_headers,
            peer,
            &state.config,
            state.proxy_declaration(),
            state.port(),
        );
    } else {
        if path == "/v1/responses" {
            apply_data_plane_cors_headers(&mut resp, state.port());
        }
        apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
    }
    resp
}

fn handle_responses_ws_upgrade(state: &HostState, req_headers: &HeaderMap) -> Response<RespBody> {
    let mut resp = if state.is_draining() {
        let req_id = state.next_request_id();
        HostError::from(RequestBodyError::Draining).to_http_response(Some(&req_id))
    } else if !is_data_plane_authorized(req_headers, &state.config, false) {
        json_response(
            StatusCode::UNAUTHORIZED,
            &json!({
                "error": {
                    "type": "authentication_error",
                    "code": "authentication_error",
                    "message": "opencodex API key required",
                }
            }),
        )
    } else if !is_allowed_request_origin(req_headers, &state.config) {
        json_response(
            StatusCode::FORBIDDEN,
            &json!({
                "error": {
                    "type": "origin_rejected",
                    "code": "origin_rejected",
                    "message": "WebSocket upgrade blocked: non-local Origin",
                }
            }),
        )
    } else {
        json_response(
            StatusCode::UPGRADE_REQUIRED,
            &json!({
                "error": {
                    "type": "upgrade_required",
                    "code": "upgrade_required",
                    "message": "Responses WebSocket transport is disabled; use HTTP",
                }
            }),
        )
    };
    apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
    resp
}

fn handle_ollama_data_route(
    state: &HostState,
    method: &Method,
    expected_method: Method,
    path: &str,
    req_headers: &HeaderMap,
) -> Response<RespBody> {
    if *method != expected_method {
        let mut resp = json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            &json!({ "error": format!("method {} not allowed", method.as_str()) }),
        );
        if let Ok(allow) = HeaderValue::from_str(expected_method.as_str()) {
            resp.headers_mut().insert(ALLOW, allow);
        }
        apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
        return resp;
    }
    if state.is_draining() && matches!(path, "/api/chat" | "/api/generate") {
        let mut resp = json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({ "error": "Server is shutting down" }),
        );
        apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
        return resp;
    }
    let allow_x_api_key = matches!(path, "/api/version" | "/api/tags" | "/api/show");
    if !is_data_plane_authorized(req_headers, &state.config, allow_x_api_key) {
        let mut resp = json_response(
            StatusCode::UNAUTHORIZED,
            &json!({ "error": "opencodex API key required" }),
        );
        apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
        return resp;
    }
    if !is_allowed_request_origin(req_headers, &state.config) {
        let mut resp = json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "cross-origin data-plane request blocked" }),
        );
        apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
        return resp;
    }
    let mut resp = if path == "/api/version" {
        json_response(StatusCode::OK, &json!({ "version": VERSION }))
    } else {
        unported_route_response(method.as_str(), path)
    };
    apply_data_plane_cors(&mut resp, req_headers, &state.config, state.port());
    resp
}

#[allow(clippy::too_many_arguments)]
async fn handle_management_plane(
    state: Arc<HostState>,
    req: Request<Incoming>,
    peer: RequestPeerSnapshot,
    method: Method,
    uri: Uri,
    path: String,
    req_headers: HeaderMap,
) -> Response<RespBody> {
    let now_ms = unix_now_ms();

    // STEP A: Auth (401) FIRST — resolved at most once per request!
    let Some(admission) = resolve_request_admission(
        state.auth_runtime(),
        &method,
        &uri,
        &req_headers,
        &peer,
        &state.config,
        state.proxy_declaration(),
        &state.home_dir,
        state.admin_token.expose_secret(),
        state.attestation_secret(),
        std::process::id(),
        state.port(),
        now_ms,
    ) else {
        let resp = HostError::from(AuthError::Unauthorized).to_http_response(None);
        return with_mgmt_cors(resp, &req_headers, &peer, &state);
    };

    let mut resp = handle_management_plane_admitted(
        Arc::clone(&state),
        req,
        peer,
        method,
        uri,
        &path,
        &req_headers,
        &admission,
        now_ms,
    )
    .await;

    // Local-read capability responses carry the signed attestation proof over the request nonce
    // (and `x-opencodex-capabilities-proof` over status + body bytes for `/api/system/capabilities`).
    if admission.principal == ManagementPrincipal::LocalReadCapability
        && let (Some(secret), Some(nonce)) = (
            state.attestation_secret(),
            admission.local_read_nonce.as_deref(),
        )
        && let Some(proof) = attestation::proof(secret, nonce, std::process::id(), state.port())
        && let Ok(val) = HeaderValue::from_str(&proof)
    {
        if path == SYSTEM_CAPABILITIES_PATH {
            let (mut parts, body) = resp.into_parts();
            let bytes = body
                .collect()
                .await
                .map(|c| c.to_bytes())
                .unwrap_or_default();
            parts.headers.insert(attestation::PROOF_HEADER, val);
            if let Some(cap_proof) = create_capabilities_proof(
                secret,
                nonce,
                std::process::id(),
                state.port(),
                parts.status.as_u16(),
                &bytes,
            ) && let Ok(cap_val) = HeaderValue::from_str(&cap_proof)
            {
                parts
                    .headers
                    .insert(HeaderName::from_static(CAPABILITIES_PROOF_HEADER), cap_val);
            }
            resp = Response::from_parts(parts, full_bytes_body(bytes));
        } else {
            resp.headers_mut().insert(attestation::PROOF_HEADER, val);
        }
    }

    with_mgmt_cors(resp, &req_headers, &peer, &state)
}

#[allow(clippy::too_many_arguments)]
async fn handle_management_plane_admitted(
    state: Arc<HostState>,
    req: Request<Incoming>,
    peer: RequestPeerSnapshot,
    method: Method,
    uri: Uri,
    path: &str,
    req_headers: &HeaderMap,
    admission: &RequestAdmission,
    now_ms: i64,
) -> Response<RespBody> {
    // STEP B: Origin (403) BEFORE Body Size (413).
    if !is_allowed_management_origin(&peer, req_headers, &state.config, state.proxy_declaration()) {
        let body = if path == SESSION_REMEMBER_PATH {
            json!({
                "error": "cross-origin request blocked",
                "code": "remember_requires_direct_origin",
            })
        } else {
            json!({ "error": "cross-origin request blocked" })
        };
        return json_response(StatusCode::FORBIDDEN, &body);
    }

    // Account-switch capability body checks (`management-api.ts:75-90`).
    if admission.principal == ManagementPrincipal::LocalAccountSwitchCapability {
        if method != Method::PUT || !is_local_account_switch_path(path) || uri.query().is_some() {
            return json_response(
                StatusCode::FORBIDDEN,
                &json!({ "error": "account switch capability scope mismatch" }),
            );
        }
        if req_headers.contains_key(CONTENT_ENCODING) {
            return json_response(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                &json!({ "error": "content encoding is not supported" }),
            );
        }
    }

    // STEP C: Body Size (413, including chunked 3 MiB!) BEFORE Sibling Conflict (409) BEFORE Handler!
    let _body_bytes = if matches!(method, Method::POST | Method::PUT | Method::PATCH) {
        let cap_limit = match admission.principal {
            ManagementPrincipal::LocalAccountSwitchCapability
            | ManagementPrincipal::LocalDesktopSnapshotCapability => CAPABILITY_BODY_LIMIT,
            _ => MANAGEMENT_BODY_MAX_BYTES,
        };
        if declared_exceeds(req_headers, cap_limit) {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &json!({ "error": "request body too large" }),
            );
        }
        let read_res = tokio::time::timeout(
            REQUEST_BODY_READ_TIMEOUT,
            read_bounded_body(req.into_body(), &state.request_bytes, cap_limit),
        )
        .await;
        let bytes = match read_res {
            Ok(Ok((b, _permit))) => b,
            Ok(Err(RequestBodyError::TooLarge)) => {
                return json_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    &json!({ "error": "request body too large" }),
                );
            }
            Ok(Err(err)) => return HostError::from(err).to_http_response(None),
            Err(_) => {
                return HostError::from(RequestBodyError::ReadTimeout).to_http_response(None);
            }
        };
        if let Some(expected_digest) = admission.verified_body_digest.as_deref()
            && !verify_body_digest(expected_digest, &bytes)
        {
            return json_response(
                StatusCode::FORBIDDEN,
                &json!({ "error": "capability body digest mismatch" }),
            );
        }
        Some(bytes)
    } else {
        None
    };

    // STEP D: Sibling Conflict (409) BEFORE Handler / 501.
    if sibling_refuses_management_request(state.is_sibling(), &method, path) {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "error": SIBLING_SKIP_MESSAGE,
                "code": "sibling_instance",
            }),
        );
    }

    // Special GUI pairing grant endpoints (`serve-options.ts:730-752`).
    if path == GUI_PAIR_PATH || path == DESKTOP_GUI_PAIR_PATH {
        return handle_gui_pair_grant_route(
            &state,
            &method,
            path,
            req_headers,
            &peer,
            admission,
            now_ms,
        );
    }

    // STEP E: Peer scope for dashboard reads (`r1_06`) + Contract route auth class enforcement.
    let dashboard_read = matches!(
        path,
        "/api/system/health"
            | "/api/config"
            | "/api/providers"
            | "/api/models"
            | "/api/combos"
            | "/api/settings"
    );
    if dashboard_read && !peer.local {
        return HostError::from(AuthError::ForbiddenPeer).to_http_response(None);
    }

    let matched_contract = ManagementRouteTable::global().match_route(&method, path);
    let trusted_loopback = trusted_loopback_for_ingress(
        &peer,
        &state.config.hostname,
        state.proxy_declaration(),
        req_headers,
    );
    if let Some(auth_class) = crate::mgmt_routes::route_auth_class(&method, path, matched_contract)
    {
        let auth_ctx = RouteAuthContext {
            principal: admission.principal,
            gui_issuance: admission.gui_issuance,
            local_peer: peer.local,
            trusted_loopback,
            desktop_authorized: admission.desktop_authorized,
            has_origin_header: req_headers.contains_key(ORIGIN),
        };
        if let Err(reason) = authorize_principal_for_route(auth_class, auth_ctx) {
            return json_response(StatusCode::FORBIDDEN, &json!({ "error": reason }));
        }
    }

    // STEP F: Handler dispatch -> Batch 1 / Existing Ported / 501 / 404.
    let mgmt_ctx = crate::mgmt_routes::MgmtRouteContext {
        state: &state,
        method: &method,
        uri: &uri,
        path,
        headers: req_headers,
        peer,
        admission,
        trusted_loopback,
    };
    if let Some(resp) = crate::mgmt_routes::try_dispatch(&mgmt_ctx).await {
        return resp;
    }

    match (method.clone(), path) {
        (Method::GET, "/api/system/memory") => handle_system_memory(&state),
        (Method::GET, "/api/providers") => handle_providers(&state),
        (Method::GET, "/api/models") => handle_models(&state),
        (Method::GET, "/api/combos") => handle_combos(&state),
        (Method::GET, "/api/settings") => handle_settings(&state),
        (Method::GET, "/api/logs") => {
            let _ = state
                .flush_usage_log_bounded(USAGE_READ_FLUSH_TIMEOUT)
                .await;
            handle_logs(&state)
        }
        (Method::GET, "/api/usage") => {
            let _ = state
                .flush_usage_log_bounded(USAGE_READ_FLUSH_TIMEOUT)
                .await;
            handle_usage(&state, &uri)
        }
        (Method::POST, SESSION_LOGOUT_PATH) => {
            handle_session_logout(&state, req_headers, admission)
        }
        _ if matched_contract.is_some() => unported_route_response(method.as_str(), path),
        _ => HostError::from(RouteError::NotFound {
            method: method.as_str().to_owned(),
            path: path.to_owned(),
        })
        .to_http_response(None),
    }
}

fn handle_gui_pair_grant_route(
    state: &HostState,
    method: &Method,
    path: &str,
    headers: &HeaderMap,
    peer: &RequestPeerSnapshot,
    admission: &RequestAdmission,
    now_ms: i64,
) -> Response<RespBody> {
    if path == DESKTOP_GUI_PAIR_PATH {
        let trusted = trusted_loopback_for_ingress(
            peer,
            &state.config.hostname,
            state.proxy_declaration(),
            headers,
        );
        if !trusted || !peer_is_exact_loopback(peer) {
            return json_response(
                StatusCode::FORBIDDEN,
                &json!({ "error": "desktop_authorization_required" }),
            );
        }
    }
    if *method != Method::POST || admission.principal != ManagementPrincipal::GuiPairCapability {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "GUI pairing capability required" }),
        );
    }
    match state.auth_runtime().pairing.deliver_grant(
        path,
        headers,
        peer,
        &state.config,
        state.port(),
        &state.home_dir,
        now_ms,
    ) {
        Ok(grant) => json_response(StatusCode::CREATED, &grant),
        Err(CreatePairingError::RateLimited) => {
            let mut resp = json_response(
                StatusCode::TOO_MANY_REQUESTS,
                &json!({ "error": "GUI pairing grant refused" }),
            );
            resp.headers_mut()
                .insert(RETRY_AFTER, HeaderValue::from_static("60"));
            resp
        }
        Err(CreatePairingError::IntentRequired) => json_response(
            StatusCode::FORBIDDEN,
            &json!({
                "error": "GUI pairing grant refused",
                "code": "local_pairing_intent_required",
            }),
        ),
        Err(CreatePairingError::OriginNotAllowed | CreatePairingError::Internal) => json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "GUI pairing grant refused" }),
        ),
    }
}

fn handle_session_logout(
    state: &HostState,
    headers: &HeaderMap,
    admission: &RequestAdmission,
) -> Response<RespBody> {
    if admission.principal != ManagementPrincipal::GuiSession {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "GUI session required" }),
        );
    }
    let Some(cred) = extract_management_credential(headers) else {
        return json_response(
            StatusCode::UNAUTHORIZED,
            &json!({ "error": "GUI session not found" }),
        );
    };
    if !state.auth_runtime().sessions.revoke(&cred) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            &json!({ "error": "GUI session not found" }),
        );
    }
    json_response(StatusCode::OK, &json!({ "ok": true }))
}

fn with_mgmt_cors(
    mut resp: Response<RespBody>,
    req_headers: &HeaderMap,
    peer: &RequestPeerSnapshot,
    state: &HostState,
) -> Response<RespBody> {
    apply_management_cors_headers(
        &mut resp,
        req_headers,
        peer,
        &state.config,
        state.proxy_declaration(),
        state.port(),
    );
    resp
}

fn declared_exceeds(headers: &HeaderMap, limit: usize) -> bool {
    headers.get(CONTENT_LENGTH).is_some_and(|cl| {
        cl.to_str()
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .is_none_or(|n| n > limit as u64)
    })
}

async fn handle_opencodex_session(
    state: Arc<HostState>,
    req: Request<Incoming>,
    peer: RequestPeerSnapshot,
    method: Method,
    req_headers: HeaderMap,
) -> Response<RespBody> {
    let now_ms = unix_now_ms();
    if method == Method::GET {
        let resp = match state.auth_runtime().sessions.issue_session(
            &method,
            &req_headers,
            &peer,
            &state.config,
            state.proxy_declaration(),
            &state.home_dir,
            state.admin_token.expose_secret(),
            now_ms,
        ) {
            Some(boot) => session_bootstrap_response(&boot),
            None => Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .header(CACHE_CONTROL, "no-store")
                .body(full_bytes_body(Bytes::new()))
                .expect("valid 401 session response"),
        };
        return with_mgmt_cors(resp, &req_headers, &peer, &state);
    }

    if method == Method::POST {
        let resp =
            handle_opencodex_session_post(&state, req, &peer, &method, &req_headers, now_ms).await;
        return with_mgmt_cors(resp, &req_headers, &peer, &state);
    }

    let mut resp = not_found_response(method.as_str(), "/opencodex-session");
    apply_data_plane_cors(&mut resp, &req_headers, &state.config, state.port());
    resp
}

async fn handle_opencodex_session_post(
    state: &HostState,
    req: Request<Incoming>,
    peer: &RequestPeerSnapshot,
    method: &Method,
    req_headers: &HeaderMap,
    now_ms: i64,
) -> Response<RespBody> {
    if declared_exceeds(req_headers, GUI_PAIRING_EXCHANGE_BODY_LIMIT) {
        return json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            &json!({ "error": "pairing exchange body too large" }),
        );
    }
    let body = match tokio::time::timeout(
        REQUEST_BODY_READ_TIMEOUT,
        read_bounded_body(
            req.into_body(),
            &state.request_bytes,
            GUI_PAIRING_EXCHANGE_BODY_LIMIT,
        ),
    )
    .await
    {
        Ok(Ok((b, _permit))) => b,
        Ok(Err(RequestBodyError::TooLarge)) => {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &json!({ "error": "pairing exchange body too large" }),
            );
        }
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "invalid pairing exchange body" }),
            );
        }
    };
    let Some(grant) = parse_strict_pairing_body(&body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid pairing exchange body" }),
        );
    };
    match state.auth_runtime().pairing.consume_grant(
        method,
        req_headers,
        &grant,
        peer,
        &state.config,
        state.proxy_declaration(),
        state.port(),
        &state.auth_runtime().sessions,
        now_ms,
    ) {
        ConsumePairingOutcome::Session(boot) => session_bootstrap_response(&boot),
        ConsumePairingOutcome::RateLimited(refusal) => {
            let mut r = json_response(
                StatusCode::TOO_MANY_REQUESTS,
                &json!({ "error": "pairing exchange refused" }),
            );
            if let Ok(v) = HeaderValue::from_str(&refusal.retry_after_seconds.to_string()) {
                r.headers_mut().insert(RETRY_AFTER, v);
            }
            r
        }
        ConsumePairingOutcome::Unauthorized => Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .header(CACHE_CONTROL, "no-store")
            .body(full_bytes_body(Bytes::new()))
            .expect("valid 401 pairing response"),
    }
}

pub async fn read_request_body(
    body: Incoming,
    budget: &Semaphore,
) -> Result<(Bytes, tokio::sync::SemaphorePermit<'_>), RequestBodyError> {
    read_bounded_body(body, budget, MAX_REQUEST_BODY_BYTES).await
}

pub async fn read_bounded_body(
    mut body: Incoming,
    budget: &Semaphore,
    max_bytes: usize,
) -> Result<(Bytes, tokio::sync::SemaphorePermit<'_>), RequestBodyError> {
    let declared = body.size_hint().exact().unwrap_or(0);
    if declared > max_bytes as u64 {
        return Err(RequestBodyError::TooLarge);
    }
    let reserve = |bytes| {
        budget
            .try_acquire_many(bytes)
            .map_err(|_| RequestBodyError::CapacityExhausted)
    };
    let mut permit = reserve(declared as u32)?;
    let mut bytes = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| RequestBodyError::ReadFailed)?;
        let Some(data) = frame.data_ref() else {
            continue;
        };
        if data.len() > max_bytes - bytes.len() {
            return Err(RequestBodyError::TooLarge);
        }
        let size = bytes.len() + data.len();
        if size > permit.num_permits() {
            permit.merge(reserve((size - permit.num_permits()) as u32)?);
        }
        bytes.extend_from_slice(data);
    }
    Ok((Bytes::from(bytes), permit))
}

async fn handle_data_plane_responses(
    state: Arc<HostState>,
    req: Request<Incoming>,
) -> Response<RespBody> {
    let port = state.port();
    let req_headers = req.headers().clone();
    let mut resp = if state.is_draining() {
        let req_id = state.next_request_id();
        HostError::from(RequestBodyError::Draining).to_http_response(Some(&req_id))
    } else if !is_data_plane_authorized(&req_headers, &state.config, false) {
        json_response(
            StatusCode::UNAUTHORIZED,
            &json!({
                "error": {
                    "type": "authentication_error",
                    "code": "authentication_error",
                    "message": "opencodex API key required",
                }
            }),
        )
    } else if !has_single_json_content_type(&req_headers) {
        let req_id = state.next_request_id();
        HostError::from(RequestBodyError::UnsupportedMediaType).to_http_response(Some(&req_id))
    } else {
        let read = read_request_body(req.into_body(), &state.request_bytes);
        match tokio::time::timeout(REQUEST_BODY_READ_TIMEOUT, read).await {
            Ok(Ok((body, _permit))) => handle_post_responses(Arc::clone(&state), body).await,
            Ok(Err(err)) => {
                let req_id = state.next_request_id();
                HostError::from(err).to_http_response(Some(&req_id))
            }
            Err(_) => {
                let req_id = state.next_request_id();
                HostError::from(RequestBodyError::ReadTimeout).to_http_response(Some(&req_id))
            }
        }
    };
    apply_data_plane_cors_headers(&mut resp, port);
    apply_data_plane_cors(&mut resp, &req_headers, &state.config, port);
    resp
}

fn has_single_json_content_type(headers: &HeaderMap) -> bool {
    let values: Vec<_> = headers.get_all(CONTENT_TYPE).iter().collect();
    values.len() == 1 && is_json_content_type(values[0].to_str().ok())
}
