use std::io::{BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::{Child, ChildStdin};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::http_wire::{read_bounded_body, read_response_head, response_framing};
use crate::platform::{
    SecretBytes, constant_time_eq, now_epoch_ms, process_is_alive, random_hex, spawn_detached_serve,
};
use crate::relay_auth::compute_child_shutdown_proof;
use crate::state::{ChildPaths, ChildStateV1, write_child_state};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHealthz {
    pub service: String,
    pub role: Option<String>,
    pub ephemeral_child: Option<bool>,
    pub pid: u32,
    pub port: u16,
    pub started_at: Option<String>,
    #[serde(default)]
    pub generation_committed: Option<bool>,
    /// The running build's identity (absent from relays older than build identity).
    #[serde(default)]
    pub build_version: Option<String>,
    #[serde(default)]
    pub binary_sha256: Option<String>,
    #[serde(default)]
    pub exe_replaced: Option<bool>,
    #[serde(default)]
    pub relay_in_flight: Option<u64>,
    #[serde(default)]
    pub features: Vec<String>,
}

impl LocalHealthz {
    pub fn has_feature(&self, name: &str) -> bool {
        self.features.iter().any(|f| f == name)
    }
}

/// What the relay answered to an authenticated shutdown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownReply {
    Accepted,
    /// Idle-only shutdown refused: this many relayed requests were in flight.
    Busy(u64),
    Failed,
}

pub fn pick_ephemeral_link_port() -> Result<u16, String> {
    let seed_hex = random_hex(2).unwrap_or_else(|_| "0000".to_owned());
    let offset = u16::from_str_radix(&seed_hex, 16).unwrap_or(0) % 10_000;
    for step in 0..64u16 {
        let candidate = 20_000 + ((offset.wrapping_add(step.wrapping_mul(137))) % 10_000);
        if let Ok(listener) = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], candidate))) {
            let p = listener.local_addr().map(|a| a.port()).unwrap_or(candidate);
            drop(listener);
            return Ok(p);
        }
    }
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .map_err(|e| format!("failed to allocate loopback port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();
    Ok(port)
}

pub fn probe_local_healthz(port: u16, timeout: Duration) -> Option<LocalHealthz> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req =
        format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).ok()?;
    stream.flush().ok()?;
    let mut reader = BufReader::new(stream);
    let head = read_response_head(&mut reader).ok()?;
    if head.status != 200 {
        return None;
    }
    let framing = response_framing(head.status, "GET", &head.headers).ok()?;
    let body = read_bounded_body(&mut reader, framing, 64 * 1024).ok()?;
    serde_json::from_slice(&body).ok()
}

pub fn is_port_bound(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(150),
    )
    .is_ok()
}

pub fn ensure_port_available_for_attach(port: u16, owned_pid: Option<u32>) -> Result<(), String> {
    if let Some(health) = probe_local_healthz(port, Duration::from_millis(500)) {
        if health.service == "opencodex"
            && health.ephemeral_child == Some(true)
            && owned_pid == Some(health.pid)
        {
            return Ok(());
        }
        return Err(format!(
            "ocx-child-conflict:child_port_busy: attach refused: 127.0.0.1:{port} is already served by foreign listener (pid {})",
            health.pid
        ));
    }
    if TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_err() {
        return Err(format!(
            "ocx-child-conflict:child_port_busy: attach refused: 127.0.0.1:{port} is already in use"
        ));
    }
    Ok(())
}

/// The authenticated shutdown `stop_owned_daemon` sends (public for the link WebSocket's integration test).
pub fn send_attested_shutdown(port: u16, shutdown_secret: &str) -> bool {
    send_attested_shutdown_mode(port, shutdown_secret, false) == ShutdownReply::Accepted
}

