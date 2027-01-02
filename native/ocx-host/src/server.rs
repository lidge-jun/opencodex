use std::convert::Infallible;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use http_body::Body;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::{CONTENT_TYPE, HOST, ORIGIN};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::TcpListener;
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::config::MAX_REQUEST_BODY_BYTES;
use crate::dashboard::{
    handle_combos, handle_config, handle_models, handle_providers, handle_settings,
    handle_system_health,
};
use crate::management::{
    RespBody, error_json_response, handle_healthz, handle_logs, handle_readyz,
    handle_system_memory, handle_usage, is_authorized, not_found_response, readyz_path,
    unauthorized_response,
};
use crate::peer_scope::{RequestPeerSnapshot, is_local_client};
use crate::security::{
    is_json_content_type, is_loopback_host_header, is_loopback_origin_header,
    resolve_loopback_bind_ip,
};
use crate::state::{HostState, USAGE_READ_FLUSH_TIMEOUT, USAGE_SHUTDOWN_FLUSH_TIMEOUT};
use crate::turn::handle_post_responses;
use crate::turn_guard::{apply_data_plane_cors_headers, error_with_request_id};

const MAX_CONCURRENT_CONNECTIONS: usize = 256;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_BODY_READ_TIMEOUT: Duration = Duration::from_secs(30);
const DRAIN_TIMEOUT: Duration = Duration::from_secs(10);
const CONN_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);

#[derive(Default)]
struct ConnectionTracker {
    active: AtomicUsize,
    idle_notify: Notify,
}

impl ConnectionTracker {
    fn enter(self: &Arc<Self>) -> ConnectionGuard {
        self.active.fetch_add(1, Ordering::AcqRel);
        ConnectionGuard {
            tracker: Arc::clone(self),
        }
    }

    async fn wait_all_closed(&self) {
        loop {
            let notified = self.idle_notify.notified();
            if self.active.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }
}

struct ConnectionGuard {
    tracker: Arc<ConnectionTracker>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        if self.tracker.active.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.tracker.idle_notify.notify_waiters();
        }
    }
}

pub struct RunningServer {
    pub addr: SocketAddr,
    pub state: Arc<HostState>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

impl RunningServer {
    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub fn base_url(&self) -> String {
        if self.addr.ip().is_ipv6() {
            format!("http://[{}]:{}", self.addr.ip(), self.addr.port())
        } else {
            format!("http://{}:{}", self.addr.ip(), self.addr.port())
        }
    }

    pub fn begin_shutdown(&mut self) {
        self.state.start_draining();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }

    pub async fn shutdown(mut self) {
        self.begin_shutdown();
        let _ = self.task.await;
    }
}

pub async fn start_server(
    state: Arc<HostState>,
    bind_host: &str,
    port: u16,
) -> io::Result<RunningServer> {
    state.config.validate()?;
    let bind_ip = resolve_loopback_bind_ip(bind_host)?;
    // One host per home: refuse before binding or publishing anything.
    state.acquire_home_lock()?;
    // Released on a failed bind, and also if this future is dropped mid-bind.
    let mut home_lock = HomeLockRelease(Some(Arc::clone(&state)));
    let listener = TcpListener::bind((bind_ip, port)).await?;
    let addr = listener.local_addr()?;
    home_lock.0 = None; // the serve loop owns the lock from here
    state.set_port(addr.port());
    // Publish only now that this process owns the listener (CodeRabbit r1 #7).
    state.publish_attestation_secret();

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let serve = serve_loop(listener, Arc::clone(&state), shutdown_rx);
    #[expect(
        clippy::disallowed_methods,
        reason = "RunningServer joins the listener on shutdown"
    )]
    let task = tokio::spawn(serve);

    Ok(RunningServer {
        addr,
        state,
        shutdown_tx: Some(shutdown_tx),
        task,
    })
}

/// Releases the home lock when dropped while still armed.
struct HomeLockRelease(Option<Arc<HostState>>);

impl Drop for HomeLockRelease {
    fn drop(&mut self) {
        if let Some(state) = self.0.take() {
            state.release_home_lock();
        }
    }
}

