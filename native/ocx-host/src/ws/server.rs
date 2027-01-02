//! Inbound WebSocket session loop and `response.create` frame state machine.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::ws::codec::{
    FrameLimits, Role, WsCodecError, WsMessage, WsStream, build_server_upgrade_response,
};
use crate::ws::handshake::{DEFAULT_HANDSHAKE_TIMEOUT, read_http_head_with_timeout};
use crate::ws::json_budget::{
    MAX_JSON_BODY_CONTAINERS, count_json_containers, json_container_limit_message,
};
pub use crate::ws::preflight::{
    AdmittedUpgrade, AuthOutcome, AuthVerifier, HEADER_CLIENT_REQUEST_ID, HEADER_RESPONSES_LITE,
    HEADER_TURN_METADATA, HEADER_TURN_STATE, MAX_TRACKED_CODEX_WEBSOCKETS, MAX_WS_FRAME_BYTES,
    MAX_WS_WRITE_BUFFER_BYTES, METADATA_RESPONSES_LITE_KEY, MetadataHeaderError, ShutdownReport,
    UpgradePreflightConfig, UpgradePreflightRejection, UpgradePreflightRequest, WsRegistry,
    WsSlotLease, build_turn_forward_headers, build_warmup_completion_frames, build_ws_error_frame,
    evaluate_upgrade_preflight, select_forward_headers,
};

#[derive(Debug, Clone)]
pub struct InboundTurnRequest {
    pub turn_id: u64,
    pub payload: Map<String, Value>,
    pub headers: BTreeMap<String, String>,
    pub cancel: CancellationToken,
}

struct OutboundTurnFrame {
    turn_id: u64,
    text: String,
    byte_len: usize,
}

#[derive(Clone)]
pub struct TurnFrameSender {
    turn_id: u64,
    tx: mpsc::Sender<OutboundTurnFrame>,
    queued_bytes: Arc<AtomicUsize>,
    max_write_buffer_bytes: usize,
}

impl TurnFrameSender {
    pub fn turn_id(&self) -> u64 {
        self.turn_id
    }

    pub async fn send_text(&self, text: String) -> Result<(), WsCodecError> {
        let len = text.len();
        loop {
            let cur = self.queued_bytes.load(Ordering::Acquire);
            let next = cur.saturating_add(len);
            if next > self.max_write_buffer_bytes {
                return Err(WsCodecError::WriteBufferExceeded {
                    attempted: next,
                    max: self.max_write_buffer_bytes,
                });
            }
            if self
                .queued_bytes
                .compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                break;
            }
        }
        let msg = OutboundTurnFrame {
            turn_id: self.turn_id,
            text,
            byte_len: len,
        };
        if self.tx.send(msg).await.is_err() {
            self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
            return Err(WsCodecError::UnexpectedEof);
        }
        Ok(())
    }
}

pub type TurnFuture = Pin<Box<dyn Future<Output = ()> + Send>>;

pub trait InboundTurnHandler: Send + Sync + 'static {
    fn handle_turn(&self, req: InboundTurnRequest, sender: TurnFrameSender) -> TurnFuture;
}

#[derive(Debug, Clone)]
pub struct WsConnectionConfig {
    pub max_frame_bytes: usize,
    pub max_write_buffer_bytes: usize,
    pub max_json_containers: usize,
    pub handshake_timeout: Duration,
    pub shutdown_close_wait: Duration,
}