/// The authenticated shutdown; with `if_idle` the relay refuses (409) while a relayed request is
/// in flight. Only send `if_idle` to a relay advertising "shutdown-if-idle": an older relay
/// ignores the header and stops anyway.
pub fn send_attested_shutdown_mode(
    port: u16,
    shutdown_secret: &str,
    if_idle: bool,
) -> ShutdownReply {
    use ShutdownReply::Failed;
    let Ok(nonce) = random_hex(32) else {
        return Failed;
    };
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return Failed;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let req = format!(
        "POST /__ocx_child/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-ocx-child-shutdown-challenge: {nonce}\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return Failed;
    }
    let Ok(read_stream) = stream.try_clone() else {
        return Failed;
    };
    let mut reader = BufReader::new(read_stream);
    let Ok(head) = read_response_head(&mut reader) else {
        return Failed;
    };
    let proof_count = head
        .headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("x-ocx-child-shutdown-proof"))
        .count();
    let nonce_count = head
        .headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("x-ocx-child-shutdown-nonce"))
        .count();
    let Some(server_nonce) = head.header("x-ocx-child-shutdown-nonce") else {
        return Failed;
    };
    let binding = format!("{nonce}{server_nonce}");
    let Some(expected) = compute_child_shutdown_proof(shutdown_secret, "listener", &binding) else {
        return Failed;
    };
    let Some(caller) = compute_child_shutdown_proof(shutdown_secret, "caller", &binding) else {
        return Failed;
    };
    let lengths: Vec<&str> = head
        .headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .map(|(_, v)| v.as_str())
        .collect();
    if head.status != 204
        || proof_count != 1
        || nonce_count != 1
        || !crate::relay_auth::is_valid_hex64(server_nonce)
        || lengths != ["0"]
        || head
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding"))
        || !head
            .header("x-ocx-child-shutdown-proof")
            .is_some_and(|proof| constant_time_eq(proof.as_bytes(), expected.as_bytes()))
    {
        return Failed;
    }
    let idle_header = if if_idle {
        "x-ocx-child-shutdown-if-idle: 1\r\n"
    } else {
        ""
    };
    let req = format!(
        "POST /__ocx_child/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-ocx-child-shutdown-proof: {caller}\r\n{idle_header}Content-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.flush().is_err() {
        return Failed;
    }
    let Ok(reply) = read_response_head(&mut reader) else {
        return Failed;
    };
    match reply.status {
        200 => ShutdownReply::Accepted,
        409 if if_idle => {
            let in_flight = response_framing(409, "POST", &reply.headers)
                .ok()
                .and_then(|framing| read_bounded_body(&mut reader, framing, 1024).ok())
                .and_then(|body| serde_json::from_slice::<serde_json::Value>(&body).ok())
                .and_then(|v| v["relayInFlight"].as_u64())
                .unwrap_or(1);
            ShutdownReply::Busy(in_flight)
        }
        _ => Failed,
    }
}

/// Why the owned daemon was not stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopError {
    /// Idle-only stop refused: relayed requests were in flight; nothing was stopped.
    Busy(u64),
    Other(String),
}

pub fn stop_owned_daemon(state: &ChildStateV1) -> Result<(), String> {
    stop_owned_daemon_mode(state, false).map_err(|e| match e {
        StopError::Busy(n) => format!("child daemon is relaying {n} request(s)"),
        StopError::Other(m) => m,
    })
}

/// Stop the owned daemon; with `if_idle` the relay itself refuses while a request is in flight.
pub fn stop_owned_daemon_mode(state: &ChildStateV1, if_idle: bool) -> Result<(), StopError> {
    let port = state.listen_port;
    let live_health = probe_local_healthz(port, Duration::from_millis(500));
    let observed_pid = match &live_health {
        Some(h)
            if h.service == "opencodex"
                && h.ephemeral_child == Some(true)
                && h.port == port
                && h.pid != 0 =>
        {
            h.pid
        }
        None if !is_port_bound(port)
            && state.daemon_pid.is_none_or(|pid| !process_is_alive(pid)) =>
        {
            return Ok(());
        }
        _ => {
            return Err(StopError::Other(
                "cannot establish that the child daemon has stopped".to_owned(),
            ));
        }
    };

    match send_attested_shutdown_mode(port, &state.shutdown_secret, if_idle) {
        ShutdownReply::Accepted => {}
        ShutdownReply::Busy(n) => return Err(StopError::Busy(n)),
        ShutdownReply::Failed => {
            return Err(StopError::Other(
                "child daemon did not accept the authenticated shutdown".to_owned(),
            ));
        }
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        let port_down = !is_port_bound(port);
        let pid_down = !process_is_alive(observed_pid);
        if port_down && pid_down {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(40));
    }

    Err(StopError::Other(format!(
        "child daemon on 127.0.0.1:{port} did not stop; refusing unverified termination"
    )))
}

/// A daemon that is ready but not yet committed. It answers only `/healthz` until
/// `commit` writes the commit line for its generation. Dropping it uncommitted kills the
/// child; if this process dies instead, the child sees EOF on stdin and exits without serving.
pub struct PendingDaemon {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    generation: String,
    pid: u32,
    started_ms: u64,
    port: u16,
}

