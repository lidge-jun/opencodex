//! Codex upstream WebSocket connection pool with bounded reuse, TTLs, and ping cadence.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};

use crate::ws::codec::{
    FrameLimits, Role, WsCodecError, WsMessage, WsStream, build_client_upgrade_request,
    generate_ws_key, validate_server_upgrade_response,
};
pub use crate::ws::fallback_gate::{
    CountingIo, ExchangeError, ExchangeOutcome, FallbackBlockReason, FallbackDecision,
    FallbackReason, WireSendProof, execute_with_http_fallback,
};
use crate::ws::handshake::{DEFAULT_HANDSHAKE_TIMEOUT, read_http_head_with_timeout};

pub const MAX_UPSTREAM_TRACKED_SOCKETS: usize = 128;
pub const MAX_UPSTREAM_IDLE_REUSE_SOCKETS: usize = 32;
pub const UPSTREAM_IDLE_TTL: Duration = Duration::from_secs(30);
pub const UPSTREAM_MAX_LIFETIME: Duration = Duration::from_secs(300);
pub const UPSTREAM_PING_CADENCE: Duration = Duration::from_secs(15);
pub const UPSTREAM_CHUNK_CAP_BYTES: usize = 4 * 1024 * 1024;
pub const UPSTREAM_WRITE_QUEUE_CAP_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_EXCHANGES_PER_SOCKET: usize = 32;

pub trait Clock: Send + Sync + 'static {
    fn now(&self) -> Instant;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
}

#[derive(Debug, Clone)]
pub struct ManualClock {
    base: Instant,
    offset_ms: Arc<AtomicU64>,
}