impl Default for WsConnectionConfig {
    fn default() -> Self {
        Self {
            max_frame_bytes: MAX_WS_FRAME_BYTES,
            max_write_buffer_bytes: MAX_WS_WRITE_BUFFER_BYTES,
            max_json_containers: MAX_JSON_BODY_CONTAINERS,
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
            shutdown_close_wait: Duration::from_millis(250),
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SessionMetrics {
    pub superseded_frames_dropped: u64,
    pub unparseable_frames_ignored: u64,
    pub revoked_frames_rejected: u64,
    pub close_frame_sent: bool,
    pub close_ack_received: bool,
}

/// Accepts an HTTP/1.1 upgrade over a stream, enforcing exact preflight order
/// and returning either an admitted session or writing the HTTP rejection.
pub async fn accept_inbound_websocket<S>(
    mut stream: S,
    preflight_cfg: &UpgradePreflightConfig,
    conn_cfg: WsConnectionConfig,
    registry: Arc<WsRegistry>,
    auth: Arc<dyn AuthVerifier>,
) -> Result<Option<WsConnectionSession<S>>, WsCodecError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let head = read_http_head_with_timeout(&mut stream, conn_cfg.handshake_timeout).await?;
    let preflight_req = UpgradePreflightRequest::from_http_head(&head)?;
    match evaluate_upgrade_preflight(&preflight_req, preflight_cfg, &registry, auth.as_ref()) {
        Ok(admitted) => {
            let resp = build_server_upgrade_response(&admitted.sec_websocket_key);
            stream.write_all(&resp).await?;
            stream.flush().await?;
            let limits = FrameLimits {
                max_frame_bytes: conn_cfg.max_frame_bytes,
                max_message_bytes: conn_cfg.max_frame_bytes,
                max_outbound_frame_bytes: conn_cfg.max_write_buffer_bytes,
                max_write_buffer_bytes: conn_cfg.max_write_buffer_bytes,
            };
            let ws = WsStream::new(stream, Role::Server, limits, head.leftover);
            Ok(Some(WsConnectionSession::new(
                ws, admitted, conn_cfg, registry, auth,
            )))
        }
        Err(rejection) => {
            stream.write_all(&rejection.to_http_bytes()).await?;
            stream.flush().await?;
            Ok(None)
        }
    }
}

pub struct WsConnectionSession<S> {
    ws: WsStream<S>,
    admitted: AdmittedUpgrade,
    cfg: WsConnectionConfig,
    registry: Arc<WsRegistry>,
    auth: Arc<dyn AuthVerifier>,
    current_turn_id: u64,
    active_cancel: Option<CancellationToken>,
    has_dispatched_turn: bool,
    last_model: Option<String>,
    closing: bool,
    metrics: SessionMetrics,
}

impl<S: AsyncRead + AsyncWrite + Unpin> WsConnectionSession<S> {
    pub fn new(
        ws: WsStream<S>,
        admitted: AdmittedUpgrade,
        cfg: WsConnectionConfig,
        registry: Arc<WsRegistry>,
        auth: Arc<dyn AuthVerifier>,
    ) -> Self {
        Self {
            ws,
            admitted,
            cfg,
            registry,
            auth,
            current_turn_id: 0,
            active_cancel: None,
            has_dispatched_turn: false,
            last_model: None,
            closing: false,
            metrics: SessionMetrics::default(),
        }
    }

    pub async fn run<H: InboundTurnHandler>(
        mut self,
        handler: Arc<H>,
    ) -> Result<SessionMetrics, WsCodecError> {
        let (outbound_tx, mut outbound_rx) = mpsc::channel::<OutboundTurnFrame>(64);
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        let mut shutdown_rx = self.registry.subscribe_shutdown();
        let mut reclaim_rx = self.admitted.lease.take_reclaim_rx();
        let mut turn_tasks: JoinSet<u64> = JoinSet::new();
        let mut skip_close_ack_wait = false;

        loop {
            tokio::select! {
                biased;

                shutting_down = async { shutdown_rx.wait_for(|&v| v).await.is_ok() }, if !self.closing => {
                    if shutting_down {
                        self.initiate_close(1001, "server shutting down").await;
                        break;
                    }
                }

                reclaimed = async {
                    if let Some(rx) = reclaim_rx.as_mut() {
                        rx.wait_for(|&v| v).await.is_ok()
                    } else {
                        std::future::pending::<bool>().await
                    }
                }, if !self.closing => {
                    if reclaimed {
                        self.initiate_close(1001, "Idle Responses connection reclaimed").await;
                        break;
                    }
                }

                Some(finished) = turn_tasks.join_next(), if !turn_tasks.is_empty() => {
                    if let Ok(finished_id) = finished && finished_id == self.current_turn_id {
                        self.active_cancel = None;
                        self.registry.mark_idle(self.admitted.lease.id());
                    }
                }

                Some(frame) = outbound_rx.recv() => {
                    queued_bytes.fetch_sub(frame.byte_len, Ordering::AcqRel);
                    if frame.turn_id != self.current_turn_id {
                        self.metrics.superseded_frames_dropped += 1;
                        continue;
                    }
                    if let Err(err) = self.ws.send_text(&frame.text).await {
                        self.cancel_active_turn();
                        return Err(err);
                    }
                }

                read_res = self.ws.read_message() => {
                    match read_res {
                        Ok(None) => break,
                        Ok(Some(WsMessage::Ping(payload))) => {
                            let _ = self.ws.send_pong(&payload).await;
                        }
                        Ok(Some(WsMessage::Pong(_))) => {}
                        Ok(Some(WsMessage::Close(_))) => {
                            self.metrics.close_ack_received = true;
                            self.registry.record_close_ack();
                            if !self.closing {
                                self.initiate_close(1000, "normal closure").await;
                            }
                            break;
                        }
                        Ok(Some(WsMessage::Binary(bytes))) => {
                            if self.handle_raw_payload(&bytes, &handler, &outbound_tx, &queued_bytes, &mut turn_tasks).await? {
                                break;
                            }
                        }
                        Ok(Some(WsMessage::Text(text))) => {
                            if self.handle_raw_payload(text.as_bytes(), &handler, &outbound_tx, &queued_bytes, &mut turn_tasks).await? {
                                break;
                            }
                        }
                        Err(WsCodecError::FrameTooLarge { .. } | WsCodecError::MessageTooLarge { .. }) => {
                            let err_frame = build_ws_error_frame(
                                413,
                                json!({
                                    "type": "invalid_request_error",
                                    "message": "WebSocket response.create frame is too large",
                                }),
                                None,
                            );
                            let _ = self.ws.send_text(&err_frame).await;
                            self.initiate_close(1009, "message too large").await;
                            skip_close_ack_wait = true;
                            break;
                        }
                        Err(WsCodecError::InvalidUtf8) => {
                            self.initiate_close(1007, "invalid utf-8").await;
                            skip_close_ack_wait = true;
                            break;
                        }
                        Err(WsCodecError::Protocol(_)) => {
                            self.initiate_close(1002, "protocol error").await;
                            skip_close_ack_wait = true;
                            break;
                        }
                        Err(WsCodecError::UnexpectedEof) => break,
                        Err(err) => {
                            self.cancel_active_turn();
                            return Err(err);
                        }
                    }
                }
            }
        }

        if self.closing && !self.metrics.close_ack_received && !skip_close_ack_wait {
            let _ =
                tokio::time::timeout(self.cfg.shutdown_close_wait, self.await_close_ack()).await;
        }
        self.cancel_active_turn();
        turn_tasks.abort_all();
        while turn_tasks.join_next().await.is_some() {}
        self.admitted.lease.release();
        Ok(self.metrics)
    }

    async fn handle_raw_payload<H: InboundTurnHandler>(
        &mut self,
        raw: &[u8],
        handler: &Arc<H>,
        outbound_tx: &mpsc::Sender<OutboundTurnFrame>,
        queued_bytes: &Arc<AtomicUsize>,
        turn_tasks: &mut JoinSet<u64>,
    ) -> Result<bool, WsCodecError> {
        if self.closing {
            return Ok(false);
        }
        if raw.len() > self.cfg.max_frame_bytes {
            let err_frame = build_ws_error_frame(
                413,
                json!({
                    "type": "invalid_request_error",
                    "message": "WebSocket response.create frame is too large",
                }),
                None,
            );
            let _ = self.ws.send_text(&err_frame).await;
            self.initiate_close(1009, "message too large").await;
            return Ok(true);
        }

        if count_json_containers(raw, 0, self.cfg.max_json_containers).is_none() {
            let err_frame = build_ws_error_frame(
                413,
                json!({
                    "type": "invalid_request_error",
                    "code": "inbound_body_too_large",
                    "message": json_container_limit_message(self.cfg.max_json_containers),
                }),
                None,
            );
            self.ws.send_text(&err_frame).await?;
            return Ok(false);
        }

        let Ok(Value::Object(frame)) = serde_json::from_slice::<Value>(raw) else {
            self.metrics.unparseable_frames_ignored += 1;
            return Ok(false);
        };

        let frame_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
        if frame_type == "response.processed" {
            return Ok(false);
        }

        // Revoked keys cannot start new turns; any already-running turn finishes cleanly.
        if !self
            .auth
            .is_principal_active(self.admitted.principal_id.as_deref())
        {
            self.metrics.revoked_frames_rejected += 1;
            let err_frame = build_ws_error_frame(
                401,
                json!({
                    "message": "opencodex API key required",
                    "type": "authentication_error",
                    "code": "invalid_api_key",
                }),
                None,
            );
            self.ws.send_text(&err_frame).await?;
            return Ok(false);
        }

        if frame_type == "response.cancel" {
            if self.active_cancel.is_some() {
                self.current_turn_id = self.current_turn_id.saturating_add(1);
                self.cancel_active_turn();
                self.registry.mark_idle(self.admitted.lease.id());
            }
            return Ok(false);
        }

        if frame_type != "response.create" {
            return Ok(false);
        }

        self.cancel_active_turn();
        self.current_turn_id = self.current_turn_id.saturating_add(1);
        let turn_id = self.current_turn_id;

        if frame.get("generate").and_then(Value::as_bool) == Some(false) {
            for payload in build_warmup_completion_frames(&frame) {
                if self.current_turn_id != turn_id {
                    return Ok(false);
                }
                self.ws.send_text(&payload).await?;
            }
            self.registry.mark_idle(self.admitted.lease.id());
            return Ok(false);
        }

        let headers = match build_turn_forward_headers(
            &self.admitted.base_forward_headers,
            &frame,
            self.has_dispatched_turn,
            self.last_model.as_deref(),
        ) {
            Ok(h) => h,
            Err(err) => {
                let err_frame = build_ws_error_frame(
                    400,
                    json!({
                        "type": "invalid_request_error",
                        "code": "invalid_request",
                        "message": err.to_string(),
                    }),
                    None,
                );
                self.ws.send_text(&err_frame).await?;
                return Ok(false);
            }
        };

        self.has_dispatched_turn = true;
        if let Some(model) = frame.get("model").and_then(Value::as_str) {
            self.last_model = Some(model.to_owned());
        }

        let mut payload = frame;
        payload.remove("type");
        payload.insert("stream".to_owned(), Value::Bool(true));

        let cancel = CancellationToken::new();
        self.active_cancel = Some(cancel.clone());
        self.registry.mark_active(self.admitted.lease.id());

        let sender = TurnFrameSender {
            turn_id,
            tx: outbound_tx.clone(),
            queued_bytes: Arc::clone(queued_bytes),
            max_write_buffer_bytes: self.cfg.max_write_buffer_bytes,
        };
        let req = InboundTurnRequest {
            turn_id,
            payload,
            headers,
            cancel,
        };
        let fut = handler.handle_turn(req, sender);
        turn_tasks.spawn(async move {
            fut.await;
            turn_id
        });
        Ok(false)
    }

    fn cancel_active_turn(&mut self) {
        if let Some(cancel) = self.active_cancel.take() {
            cancel.cancel();
        }
    }

    async fn initiate_close(&mut self, code: u16, reason: &str) {
        if self.closing {
            return;
        }
        self.closing = true;
        self.cancel_active_turn();
        if self.ws.send_close(code, reason).await.is_ok() {
            self.metrics.close_frame_sent = true;
            self.registry.record_close_sent();
        }
    }

    async fn await_close_ack(&mut self) {
        while let Ok(Some(msg)) = self.ws.read_message().await {
            if matches!(msg, WsMessage::Close(_)) {
                self.metrics.close_ack_received = true;
                self.registry.record_close_ack();
                break;
            }
        }
    }
}