impl PendingDaemon {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Commit the generation. Call only after the state naming this generation and PID is
    /// durable (and, for attach, after the rollback record is gone).
    pub fn commit(mut self) -> Result<(u32, u64), String> {
        crate::test_hooks::barrier("daemon-before-commit");
        let mut stdin = self.stdin.take().ok_or("spawned child stdin unavailable")?;
        stdin
            .write_all(
                format!(
                    "commit {}
",
                    self.generation
                )
                .as_bytes(),
            )
            .and_then(|()| stdin.flush())
            .map_err(|e| format!("failed to commit spawned child: {e}"))?;
        drop(stdin);
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Some(child) = self.child.as_mut()
                && let Some(status) = child
                    .try_wait()
                    .map_err(|e| format!("failed to observe spawned child: {e}"))?
            {
                return Err(format!("ocx-child serve exited during commit: {status}"));
            }
            if let Some(h) = probe_local_healthz(self.port, Duration::from_millis(400))
                && h.pid == self.pid
                && h.generation_committed == Some(true)
            {
                // Leave the committed child running; dropping a std Child does not kill it.
                self.child = None;
                return Ok((self.pid, self.started_ms));
            }
            thread::sleep(Duration::from_millis(20));
        }
        Err(format!(
            "ocx-child serve on 127.0.0.1:{} did not confirm its commit",
            self.port
        ))
    }
}

impl Drop for PendingDaemon {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Concatenate parts into a buffer allocated once at its final size and wiped on drop.
fn secret_line(parts: &[&[u8]]) -> SecretBytes {
    let mut line = Vec::with_capacity(parts.iter().map(|p| p.len()).sum());
    for part in parts {
        line.extend_from_slice(part);
    }
    SecretBytes::new(line)
}

/// Stop the owned daemon and start a new generation. The new generation is recorded in
/// state before the spawn (the child's start gate requires it) and the PID after readiness;
/// the caller commits once its own durable work is done.
pub fn start_or_rollover_daemon(
    paths: &ChildPaths,
    state: &mut ChildStateV1,
    min_started_at_ms: Option<u64>,
) -> Result<PendingDaemon, String> {
    start_or_rollover_daemon_from(paths, state, min_started_at_ms, None)
}

/// As `start_or_rollover_daemon`, spawning `exe` when given (replant starts the relay from the
/// managed plant, never from the staged file it runs from) and the current executable otherwise.
pub fn start_or_rollover_daemon_from(
    paths: &ChildPaths,
    state: &mut ChildStateV1,
    min_started_at_ms: Option<u64>,
    exe: Option<&std::path::Path>,
) -> Result<PendingDaemon, String> {
    stop_owned_daemon(state)?;
    if let Some(floor_ms) = min_started_at_ms {
        let now = now_epoch_ms();
        if now < floor_ms {
            thread::sleep(Duration::from_millis((floor_ms - now).min(100)));
        }
    }
    ensure_port_available_for_attach(state.listen_port, None)?;
    let exe = match exe {
        Some(path) => path.to_path_buf(),
        None => std::env::current_exe()
            .map_err(|e| format!("failed to resolve current executable: {e}"))?,
    };
    let generation = random_hex(16)?;
    state.daemon_pid = None;
    state.daemon_started_at_ms = None;
    state.daemon_generation = Some(generation.clone());
    write_child_state(&paths.state_file, state)?;
    let start_line = secret_line(&[
        b"ocx-child-start/1 ",
        generation.as_bytes(),
        b" ",
        state.shutdown_secret.as_bytes(),
        b"\n",
    ]);
    let spawned = spawn_detached_serve(
        &exe,
        &paths.opencodex_home,
        &paths.codex_home,
        state.listen_port,
        start_line.as_slice(),
    )?;
    let spawned_pid = spawned.id();
    let mut pending = PendingDaemon {
        child: Some(spawned),
        stdin: None,
        generation,
        pid: spawned_pid,
        started_ms: 0,
        port: state.listen_port,
    };
    pending.stdin = pending.child.as_mut().and_then(|c| c.stdin.take());

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Some(child) = pending.child.as_mut()
            && let Some(status) = child
                .try_wait()
                .map_err(|e| format!("failed to observe spawned child: {e}"))?
        {
            return Err(format!("ocx-child serve exited before readiness: {status}"));
        }
        if let Some(h) = probe_local_healthz(state.listen_port, Duration::from_millis(400))
            && h.service == "opencodex"
            && h.role.as_deref() == Some("client")
            && h.ephemeral_child == Some(true)
            && h.pid == spawned_pid
        {
            let started_ms = now_epoch_ms().max(min_started_at_ms.unwrap_or(0));
            state.daemon_pid = Some(spawned_pid);
            state.daemon_started_at_ms = Some(started_ms);
            write_child_state(&paths.state_file, state)
                .map_err(|e| format!("failed to record spawned child: {e}"))?;
            pending.started_ms = started_ms;
            return Ok(pending);
        }
        thread::sleep(Duration::from_millis(50));
    }
    Err(format!(
        "ocx-child serve failed to answer /healthz on 127.0.0.1:{}",
        state.listen_port
    ))
}
