use std::convert::Infallible;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::management::{
    RespBody, error_json_response, handle_healthz, handle_logs, handle_readyz,
    handle_system_memory, handle_usage, is_authorized, not_found_response, unauthorized_response,
};
use crate::state::HostState;
use crate::turn::handle_post_responses;

const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;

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
    let mut draining = false;

    loop {
        if draining {
            if state.active_turn_count() == 0 {
                break;
            }
            tokio::select! {
                _ = state.wait_until_drained() => break,
                _ = tokio::time::sleep(Duration::from_secs(10)) => break,
                accepted = listener.accept() => {
                    if let Ok((stream, _)) = accepted {
                        spawn_connection(stream, Arc::clone(&state), conn_cancel.clone());
                    }
                }
            }
            continue;
        }

        tokio::select! {
            _ = &mut shutdown_rx => {
                state.start_draining();
                draining = true;
            }
            accepted = listener.accept() => {
                if let Ok((stream, _)) = accepted {
                    spawn_connection(stream, Arc::clone(&state), conn_cancel.clone());
                }
            }
        }
    }

    conn_cancel.cancel();
}

fn spawn_connection(
    stream: tokio::net::TcpStream,
    state: Arc<HostState>,
    conn_cancel: CancellationToken,
) {
    let _ = stream.set_nodelay(true);
    let io = TokioIo::new(stream);
    tokio::spawn(async move {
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
                let _ = tokio::time::timeout(Duration::from_millis(250), conn).await;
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
            if state.is_draining() {
                return error_json_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "server_draining",
                    "Server is shutting down",
                );
            }
            let collected = match req.into_body().collect().await {
                Ok(c) => c.to_bytes(),
                Err(_) => {
                    return error_json_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_request_error",
                        "Failed to read request body",
                    );
                }
            };
            if collected.len() > MAX_REQUEST_BODY_BYTES {
                return error_json_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "payload_too_large",
                    "Request body exceeds maximum size",
                );
            }
            handle_post_responses(state, collected).await
        }
        _ => not_found_response(method.as_str(), path),
    }
}
