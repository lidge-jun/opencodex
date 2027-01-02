//! HTTP request validation, authorization, and route dispatch.

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body::Body;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::{CONTENT_TYPE, HOST, ORIGIN};
use hyper::{Method, Request, Response, StatusCode};
use tokio::sync::Semaphore;

use crate::config::MAX_REQUEST_BODY_BYTES;
use crate::dashboard::{
    handle_combos, handle_config, handle_models, handle_providers, handle_settings,
    handle_system_health,
};
use crate::errors::{AuthError, HostError, RequestBodyError, RouteError};
use crate::management::{
    RespBody, full_bytes_body, handle_healthz, handle_logs, handle_readyz, handle_system_memory,
    handle_usage, is_authorized, readyz_path,
};
use crate::peer_scope::RequestPeerSnapshot;
use crate::security::{is_json_content_type, is_loopback_host_header, is_loopback_origin_header};
use crate::state::{HostState, USAGE_READ_FLUSH_TIMEOUT};
use crate::turn::handle_post_responses;
use crate::turn_guard::apply_data_plane_cors_headers;

pub const REQUEST_BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);

pub async fn route_request(state: Arc<HostState>, req: Request<Incoming>) -> Response<RespBody> {
    let host_values: Vec<_> = req.headers().get_all(HOST).iter().collect();
    if host_values.len() != 1
        || !host_values[0]
            .to_str()
            .ok()
            .is_some_and(is_loopback_host_header)
    {
        return HostError::from(AuthError::ForbiddenHost).to_http_response(None);
    }
    let origin_values: Vec<_> = req.headers().get_all(ORIGIN).iter().collect();
    if origin_values.len() > 1
        || origin_values
            .iter()
            .any(|v| !v.to_str().ok().is_some_and(is_loopback_origin_header))
    {
        return HostError::from(AuthError::ForbiddenOrigin).to_http_response(None);
    }

    let method = req.method().clone();
    let uri = req.uri().clone();
    let path = uri.path();

    if path == "/api" || path.starts_with("/api/") {
        if !is_authorized(req.headers(), state.admin_token.expose_secret()) {
            return HostError::from(AuthError::Unauthorized).to_http_response(None);
        }
        let dashboard_read = matches!(
            path,
            "/api/system/health"
                | "/api/config"
                | "/api/providers"
                | "/api/models"
                | "/api/combos"
                | "/api/settings"
        );
        let local = req
            .extensions()
            .get::<RequestPeerSnapshot>()
            .is_some_and(|snapshot| snapshot.local);
        if dashboard_read && !local {
            return HostError::from(AuthError::ForbiddenPeer).to_http_response(None);
        }
        return match (method.clone(), path) {
            (Method::GET, "/api/system/health") => handle_system_health(&state),
            (Method::GET, "/api/system/memory") => handle_system_memory(&state),
            (Method::GET, "/api/config") => handle_config(&state),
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
            _ => HostError::from(RouteError::NotFound {
                method: method.as_str().to_owned(),
                path: path.to_owned(),
            })
            .to_http_response(None),
        };
    }

    if let Some(ready_path) = readyz_path(path) {
        if ready_path != "/readyz" || method != Method::GET {
            return HostError::from(RouteError::NotFound {
                method: method.as_str().to_owned(),
                path: path.to_owned(),
            })
            .to_http_response(None);
        }
        return handle_readyz(&state, req.headers());
    }

    match (method.clone(), path) {
        (Method::GET, "/healthz") => handle_healthz(&state, req.headers()),
        (Method::POST, "/v1/responses") => handle_data_plane_responses(state, req).await,
        (Method::OPTIONS, "/v1/responses") => handle_data_plane_preflight(&state),
        _ => HostError::from(RouteError::NotFound {
            method: method.as_str().to_owned(),
            path: path.to_owned(),
        })
        .to_http_response(None),
    }
}

fn handle_data_plane_preflight(state: &HostState) -> Response<RespBody> {
    let mut resp = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .body(full_bytes_body(Bytes::new()))
        .expect("valid preflight response");
    apply_data_plane_cors_headers(&mut resp, state.port());
    resp
}

pub async fn read_request_body(
    mut body: Incoming,
    budget: &Semaphore,
) -> Result<(Bytes, tokio::sync::SemaphorePermit<'_>), RequestBodyError> {
    let declared = body.size_hint().exact().unwrap_or(0);
    if declared > MAX_REQUEST_BODY_BYTES as u64 {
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
        if data.len() > MAX_REQUEST_BODY_BYTES - bytes.len() {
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
    let mut resp = if state.is_draining() {
        let req_id = state.next_request_id();
        HostError::from(RequestBodyError::Draining).to_http_response(Some(&req_id))
    } else if !has_single_json_content_type(req.headers()) {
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
    resp
}

fn has_single_json_content_type(headers: &hyper::HeaderMap) -> bool {
    let values: Vec<_> = headers.get_all(CONTENT_TYPE).iter().collect();
    values.len() == 1 && is_json_content_type(values[0].to_str().ok())
}