impl ManualClock {
    pub fn new() -> Self {
        Self {
            base: Instant::now(),
            offset_ms: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn advance(&self, delta: Duration) {
        let add = u64::try_from(delta.as_millis()).unwrap_or(u64::MAX);
        self.offset_ms.fetch_add(add, Ordering::AcqRel);
    }
}

impl Default for ManualClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for ManualClock {
    fn now(&self) -> Instant {
        self.base + Duration::from_millis(self.offset_ms.load(Ordering::Acquire))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UpstreamPoolKey {
    pub destination_url: String,
    pub account_id: String,
    pub caller_scope: String,
    pub provider_name: String,
    pub route_tag: String,
}

#[derive(Debug, Clone, Copy)]
pub struct UpstreamPoolConfig {
    pub max_tracked_sockets: usize,
    pub max_idle_reuse_sockets: usize,
    pub idle_ttl: Duration,
    pub max_lifetime: Duration,
    pub ping_cadence: Duration,
    pub handshake_timeout: Duration,
    pub chunk_cap_bytes: usize,
    pub write_queue_cap_bytes: usize,
    pub max_exchanges_per_socket: usize,
}

impl Default for UpstreamPoolConfig {
    fn default() -> Self {
        Self {
            max_tracked_sockets: MAX_UPSTREAM_TRACKED_SOCKETS,
            max_idle_reuse_sockets: MAX_UPSTREAM_IDLE_REUSE_SOCKETS,
            idle_ttl: UPSTREAM_IDLE_TTL,
            max_lifetime: UPSTREAM_MAX_LIFETIME,
            ping_cadence: UPSTREAM_PING_CADENCE,
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
            chunk_cap_bytes: UPSTREAM_CHUNK_CAP_BYTES,
            write_queue_cap_bytes: UPSTREAM_WRITE_QUEUE_CAP_BYTES,
            max_exchanges_per_socket: MAX_EXCHANGES_PER_SOCKET,
        }
    }
}

impl UpstreamPoolConfig {
    pub fn frame_limits(&self) -> FrameLimits {
        FrameLimits {
            max_frame_bytes: self.chunk_cap_bytes,
            max_message_bytes: self.write_queue_cap_bytes,
            max_outbound_frame_bytes: self.chunk_cap_bytes,
            max_write_buffer_bytes: self.write_queue_cap_bytes,
        }
    }
}

pub struct TrackedSlotGuard {
    tracked: Arc<AtomicUsize>,
    released: bool,
}

impl Drop for TrackedSlotGuard {
    fn drop(&mut self) {
        if !self.released {
            self.released = true;
            self.tracked.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

pub struct PooledUpstreamSocket<S> {
    pub id: u64,
    pub key: UpstreamPoolKey,
    pub created_at: Instant,
    pub last_ping_at: Instant,
    pub exchanges_completed: usize,
    pub pings_sent: u64,
    pub pongs_received: u64,
    ws: WsStream<CountingIo<S>>,
    proof_handle: Arc<Mutex<WireSendProof>>,
    accounting_armed: Arc<AtomicBool>,
    exchange_in_flight: bool,
    reusable: bool,
    _slot: TrackedSlotGuard,
}

impl<S: AsyncRead + AsyncWrite + Unpin> PooledUpstreamSocket<S> {
    pub fn is_reusable(&self) -> bool {
        self.reusable
            && !self.exchange_in_flight
            && !self.ws.close_sent()
            && !self.ws.close_received()
            && self.ws.buffered_write_bytes() == 0
    }

    pub fn current_proof(&self) -> WireSendProof {
        self.proof_handle.lock().expect("proof lock").clone()
    }

    pub fn mark_unhealthy(&mut self) {
        self.reusable = false;
    }

    /// Marks the active exchange completed cleanly so the socket may be
    /// returned to the idle pool if no close or buffered residue exists.
    pub fn mark_exchange_complete(&mut self) {
        self.exchange_in_flight = false;
        self.accounting_armed.store(false, Ordering::Release);
        if !self.ws.close_sent() && !self.ws.close_received() && self.ws.buffered_write_bytes() == 0
        {
            self.reusable = true;
        }
    }

    fn reset_exchange_proof(&mut self) -> WireSendProof {
        let fresh = WireSendProof::zero();
        *self.proof_handle.lock().expect("proof lock") = fresh.clone();
        self.accounting_armed.store(false, Ordering::Release);
        fresh
    }

    pub fn buffered_write_bytes(&self) -> usize {
        self.ws.buffered_write_bytes()
    }

    pub fn queue_request_frame(
        &mut self,
        payload: &str,
        cfg: &UpstreamPoolConfig,
    ) -> Result<(), ExchangeOutcome<()>> {
        if !self.reusable || self.exchange_in_flight {
            let proof = self.current_proof();
            if !proof.can_fallback_to_http() {
                return Err(ExchangeOutcome::FailedNoFallback {
                    detail: "socket is dirty after prior wire write".to_owned(),
                    proof,
                });
            }
            return Err(ExchangeOutcome::FallbackAllowed {
                reason: FallbackReason::WriteFailedZeroBytesSent,
                proof,
            });
        }
        let proof = if self.ws.buffered_write_bytes() == 0 {
            self.reset_exchange_proof()
        } else {
            self.current_proof()
        };
        if payload.len() > cfg.chunk_cap_bytes {
            return Err(ExchangeOutcome::FallbackAllowed {
                reason: FallbackReason::ChunkCapExceeded,
                proof,
            });
        }
        if self.ws.buffered_write_bytes().saturating_add(payload.len()) > cfg.write_queue_cap_bytes
        {
            return Err(ExchangeOutcome::FallbackAllowed {
                reason: FallbackReason::WriteQueueCapExceeded,
                proof,
            });
        }
        if let Err(err) = self.ws.queue_text(payload) {
            let reason = match err {
                WsCodecError::FrameTooLarge { .. } => FallbackReason::ChunkCapExceeded,
                WsCodecError::WriteBufferExceeded { .. } => FallbackReason::WriteQueueCapExceeded,
                _ => FallbackReason::WriteFailedZeroBytesSent,
            };
            return Err(ExchangeOutcome::FallbackAllowed { reason, proof });
        }
        Ok(())
    }

    pub async fn send_request_frame(
        &mut self,
        payload: &str,
        cfg: &UpstreamPoolConfig,
    ) -> Result<WireSendProof, ExchangeOutcome<()>> {
        if !self.is_reusable() {
            let proof = self.current_proof();
            if !proof.can_fallback_to_http() {
                return Err(ExchangeOutcome::FailedNoFallback {
                    detail: "cannot send on dirty socket after prior wire write".to_owned(),
                    proof,
                });
            }
            return Err(ExchangeOutcome::FallbackAllowed {
                reason: FallbackReason::WriteFailedZeroBytesSent,
                proof,
            });
        }
        self.queue_request_frame(payload, cfg)?;

        // Pessimistically mark non-reusable before flushing so cancellation mid-flush
        // can never return an unanswered turn's socket to the idle pool.
        self.reusable = false;
        self.exchange_in_flight = true;
        self.accounting_armed.store(true, Ordering::Release);
        let flush_res = self.ws.flush_writes().await;
        self.accounting_armed.store(false, Ordering::Release);
        let proof = self.current_proof();

        match flush_res {
            Ok(_) => Ok(proof),
            Err(err) => {
                if proof.can_fallback_to_http() {
                    Err(ExchangeOutcome::FallbackAllowed {
                        reason: FallbackReason::WriteFailedZeroBytesSent,
                        proof,
                    })
                } else {
                    Err(ExchangeOutcome::FailedNoFallback {
                        detail: err.to_string(),
                        proof,
                    })
                }
            }
        }
    }

    /// Reads the next message from upstream, consulting this socket's authoritative
    /// `CountingIo` wire proof so HTTP fallback is never permitted after wire sends.
    pub async fn read_response_message(&mut self) -> ExchangeOutcome<Option<WsMessage>> {
        let proof = self.current_proof();
        match self.ws.read_message().await {
            Ok(msg) => {
                if matches!(msg, Some(WsMessage::Pong(_))) {
                    self.pongs_received += 1;
                }
                if matches!(msg, Some(WsMessage::Close(_)) | None) {
                    self.reusable = false;
                }
                ExchangeOutcome::Completed(msg)
            }
            Err(err) => {
                self.reusable = false;
                if proof.can_fallback_to_http() {
                    ExchangeOutcome::FallbackAllowed {
                        reason: FallbackReason::WriteFailedZeroBytesSent,
                        proof,
                    }
                } else {
                    ExchangeOutcome::FailedNoFallback {
                        detail: err.to_string(),
                        proof,
                    }
                }
            }
        }
    }

    pub async fn send_liveness_ping(&mut self, now: Instant) -> Result<(), WsCodecError> {
        // Liveness pings are control traffic and must not latch turn wire-send proofs.
        self.accounting_armed.store(false, Ordering::Release);
        self.ws.send_ping(b"ocx-ping").await?;
        self.pings_sent += 1;
        self.last_ping_at = now;
        Ok(())
    }

    pub async fn send_close(&mut self, code: u16, reason: &str) -> Result<(), WsCodecError> {
        self.reusable = false;
        self.ws.send_close(code, reason).await?;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct UpstreamDialRequest<'a> {
    pub path_and_query: &'a str,
    pub host_header: &'a str,
    pub extra_headers: &'a [(String, String)],
    pub key: UpstreamPoolKey,
}

/// Performs an RFC 6455 client upgrade over a raw stream before any turn data
/// is written, returning `FallbackAllowed` with a 0-byte proof on failure.
pub async fn dial_upstream_websocket<S>(
    mut stream: S,
    dial: UpstreamDialRequest<'_>,
    slot: TrackedSlotGuard,
    id: u64,
    now: Instant,
    cfg: &UpstreamPoolConfig,
) -> ExchangeOutcome<PooledUpstreamSocket<S>>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let zero_proof = WireSendProof::zero();
    let Ok(ws_key) = generate_ws_key() else {
        return ExchangeOutcome::FallbackAllowed {
            reason: FallbackReason::HandshakeFailed,
            proof: zero_proof,
        };
    };
    let Ok(req_bytes) = build_client_upgrade_request(
        dial.path_and_query,
        dial.host_header,
        &ws_key,
        dial.extra_headers,
    ) else {
        return ExchangeOutcome::FallbackAllowed {
            reason: FallbackReason::HandshakeFailed,
            proof: zero_proof,
        };
    };
    if stream.write_all(&req_bytes).await.is_err() || stream.flush().await.is_err() {
        return ExchangeOutcome::FallbackAllowed {
            reason: FallbackReason::HandshakeFailed,
            proof: zero_proof,
        };
    }
    let Ok(head) = read_http_head_with_timeout(&mut stream, cfg.handshake_timeout).await else {
        return ExchangeOutcome::FallbackAllowed {
            reason: FallbackReason::HandshakeFailed,
            proof: zero_proof,
        };
    };
    if let Err(err) = validate_server_upgrade_response(&head, &ws_key) {
        let reason = match err {
            WsCodecError::HandshakeRejected { status, .. } => {
                FallbackReason::HandshakeRejected(status)
            }
            _ => FallbackReason::HandshakeFailed,
        };
        return ExchangeOutcome::FallbackAllowed {
            reason,
            proof: zero_proof,
        };
    }

    let counting = CountingIo::new(stream);
    let proof_handle = Arc::clone(&counting.active_proof);
    let accounting_armed = Arc::clone(&counting.accounting_armed);
    let ws = WsStream::new(counting, Role::Client, cfg.frame_limits(), head.leftover);
    ExchangeOutcome::Completed(PooledUpstreamSocket {
        id,
        key: dial.key,
        created_at: now,
        last_ping_at: now,
        exchanges_completed: 0,
        pings_sent: 0,
        pongs_received: 0,
        ws,
        proof_handle,
        accounting_armed,
        exchange_in_flight: false,
        reusable: true,
        _slot: slot,
    })
}

struct IdleEntry<S> {
    socket: PooledUpstreamSocket<S>,
    idle_since: Instant,
}

pub enum AcquireResult<S> {
    Reused(Box<PooledUpstreamSocket<S>>),
    DialSlot { id: u64, slot: TrackedSlotGuard },
    CapacityExhausted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PoolSnapshot {
    pub tracked: usize,
    pub idle: usize,
    pub active: usize,
    pub evicted_idle_ttl: u64,
    pub evicted_max_lifetime: u64,
    pub evicted_capacity: u64,
    pub reused_hits: u64,
    pub pings_sent: u64,
    pub ping_failures: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PingSweepReport {
    pub due_checked: usize,
    pub pings_sent: usize,
    pub failed_evicted: usize,
}

struct PoolStats {
    evicted_idle_ttl: u64,
    evicted_max_lifetime: u64,
    evicted_capacity: u64,
    reused_hits: u64,
    pings_sent: u64,
    ping_failures: u64,
}

pub struct UpstreamWsPool<S, C: Clock = SystemClock> {
    cfg: UpstreamPoolConfig,
    clock: C,
    tracked: Arc<AtomicUsize>,
    next_id: AtomicU64,
    idle: Mutex<VecDeque<IdleEntry<S>>>,
    stats: Mutex<PoolStats>,
}

impl<S: AsyncRead + AsyncWrite + Unpin> UpstreamWsPool<S, SystemClock> {
    pub fn new(cfg: UpstreamPoolConfig) -> Self {
        Self::with_clock(cfg, SystemClock)
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin, C: Clock> UpstreamWsPool<S, C> {
    pub fn with_clock(cfg: UpstreamPoolConfig, clock: C) -> Self {
        Self {
            cfg,
            clock,
            tracked: Arc::new(AtomicUsize::new(0)),
            next_id: AtomicU64::new(1),
            idle: Mutex::new(VecDeque::new()),
            stats: Mutex::new(PoolStats {
                evicted_idle_ttl: 0,
                evicted_max_lifetime: 0,
                evicted_capacity: 0,
                reused_hits: 0,
                pings_sent: 0,
                ping_failures: 0,
            }),
        }
    }

    pub fn config(&self) -> UpstreamPoolConfig {
        self.cfg
    }

    pub fn now(&self) -> Instant {
        self.clock.now()
    }

    pub fn snapshot(&self) -> PoolSnapshot {
        let tracked = self.tracked.load(Ordering::Acquire);
        let idle = self.idle.lock().expect("idle lock").len();
        let stats = self.stats.lock().expect("stats lock");
        PoolSnapshot {
            tracked,
            idle,
            active: tracked.saturating_sub(idle),
            evicted_idle_ttl: stats.evicted_idle_ttl,
            evicted_max_lifetime: stats.evicted_max_lifetime,
            evicted_capacity: stats.evicted_capacity,
            reused_hits: stats.reused_hits,
            pings_sent: stats.pings_sent,
            ping_failures: stats.ping_failures,
        }
    }

    pub fn sweep_expired(&self) -> usize {
        let now = self.clock.now();
        let mut evicted = Vec::new();
        let mut ttl_count = 0u64;
        let mut age_count = 0u64;
        {
            let mut idle = self.idle.lock().expect("idle lock");
            let mut retained = VecDeque::with_capacity(idle.len());
            while let Some(entry) = idle.pop_front() {
                if now.saturating_duration_since(entry.socket.created_at) >= self.cfg.max_lifetime {
                    age_count += 1;
                    evicted.push(entry);
                } else if now.saturating_duration_since(entry.idle_since) >= self.cfg.idle_ttl {
                    ttl_count += 1;
                    evicted.push(entry);
                } else {
                    retained.push_back(entry);
                }
            }
            *idle = retained;
        }
        if ttl_count > 0 || age_count > 0 {
            let mut stats = self.stats.lock().expect("stats lock");
            stats.evicted_idle_ttl += ttl_count;
            stats.evicted_max_lifetime += age_count;
        }
        evicted.len()
    }

    pub fn acquire(&self, key: &UpstreamPoolKey) -> AcquireResult<S> {
        self.sweep_expired();
        let now = self.clock.now();
        {
            let mut idle = self.idle.lock().expect("idle lock");
            if let Some(pos) = idle.iter().position(|e| {
                &e.socket.key == key
                    && e.socket.is_reusable()
                    && now.saturating_duration_since(e.socket.created_at) < self.cfg.max_lifetime
            }) {
                let mut entry = idle.remove(pos).expect("valid index");
                entry.socket.reset_exchange_proof();
                self.stats.lock().expect("stats lock").reused_hits += 1;
                return AcquireResult::Reused(Box::new(entry.socket));
            }
        }

        if self.tracked.load(Ordering::Acquire) >= self.cfg.max_tracked_sockets {
            let popped = self.idle.lock().expect("idle lock").pop_front();
            if let Some(victim) = popped {
                self.stats.lock().expect("stats lock").evicted_capacity += 1;
                drop(victim);
            }
        }

        loop {
            let cur = self.tracked.load(Ordering::Acquire);
            if cur >= self.cfg.max_tracked_sockets {
                return AcquireResult::CapacityExhausted;
            }
            if self
                .tracked
                .compare_exchange_weak(cur, cur + 1, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                let id = self.next_id.fetch_add(1, Ordering::AcqRel);
                return AcquireResult::DialSlot {
                    id,
                    slot: TrackedSlotGuard {
                        tracked: Arc::clone(&self.tracked),
                        released: false,
                    },
                };
            }
        }
    }

    pub fn release(&self, mut socket: PooledUpstreamSocket<S>, reusable: bool) -> bool {
        let now = self.clock.now();
        socket.exchanges_completed = socket.exchanges_completed.saturating_add(1);
        let age_ok = now.saturating_duration_since(socket.created_at) < self.cfg.max_lifetime;
        let can_retain = reusable
            && socket.is_reusable()
            && age_ok
            && socket.exchanges_completed < self.cfg.max_exchanges_per_socket
            && socket.buffered_write_bytes() == 0
            && self.cfg.max_idle_reuse_sockets > 0;

        if !can_retain {
            if !age_ok {
                self.stats.lock().expect("stats lock").evicted_max_lifetime += 1;
            }
            drop(socket);
            return false;
        }

        let evicted = {
            let mut idle = self.idle.lock().expect("idle lock");
            let popped = if idle.len() >= self.cfg.max_idle_reuse_sockets {
                idle.pop_front()
            } else {
                None
            };
            idle.push_back(IdleEntry {
                socket,
                idle_since: now,
            });
            popped
        };
        if let Some(victim) = evicted {
            self.stats.lock().expect("stats lock").evicted_capacity += 1;
            drop(victim);
        }
        true
    }

    pub async fn ping_due_idle_sockets(&self) -> PingSweepReport {
        self.sweep_expired();
        let now = self.clock.now();
        let mut due = Vec::new();
        {
            let mut idle = self.idle.lock().expect("idle lock");
            let mut keep = VecDeque::with_capacity(idle.len());
            while let Some(entry) = idle.pop_front() {
                if now.saturating_duration_since(entry.socket.last_ping_at) >= self.cfg.ping_cadence
                {
                    due.push(entry);
                } else {
                    keep.push_back(entry);
                }
            }
            *idle = keep;
        }

        let due_checked = due.len();
        let mut pings_sent = 0usize;
        let mut failed_evicted = 0usize;
        let mut healthy = Vec::new();

        for mut entry in due {
            match entry.socket.send_liveness_ping(now).await {
                Ok(()) => {
                    pings_sent += 1;
                    healthy.push(entry);
                }
                Err(_) => {
                    failed_evicted += 1;
                    drop(entry);
                }
            }
        }

        if pings_sent > 0 || failed_evicted > 0 {
            let mut stats = self.stats.lock().expect("stats lock");
            stats.pings_sent += pings_sent as u64;
            stats.ping_failures += failed_evicted as u64;
        }

        if !healthy.is_empty() {
            let mut overflow_evicted = 0u64;
            {
                let mut idle = self.idle.lock().expect("idle lock");
                for entry in healthy {
                    if idle.len() < self.cfg.max_idle_reuse_sockets {
                        idle.push_back(entry);
                    } else {
                        overflow_evicted += 1;
                        drop(entry);
                    }
                }
            }
            if overflow_evicted > 0 {
                self.stats.lock().expect("stats lock").evicted_capacity += overflow_evicted;
            }
        }

        PingSweepReport {
            due_checked,
            pings_sent,
            failed_evicted,
        }
    }

    pub fn shutdown_all_idle(&self) -> usize {
        let drained: Vec<_> = self.idle.lock().expect("idle lock").drain(..).collect();
        drained.len()
    }
}
