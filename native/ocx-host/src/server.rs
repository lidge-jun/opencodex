use std::convert::Infallible;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;
use tokio::sync::{Notify, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::management::{
    RespBody, handle_healthz, handle_logs, handle_readyz, handle_system_memory, handle_usage,
    is_authorized, not_found_response, unauthorized_response,
};
use crate::state::HostState;
use crate::turn::handle_post_responses;
use crate::turn_guard::{apply_data_plane_cors_headers, error_with_request_id};

const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;
const DRAIN_TIMEOUT: Duration = Duration::from_secs(10);
const CONN_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);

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
        format!("http://{}:{}", self.addr.ip(), self.addr.port())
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
    let listener = TcpListener::bind((bind_host, port)).await?;
    let addr = listener.local_addr()?;
    state.set_port(addr.port());

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let server_state = Arc::clone(&state);
    let task = tokio::spawn(async move {
        serve_loop(listener, server_state, shutdown_rx).await;
    });

    Ok(RunningServer {
        addr,
        state,
        shutdown_tx: Some(shutdown_tx),
        task,
    })
}

async fn serve_loop(
    listener: TcpListener,
    state: Arc<HostState>,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    let conn_cancel = CancellationToken::new();
    let tracker = Arc::new(ConnectionTracker::default());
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
                    if let Ok((stream, _)) = accepted {
                        spawn_connection(
                            stream,
                            Arc::clone(&state),
                            conn_cancel.clone(),
                            Arc::clone(&tracker),
                        );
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
                if let Ok((stream, _)) = accepted {
                    spawn_connection(
                        stream,
                        Arc::clone(&state),
                        conn_cancel.clone(),
                        Arc::clone(&tracker),
                    );
                }
            }
        }
    }

    conn_cancel.cancel();
    let _ = tokio::time::timeout(CONN_FLUSH_TIMEOUT, tracker.wait_all_closed()).await;
}

fn spawn_connection(
    stream: tokio::net::TcpStream,
    state: Arc<HostState>,
    conn_cancel: CancellationToken,
    tracker: Arc<ConnectionTracker>,
) {
    let _ = stream.set_nodelay(true);
    let io = TokioIo::new(stream);
    let conn_guard = tracker.enter();
    tokio::spawn(async move {
        let _conn_guard = conn_guard;
        let svc = service_fn(move |req: Request<Incoming>| {
            let st = Arc::clone(&state);
            async move { Ok::<Response<RespBody>, Infallible>(route_request(st, req).await) }
        });
        let conn = http1::Builder::new()
            .keep_alive(true)
            .half_close(false)
            .serve_connection(io, svc);
        tokio::pin!(conn);
        tokio::select! {
            _ = conn.as_mut() => {}
            _ = conn_cancel.cancelled() => {
                conn.as_mut().graceful_shutdown();
                let _ = tokio::time::timeout(Duration::from_millis(350), conn).await;
            }
        }
    });
}

async fn route_request(state: Arc<HostState>, req: Request<Incoming>) -> Response<RespBody> {
    let method = req.method().clone();
    let uri = req.uri().clone();
    let path = uri.path();

    match (method.clone(), path) {
        (Method::GET, "/healthz") => handle_healthz(&state),
        (Method::GET, "/readyz") => handle_readyz(&state),
        (Method::GET, "/api/system/memory") => {
            if !is_authorized(req.headers(), &state.admin_token) {
                return unauthorized_response();
            }
            handle_system_memory(&state)
        }
        (Method::GET, "/api/logs") => {
            if !is_authorized(req.headers(), &state.admin_token) {
                return unauthorized_response();
            }
            handle_logs(&state)
        }
        (Method::GET, "/api/usage") => {
            if !is_authorized(req.headers(), &state.admin_token) {
                return unauthorized_response();
            }
            handle_usage(&state, &uri)
        }
        (Method::POST, "/v1/responses") => {
            let port = state.port();
            let mut resp = if state.is_draining() {
                let req_id = state.next_request_id();
                error_with_request_id(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &req_id,
                    "server_draining",
                    "Server is shutting down",
                )
            } else {
                let limited = Limited::new(req.into_body(), MAX_REQUEST_BODY_BYTES);
                match limited.collect().await {
                    Ok(c) => handle_post_responses(state, c.to_bytes()).await,
                    Err(err) => {
                        let req_id = state.next_request_id();
                        if err
                            .downcast_ref::<http_body_util::LengthLimitError>()
                            .is_some()
                        {
                            error_with_request_id(
                                StatusCode::PAYLOAD_TOO_LARGE,
                                &req_id,
                                "payload_too_large",
                                "Request body exceeds maximum size",
                            )
                        } else {
                            error_with_request_id(
                                StatusCode::BAD_REQUEST,
                                &req_id,
                                "invalid_request_error",
                                "Failed to read request body",
                            )
                        }
                    }
                }
            };
            apply_data_plane_cors_headers(&mut resp, port);
            resp
        }
        _ => not_found_response(method.as_str(), path),
    }
}