async fn serve_loop(
    listener: TcpListener,
    state: Arc<HostState>,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    let conn_cancel = CancellationToken::new();
    let tracker = Arc::new(ConnectionTracker::default());
    let conn_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    let mut drain_deadline: Option<std::pin::Pin<Box<tokio::time::Sleep>>> = None;

    loop {
        if let Some(deadline) = drain_deadline.as_mut() {
            if state.active_turn_count() == 0 {
                break;
            }
            tokio::select! {
                _ = state.wait_until_drained() => break,
                _ = deadline.as_mut() => break,
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, peer)) => {
                            if let Ok(permit) = Arc::clone(&conn_sem).try_acquire_owned() {
                                spawn_connection(
                                    stream,
                                    peer,
                                    Arc::clone(&state),
                                    conn_cancel.clone(),
                                    Arc::clone(&tracker),
                                    permit,
                                );
                            }
                        }
                        // P1-S1: Back off on EMFILE/ENFILE accept errors to prevent 100% CPU spin.
                        Err(_) => tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await,
                    }
                }
            }
            continue;
        }

        tokio::select! {
            _ = &mut shutdown_rx => {
                state.start_draining();
                drain_deadline = Some(Box::pin(tokio::time::sleep(DRAIN_TIMEOUT)));
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, peer)) => {
                        if let Ok(permit) = Arc::clone(&conn_sem).try_acquire_owned() {
                            spawn_connection(
                                stream,
                                peer,
                                Arc::clone(&state),
                                conn_cancel.clone(),
                                Arc::clone(&tracker),
                                permit,
                            );
                        }
                    }
                    Err(_) => tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await,
                }
            }
        }
    }

    conn_cancel.cancel();
    let _ = tokio::time::timeout(CONN_FLUSH_TIMEOUT, tracker.wait_all_closed()).await;
    let _ = state
        .flush_usage_log_bounded(USAGE_SHUTDOWN_FLUSH_TIMEOUT)
        .await;
    state.release_home_lock();
}

fn spawn_connection(
    stream: tokio::net::TcpStream,
    peer: SocketAddr,
    state: Arc<HostState>,
    conn_cancel: CancellationToken,
    tracker: Arc<ConnectionTracker>,
    permit: OwnedSemaphorePermit,
) {
    let _ = stream.set_nodelay(true);
    let io = TokioIo::new(stream);
    let conn_guard = tracker.enter();
    let connection = async move {
        let _conn_guard = conn_guard;
        let _permit = permit;
        let svc = service_fn(move |mut req: Request<Incoming>| {
            let st = Arc::clone(&state);
            // The kernel-observed peer is fixed per request; no header can set it.
            let local = is_local_client(Some(peer.ip()), st.proxy_declaration(), req.headers());
            req.extensions_mut().insert(RequestPeerSnapshot { local });
            async move { Ok::<Response<RespBody>, Infallible>(route_request(st, req).await) }
        });
        let conn = http1::Builder::new()
            .keep_alive(true)
            .half_close(false)
            .timer(TokioTimer::new())
            .header_read_timeout(HEADER_READ_TIMEOUT)
            .serve_connection(io, svc);
        tokio::pin!(conn);
        tokio::select! {
            _ = conn.as_mut() => {}
            _ = conn_cancel.cancelled() => {
                conn.as_mut().graceful_shutdown();
                let _ = tokio::time::timeout(Duration::from_millis(350), conn).await;
            }
        }
    };
    #[expect(
        clippy::disallowed_methods,
        reason = "ConnectionTracker counts the guard until cancellation and flush"
    )]
    tokio::spawn(connection);
}

