//! Loopback TCP listener, HTTP/1 connection serving, overload 503 response, and server handle.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::diagnostics;
use crate::drain::{
    GRACEFUL_CONN_CLOSE_TIMEOUT, HomeLockRelease, finish_drain, force_teardown, force_teardown_sync,
};
use crate::errors::{BindError, HostError};
use crate::lifecycle::{
    EXIT_ERROR, EXIT_SECOND_SIGNAL_FORCE, LifecyclePhase, ShutdownBudget, ShutdownSignal,
    handled_signal_exit_code,
};
use crate::management::RespBody;
use crate::peer_scope::{RequestPeerSnapshot, is_local_client};
use crate::router::route_request;
use crate::security::resolve_loopback_bind_ip;
use crate::state::HostState;

pub const MAX_CONCURRENT_CONNECTIONS: usize = 256;
pub const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);
const SECOND_SIGNAL_DEBOUNCE: Duration = Duration::from_millis(500);
const OVERLOAD_RESPONDER_LIMIT: usize = 64;
const OVERLOAD_IO_TIMEOUT: Duration = Duration::from_millis(250);
const OVERLOAD_BODY: &str = r#"{"error":{"type":"server_overloaded","code":"server_busy","message":"Server connection capacity reached"}}"#;

pub struct RunningServer {
    pub addr: SocketAddr,
    pub state: Arc<HostState>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: JoinHandle<bool>,
    torn_down: bool,
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        if !self.torn_down {
            self.task.abort();
            force_teardown_sync(&self.state);
            self.torn_down = true;
        }
    }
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

    pub async fn shutdown(self) {
        let _ = self.shutdown_checked().await;
    }

    /// Gracefully shut down and return `true` only if the serve task exited cleanly
    /// without panicking and flushed pending usage logs within the shutdown budget.
    pub async fn shutdown_checked(mut self) -> bool {
        self.begin_shutdown();
        let flushed = match (&mut self.task).await {
            Ok(flushed) => flushed,
            Err(_) => {
                force_teardown(&self.state).await;
                false
            }
        };
        self.torn_down = true;
        flushed
    }

    /// Monitor both the OS shutdown signal stream and the background server task:
    /// - Unexpected server task exit or panic terminates all connection/relay tasks
    ///   before releasing the lease and exits 1 (never zombie).
    /// - First signal starts graceful drain; a second signal >= 500ms later during drain
    ///   aborts `serve_loop`, cancels & awaits all connection/relay tasks, seals usage
    ///   writes, removes `runtime-port.json`, releases `WriterLease`, and exits 130.
    pub async fn run_until_signals(
        mut self,
        mut signals: mpsc::Receiver<ShutdownSignal>,
        service_managed: bool,
        is_darwin: bool,
    ) -> ExitCode {
        let first_signal = tokio::select! {
            maybe_sig = signals.recv() => {
                match maybe_sig {
                    Some(sig) => sig,
                    None => ShutdownSignal::SigTerm,
                }
            }
            task_res = &mut self.task => {
                force_teardown(&self.state).await;
                self.torn_down = true;
                match task_res {
                    Ok(_) => {
                        let _ = diagnostics::emit(
                            "ocx-host server task terminated unexpectedly without shutdown signal"
                                .to_owned(),
                        );
                    }
                    Err(err) => {
                        let _ = diagnostics::emit(format!("ocx-host server task failed: {err}"));
                    }
                }
                return ExitCode::from(EXIT_ERROR);
            }
        };

        let first_at = Instant::now();
        self.begin_shutdown();

        loop {
            tokio::select! {
                task_res = &mut self.task => {
                    let code = match task_res {
                        Ok(true) => handled_signal_exit_code(first_signal, service_managed, is_darwin),
                        Ok(false) => ExitCode::from(EXIT_ERROR),
                        Err(_) => {
                            force_teardown(&self.state).await;
                            ExitCode::from(EXIT_ERROR)
                        }
                    };
                    self.torn_down = true;
                    return code;
                }
                maybe_second = signals.recv() => {
                    let Some(_) = maybe_second else {
                        let clean = match (&mut self.task).await {
                            Ok(flushed) => flushed,
                            Err(_) => {
                                force_teardown(&self.state).await;
                                false
                            }
                        };
                        self.torn_down = true;
                        return if clean {
                            handled_signal_exit_code(first_signal, service_managed, is_darwin)
                        } else {
                            ExitCode::from(EXIT_ERROR)
                        };
                    };
                    if first_at.elapsed() < SECOND_SIGNAL_DEBOUNCE {
                        continue;
                    }
                    let _ = diagnostics::emit(
                        "Force shutdown (second signal); aborting drain".to_owned(),
                    );
                    // Stop accepting new connections first; `WriterLease` stays held
                    // until `force_teardown` terminates all connection & SSE relay tasks
                    // and seals/stops `usage.jsonl` writes.
                    self.task.abort();
                    let _ = (&mut self.task).await;
                    force_teardown(&self.state).await;
                    self.torn_down = true;
                    return ExitCode::from(EXIT_SECOND_SIGNAL_FORCE);
                }
            }
        }
    }

    /// Test helper: construct a `RunningServer` backed by a custom task handle to
    /// exercise unexpected task failure / panic exit-code handling.
    pub fn from_parts_for_test(
        addr: SocketAddr,
        state: Arc<HostState>,
        shutdown_tx: oneshot::Sender<()>,
        task: JoinHandle<bool>,
    ) -> Self {
        Self {
            addr,
            state,
            shutdown_tx: Some(shutdown_tx),
            task,
            torn_down: false,
        }
    }
}

