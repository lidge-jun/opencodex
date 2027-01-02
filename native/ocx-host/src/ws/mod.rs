//! Self-contained RFC 6455 WebSocket data plane for `ocx-host`.

pub mod codec;
pub mod fallback_gate;
pub mod handshake;
pub mod json_budget;
pub mod preflight;
pub mod server;
pub mod upstream_pool;

pub use codec::{
    CloseFrame, FrameLimits, Opcode, Role, WsCodecError, WsMessage, WsStream, compute_accept_key,
    generate_ws_key,
};
pub use json_budget::{
    JsonContainerCounter, MAX_JSON_BODY_CONTAINERS, count_json_containers,
    exceeds_json_container_limit,
};
pub use server::{
    AuthOutcome, AuthVerifier, InboundTurnHandler, InboundTurnRequest,
    MAX_TRACKED_CODEX_WEBSOCKETS, MAX_WS_FRAME_BYTES, MAX_WS_WRITE_BUFFER_BYTES, SessionMetrics,
    ShutdownReport, TurnFrameSender, UpgradePreflightConfig, UpgradePreflightRejection,
    UpgradePreflightRequest, WsConnectionConfig, WsConnectionSession, WsRegistry,
    accept_inbound_websocket, build_turn_forward_headers, build_warmup_completion_frames,
    build_ws_error_frame, evaluate_upgrade_preflight,
};
pub use upstream_pool::{
    AcquireResult, Clock, CountingIo, ExchangeError, ExchangeOutcome, FallbackBlockReason,
    FallbackDecision, FallbackReason, MAX_UPSTREAM_IDLE_REUSE_SOCKETS,
    MAX_UPSTREAM_TRACKED_SOCKETS, ManualClock, PingSweepReport, PoolSnapshot, PooledUpstreamSocket,
    SystemClock, TrackedSlotGuard, UPSTREAM_CHUNK_CAP_BYTES, UPSTREAM_IDLE_TTL,
    UPSTREAM_MAX_LIFETIME, UPSTREAM_PING_CADENCE, UPSTREAM_WRITE_QUEUE_CAP_BYTES,
    UpstreamDialRequest, UpstreamPoolConfig, UpstreamPoolKey, UpstreamWsPool, WireSendProof,
    dial_upstream_websocket, execute_with_http_fallback,
};
