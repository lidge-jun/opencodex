//! Loopback TCP listener, HTTP/1 connection serving, and server handle.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::TcpListener;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::drain::{
    ConnectionTracker, DRAIN_TIMEOUT, GRACEFUL_CONN_CLOSE_TIMEOUT, HomeLockRelease, finish_drain,
};
use crate::errors::{BindError, HostError};
use crate::management::RespBody;
use crate::peer_scope::{RequestIngress, RequestPeerSnapshot};
use crate::router::route_request;
use crate::security::resolve_loopback_bind_ip;
use crate::state::HostState;

pub const MAX_CONCURRENT_CONNECTIONS: usize = 256;
pub const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);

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
) -> Result<RunningServer, HostError> {
    state.config.validate_typed()?;
    let bind_ip =
        resolve_loopback_bind_ip(bind_host).map_err(|_| BindError::NonLoopbackAddress {
            host: bind_host.to_owned(),
        })?;
    state.acquire_home_lock()?;
    let mut home_lock = HomeLockRelease::armed(Arc::clone(&state));
    let listener = TcpListener::bind((bind_ip, port))
        .await
        .map_err(BindError::BindFailed)?;
    let addr = listener.local_addr().map_err(BindError::LocalAddrFailed)?;
    home_lock.disarm();
    state.set_port(addr.port());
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
                    accept_or_backoff(
                        accepted,
                        &state,
                        &conn_cancel,
                        &tracker,
                        &conn_sem,
                    )
                    .await;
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
                accept_or_backoff(
                    accepted,
                    &state,
                    &conn_cancel,
                    &tracker,
                    &conn_sem,
                )
                .await;
            }
        }
    }

    finish_drain(&state, &conn_cancel, &tracker).await;
}

async fn accept_or_backoff(
    accepted: std::io::Result<(tokio::net::TcpStream, SocketAddr)>,
    state: &Arc<HostState>,
    conn_cancel: &CancellationToken,
    tracker: &Arc<ConnectionTracker>,
    conn_sem: &Arc<Semaphore>,
) {
    match accepted {
        Ok((stream, peer)) => {
            if let Ok(permit) = Arc::clone(conn_sem).try_acquire_owned() {
                spawn_connection(
                    stream,
                    peer,
                    Arc::clone(state),
                    conn_cancel.clone(),
                    Arc::clone(tracker),
                    permit,
                );
            }
        }
        Err(_) => tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await,
    }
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
            let snapshot = RequestPeerSnapshot::from_peer(
                Some(peer.ip()),
                RequestIngress::Public,
                st.proxy_declaration(),
                req.headers(),
            );
            req.extensions_mut().insert(snapshot);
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
                let _ = tokio::time::timeout(GRACEFUL_CONN_CLOSE_TIMEOUT, conn).await;
            }
        }
    };
    #[expect(
        clippy::disallowed_methods,
        reason = "ConnectionTracker counts the guard until cancellation and flush"
    )]
    tokio::spawn(connection);
}