async fn route_request(state: Arc<HostState>, req: Request<Incoming>) -> Response<RespBody> {
    // P1-SEC-4: Reject missing/duplicate/non-loopback Host and duplicate/non-loopback Origin
    // headers across all header occurrences (prevents multi-header bypass & HTTP/1.0 Host omission).
    let host_values: Vec<_> = req.headers().get_all(HOST).iter().collect();
    if host_values.len() != 1
        || !host_values[0]
            .to_str()
            .ok()
            .is_some_and(is_loopback_host_header)
    {
        return error_json_response(
            StatusCode::FORBIDDEN,
            "forbidden_host",
            "Non-loopback or invalid Host header rejected",
        );
    }
    let origin_values: Vec<_> = req.headers().get_all(ORIGIN).iter().collect();
    if origin_values.len() > 1
        || origin_values
            .iter()
            .any(|v| !v.to_str().ok().is_some_and(is_loopback_origin_header))
    {
        return error_json_response(
            StatusCode::FORBIDDEN,
            "forbidden_origin",
            "Cross-origin request rejected",
        );
    }

    let method = req.method().clone();
    let uri = req.uri().clone();
    let path = uri.path();

    // P1-SEC-1: Authenticate ALL /api and /api/* paths BEFORE route lookup (no 404 oracle).
    if path == "/api" || path.starts_with("/api/") {
        if !is_authorized(req.headers(), &state.admin_token) {
            return unauthorized_response();
        }
        // The Tier 1 dashboard reads keep the `is_local_client` boundary captured per request:
        // a relayed or declared-proxy peer is remote even when it carries the admin token.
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
            return error_json_response(
                StatusCode::FORBIDDEN,
                "forbidden_peer",
                "Dashboard reads require a local client",
            );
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
                // CR-R2#7: Bounded flush falls back to in-memory snapshot if disk stalls.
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
            _ => not_found_response(method.as_str(), path),
        };
    }

    // Readiness is exact GET on the decoded literal path; `/readyz/`, `/readyz%2F` and
    // any other method (OPTIONS included) answer a JSON 404.
    if let Some(ready_path) = readyz_path(path) {
        if ready_path != "/readyz" || method != Method::GET {
            return not_found_response(method.as_str(), path);
        }
        return handle_readyz(&state, req.headers());
    }

    match (method.clone(), path) {
        (Method::GET, "/healthz") => handle_healthz(&state, req.headers()),
        (Method::POST, "/v1/responses") => handle_data_plane_responses(state, req).await,
        (Method::OPTIONS, "/v1/responses") => handle_data_plane_preflight(&state),
        _ => not_found_response(method.as_str(), path),
    }
}

/// CR#12: Answer loopback browser CORS preflight for `/v1/responses` with 204.
fn handle_data_plane_preflight(state: &HostState) -> Response<RespBody> {
    let mut resp = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .body(crate::management::full_bytes_body(bytes::Bytes::new()))
        .expect("valid preflight response");
    apply_data_plane_cors_headers(&mut resp, state.port());
    resp
}

enum BodyError {
    TooLarge,
    Busy,
    Read,
}

async fn read_request_body(
    mut body: Incoming,
    budget: &Semaphore,
) -> Result<(Bytes, tokio::sync::SemaphorePermit<'_>), BodyError> {
    let declared = body.size_hint().exact().unwrap_or(0);
    if declared > MAX_REQUEST_BODY_BYTES as u64 {
        return Err(BodyError::TooLarge);
    }
    let reserve = |bytes| budget.try_acquire_many(bytes).map_err(|_| BodyError::Busy);
    let mut permit = reserve(declared as u32)?;
    let mut bytes = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| BodyError::Read)?;
        let Some(data) = frame.data_ref() else {
            continue;
        };
        if data.len() > MAX_REQUEST_BODY_BYTES - bytes.len() {
            return Err(BodyError::TooLarge);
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
        error_with_request_id(
            StatusCode::SERVICE_UNAVAILABLE,
            &req_id,
            "server_draining",
            "Server is shutting down",
        )
    } else if !has_single_json_content_type(req.headers()) {
        let req_id = state.next_request_id();
        error_with_request_id(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            &req_id,
            "unsupported_media_type",
            "Content-Type must be application/json",
        )
    } else {
        let read = read_request_body(req.into_body(), &state.request_bytes);
        match tokio::time::timeout(REQUEST_BODY_READ_TIMEOUT, read).await {
            Ok(Ok((body, _permit))) => handle_post_responses(Arc::clone(&state), body).await,
            Ok(Err(error)) => {
                let (status, kind, message) = match error {
                    BodyError::TooLarge => (
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "payload_too_large",
                        "Request body exceeds maximum size",
                    ),
                    BodyError::Busy => (
                        StatusCode::SERVICE_UNAVAILABLE,
                        "server_overloaded",
                        "Request body capacity exhausted",
                    ),
                    BodyError::Read => (
                        StatusCode::BAD_REQUEST,
                        "invalid_request_error",
                        "Failed to read request body",
                    ),
                };
                error_with_request_id(status, &state.next_request_id(), kind, message)
            }
            Err(_) => {
                let req_id = state.next_request_id();
                error_with_request_id(
                    StatusCode::REQUEST_TIMEOUT,
                    &req_id,
                    "request_timeout",
                    "Timed out reading request body",
                )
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