/// Bind and transition through `Starting -> LeaseHeld -> StateChecked -> Bound -> Ready`.
pub async fn start_server(
    state: Arc<HostState>,
    bind_host: &str,
    port: u16,
) -> Result<RunningServer, HostError> {
    let server = start_server_bound(state, bind_host, port).await?;
    let _ = server.state.mark_ready();
    Ok(server)
}

/// Bind and publish `runtime-port.json` (`Starting -> LeaseHeld -> StateChecked -> Bound`),
/// leaving the server in `LifecyclePhase::Bound` until the caller invokes `state.mark_ready()`.
/// Until `Ready`, `/readyz` returns HTTP 503 `pending`.
pub async fn start_server_bound(
    state: Arc<HostState>,
    bind_host: &str,
    port: u16,
) -> Result<RunningServer, HostError> {
    let bind_ip =
        resolve_loopback_bind_ip(bind_host).map_err(|_| BindError::NonLoopbackAddress {
            host: bind_host.to_owned(),
        })?;
    state.config.validate_typed()?;

    // Starting -> LeaseHeld (reuse lease if main already acquired it before token init)
    if !state.has_writer_lease() {
        state.acquire_home_lock()?;
    }
    let mut home_lock = HomeLockRelease::armed(Arc::clone(&state));

    // LeaseHeld -> StateChecked
    let _ = state.advance_lifecycle(LifecyclePhase::StateChecked);

    // StateChecked -> Bound
    let listener = TcpListener::bind((bind_ip, port))
        .await
        .map_err(BindError::BindFailed)?;
    let addr = listener.local_addr().map_err(BindError::LocalAddrFailed)?;
    state.set_port(addr.port());
    state.set_bound_hostname(addr.ip().to_string());
    state.publish_attestation_secret();
    let _ = state.advance_lifecycle(LifecyclePhase::Bound);

    let budget = ShutdownBudget::from_config(&state.config);
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    // Ownership of `WriterLease` teardown transfers to `RunningServer` (not `serve_loop`)
    // so aborting `serve_loop` on forced shutdown never releases the lease before
    // connection and SSE relay tasks are cancelled and terminated.
    let serve = serve_loop(listener, Arc::clone(&state), shutdown_rx, budget);
    #[expect(
        clippy::disallowed_methods,
        reason = "RunningServer joins or monitors the listener task for its full lifetime"
    )]
    let task = tokio::spawn(serve);
    home_lock.disarm();

    Ok(RunningServer {
        addr,
        state,
        shutdown_tx: Some(shutdown_tx),
        task,
        torn_down: false,
    })
}

async fn serve_loop(
    listener: TcpListener,
    state: Arc<HostState>,
    mut shutdown_rx: oneshot::Receiver<()>,
    budget: ShutdownBudget,
) -> bool {
    let conn_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    let overload_sem = Arc::new(Semaphore::new(OVERLOAD_RESPONDER_LIMIT));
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
                    accept_or_backoff(accepted, &state, &conn_sem, &overload_sem).await;
                }
            }
            continue;
        }

        tokio::select! {
            _ = &mut shutdown_rx => {
                state.start_draining();
                drain_deadline = Some(Box::pin(tokio::time::sleep(budget.drain_timeout)));
            }
            accepted = listener.accept() => {
                accept_or_backoff(accepted, &state, &conn_sem, &overload_sem).await;
            }
        }
    }

    // Unbind the TCP listener BEFORE draining connections, flushing usage logs,
    // and releasing WriterLease so a fast restart never races EADDRINUSE.
    drop(listener);
    finish_drain(&state, budget).await
}

async fn accept_or_backoff(
    accepted: std::io::Result<(TcpStream, SocketAddr)>,
    state: &Arc<HostState>,
    conn_sem: &Arc<Semaphore>,
    overload_sem: &Arc<Semaphore>,
) {
    match accepted {
        Ok((stream, peer)) => {
            if let Ok(permit) = Arc::clone(conn_sem).try_acquire_owned() {
                spawn_connection(stream, peer, Arc::clone(state), permit);
            } else if let Ok(overload_permit) = Arc::clone(overload_sem).try_acquire_owned() {
                spawn_overload_503(stream, Arc::clone(state), overload_permit);
            }
        }
        Err(_) => tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await,
    }
}

/// Answer connections beyond `MAX_CONCURRENT_CONNECTIONS` (e.g., 257th concurrent
/// connection) with an explicit HTTP 503 JSON response instead of silently dropping
/// the TCP socket.
fn spawn_overload_503(mut stream: TcpStream, state: Arc<HostState>, permit: OwnedSemaphorePermit) {
    let _ = stream.set_nodelay(true);
    let responder = async move {
        let _permit = permit;
        let mut req_buf = [0u8; 4096];
        let _ = tokio::time::timeout(
            Duration::from_millis(100),
            read_request_head_best_effort(&mut stream, &mut req_buf),
        )
        .await;
        let resp = format!(
            "HTTP/1.1 503 Service Unavailable\r\n\
             Content-Type: application/json\r\n\
             Cache-Control: no-store\r\n\
             Retry-After: 1\r\n\
             Connection: close\r\n\
             Content-Length: {}\r\n\
             \r\n\
             {OVERLOAD_BODY}",
            OVERLOAD_BODY.len()
        );
        let _ = tokio::time::timeout(OVERLOAD_IO_TIMEOUT, async {
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;
        })
        .await;
    };
    state.connections().spawn_tracked(responder);
}

async fn read_request_head_best_effort(stream: &mut TcpStream, buf: &mut [u8]) {
    let mut filled = 0;
    while filled < buf.len() {
        match stream.read(&mut buf[filled..]).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                filled += n;
                if buf[..filled].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
        }
    }
}

fn spawn_connection(
    stream: TcpStream,
    peer: SocketAddr,
    state: Arc<HostState>,
    permit: OwnedSemaphorePermit,
) {
    let _ = stream.set_nodelay(true);
    let io = TokioIo::new(stream);
    let conn_cancel = state.conn_cancel().clone();
    let tracker = Arc::clone(state.connections());
    let connection = async move {
        let _permit = permit;
        let svc = service_fn(move |mut req: Request<Incoming>| {
            let st = Arc::clone(&state);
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
                let _ = tokio::time::timeout(GRACEFUL_CONN_CLOSE_TIMEOUT, conn).await;
            }
        }
    };
    tracker.spawn_tracked(connection);
}
