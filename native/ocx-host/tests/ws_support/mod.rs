#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use ocx_host::ws::codec::{
    FrameLimits, Role, WsCodecError, WsMessage, WsStream, build_client_upgrade_request,
    build_server_upgrade_response, generate_ws_key, read_http_head,
    validate_server_upgrade_response,
};
use ocx_host::ws::server::{
    AuthOutcome, AuthVerifier, InboundTurnHandler, InboundTurnRequest, SessionMetrics,
    TurnFrameSender, TurnFuture, UpgradePreflightConfig, UpgradePreflightRequest,
    WsConnectionConfig, WsRegistry, accept_inbound_websocket,
};
use ocx_host::ws::upstream_pool::{
    AcquireResult, ExchangeOutcome, ManualClock, PooledUpstreamSocket, UpstreamDialRequest,
    UpstreamPoolKey, UpstreamWsPool, dial_upstream_websocket,
};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf, duplex};
use tokio::sync::Notify;
use tokio::task::JoinSet;

pub struct MapAuthVerifier {
    keys: Mutex<HashMap<String, (String, bool, bool)>>,
}

impl MapAuthVerifier {
    pub fn new() -> Arc<Self> {
        let mut keys = HashMap::new();
        keys.insert(
            "sk-live".to_owned(),
            ("principal-1".to_owned(), true, false),
        );
        keys.insert(
            "sk-forbid".to_owned(),
            ("principal-2".to_owned(), true, true),
        );
        Arc::new(Self {
            keys: Mutex::new(keys),
        })
    }

    pub fn revoke(&self, principal_id: &str) {
        for (pid, active, _) in self.keys.lock().unwrap().values_mut() {
            if pid == principal_id {
                *active = false;
            }
        }
    }
}

impl AuthVerifier for MapAuthVerifier {
    fn verify_upgrade(&self, headers: &[(String, String)]) -> AuthOutcome {
        let token = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("x-opencodex-api-key"))
            .map(|(_, v)| v.trim().to_owned())
            .or_else(|| {
                headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                    .and_then(|(_, v)| v.trim().strip_prefix("Bearer "))
                    .map(|t| t.trim().to_owned())
            });
        let Some(token) = token else {
            return AuthOutcome::Unauthorized {
                message: "opencodex API key required".to_owned(),
            };
        };
        match self.keys.lock().unwrap().get(&token) {
            Some((pid, true, false)) => AuthOutcome::Allowed {
                principal_id: Some(pid.clone()),
            },
            Some((_, true, true)) => AuthOutcome::Forbidden {
                message: "key lacks websocket scope".to_owned(),
            },
            _ => AuthOutcome::Unauthorized {
                message: "opencodex API key required".to_owned(),
            },
        }
    }

    fn is_principal_active(&self, principal_id: Option<&str>) -> bool {
        let Some(pid) = principal_id else {
            return true;
        };
        self.keys
            .lock()
            .unwrap()
            .values()
            .any(|(id, active, forbidden)| id == pid && *active && !*forbidden)
    }
}

pub fn ws_req(
    host: &str,
    origin: &str,
    api_key: Option<&str>,
    ws_key: &str,
) -> UpgradePreflightRequest {
    let mut headers = vec![
        ("Host".to_owned(), host.to_owned()),
        ("Origin".to_owned(), origin.to_owned()),
        ("Upgrade".to_owned(), "websocket".to_owned()),
        ("Connection".to_owned(), "Upgrade".to_owned()),
        ("Sec-WebSocket-Version".to_owned(), "13".to_owned()),
        ("Sec-WebSocket-Key".to_owned(), ws_key.to_owned()),
    ];
    if let Some(k) = api_key {
        headers.push(("x-opencodex-api-key".to_owned(), k.to_owned()));
    }
    UpgradePreflightRequest {
        method: "GET".to_owned(),
        path: "/v1/responses".to_owned(),
        headers,
    }
}

pub fn preflight_cfg(enabled: bool, max_sockets: usize) -> UpgradePreflightConfig {
    UpgradePreflightConfig {
        websockets_enabled: enabled,
        max_sockets,
        require_loopback_host: true,
    }
}

pub async fn client_upgrade(
    mut client: DuplexStream,
    extras: &[(&str, &str)],
) -> Result<WsStream<DuplexStream>, WsCodecError> {
    let key = generate_ws_key()?;
    let hdrs: Vec<_> = extras
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    let req = build_client_upgrade_request("/v1/responses", "127.0.0.1:8080", &key, &hdrs)?;
    client.write_all(&req).await?;
    client.flush().await?;
    let head = read_http_head(&mut client).await?;
    validate_server_upgrade_response(&head, &key)?;
    Ok(WsStream::new(
        client,
        Role::Client,
        FrameLimits::default(),
        head.leftover,
    ))
}

pub async fn send_json(ws: &mut WsStream<DuplexStream>, val: Value) {
    ws.send_text(&val.to_string()).await.unwrap();
}

pub async fn read_json(ws: &mut WsStream<DuplexStream>) -> Value {
    match ws.read_message().await.unwrap().unwrap() {
        WsMessage::Text(t) => serde_json::from_str(&t).unwrap(),
        other => panic!("expected text frame, got {other:?}"),
    }
}

pub async fn accept_upstream_101(mut server: DuplexStream) -> WsStream<DuplexStream> {
    let head = read_http_head(&mut server).await.unwrap();
    let key = head.header("sec-websocket-key").unwrap().to_owned();
    server
        .write_all(&build_server_upgrade_response(&key))
        .await
        .unwrap();
    server.flush().await.unwrap();
    WsStream::new(server, Role::Server, FrameLimits::default(), head.leftover)
}

pub fn pool_key(tag: &str) -> UpstreamPoolKey {
    UpstreamPoolKey {
        destination_url: "wss://chatgpt.com/backend-api/codex/responses".to_owned(),
        account_id: format!("acct-{tag}"),
        caller_scope: "caller-a".to_owned(),
        provider_name: "openai-codex".to_owned(),
        route_tag: "direct".to_owned(),
    }
}

pub async fn dial_duplex(
    pool: &UpstreamWsPool<DuplexStream, ManualClock>,
    key: UpstreamPoolKey,
    tasks: &mut JoinSet<WsStream<DuplexStream>>,
) -> PooledUpstreamSocket<DuplexStream> {
    let AcquireResult::DialSlot { id, slot } = pool.acquire(&key) else {
        panic!("expected dial slot");
    };
    let (client, server) = duplex(128 * 1024);
    tasks.spawn(accept_upstream_101(server));
    let dial = UpstreamDialRequest {
        path_and_query: "/backend-api/codex/responses",
        host_header: "chatgpt.com",
        extra_headers: &[],
        key,
    };
    match dial_upstream_websocket(client, dial, slot, id, pool.now(), &pool.config()).await {
        ExchangeOutcome::Completed(sock) => sock,
        _ => panic!("expected 101"),
    }
}

pub struct TurnDriver {
    pub turn1_started: Arc<Notify>,
    pub turn1_release: Arc<Notify>,
    pub turn1_cancelled: Arc<AtomicBool>,
    pub headers: Arc<Mutex<Vec<BTreeMap<String, String>>>>,
    pub calls: Arc<AtomicUsize>,
}

impl TurnDriver {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            turn1_started: Arc::new(Notify::new()),
            turn1_release: Arc::new(Notify::new()),
            turn1_cancelled: Arc::new(AtomicBool::new(false)),
            headers: Arc::new(Mutex::new(Vec::new())),
            calls: Arc::new(AtomicUsize::new(0)),
        })
    }
}

impl InboundTurnHandler for TurnDriver {
    fn handle_turn(&self, req: InboundTurnRequest, sender: TurnFrameSender) -> TurnFuture {
        let started = Arc::clone(&self.turn1_started);
        let release = Arc::clone(&self.turn1_release);
        let cancelled = Arc::clone(&self.turn1_cancelled);
        let headers = Arc::clone(&self.headers);
        let calls = Arc::clone(&self.calls);
        Box::pin(async move {
            calls.fetch_add(1, Ordering::AcqRel);
            headers.lock().unwrap().push(req.headers);
            if req.turn_id == 1 {
                let _ = sender
                    .send_text(json!({"type":"response.output_text.delta","turn":1}).to_string())
                    .await;
                started.notify_one();
                tokio::select! {
                    _ = req.cancel.cancelled() => cancelled.store(true, Ordering::Release),
                    _ = release.notified() => {}
                }
                let _ = sender
                    .send_text(
                        json!({"type":"response.output_text.delta","turn":1,"late":true})
                            .to_string(),
                    )
                    .await;
                let _ = sender
                    .send_text(json!({"type":"response.completed","turn":1}).to_string())
                    .await;
            } else {
                let _ = sender
                    .send_text(
                        json!({"type":"response.output_text.delta","turn":req.turn_id}).to_string(),
                    )
                    .await;
                let _ = sender
                    .send_text(json!({"type":"response.completed","turn":req.turn_id}).to_string())
                    .await;
            }
        })
    }
}

pub fn spawn_session(
    tasks: &mut JoinSet<SessionMetrics>,
    server_io: DuplexStream,
    preflight: UpgradePreflightConfig,
    conn_cfg: WsConnectionConfig,
    registry: Arc<WsRegistry>,
    auth: Arc<dyn AuthVerifier>,
    handler: Arc<TurnDriver>,
) {
    tasks.spawn(async move {
        accept_inbound_websocket(server_io, &preflight, conn_cfg, registry, auth)
            .await
            .unwrap()
            .unwrap()
            .run(handler)
            .await
            .unwrap()
    });
}

pub struct PartialWriteFailStream {
    pub inner: DuplexStream,
    pub armed: Arc<AtomicBool>,
    pub fail_after_bytes: usize,
    pub written_since_arm: usize,
}

impl AsyncRead for PartialWriteFailStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for PartialWriteFailStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if !self.armed.load(Ordering::Acquire) {
            return Pin::new(&mut self.inner).poll_write(cx, buf);
        }
        if self.written_since_arm >= self.fail_after_bytes {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::ConnectionReset,
                "injected wire reset",
            )));
        }
        let allow = (self.fail_after_bytes - self.written_since_arm).min(buf.len());
        match Pin::new(&mut self.inner).poll_write(cx, &buf[..allow]) {
            Poll::Ready(Ok(n)) => {
                self.written_since_arm += n;
                Poll::Ready(Ok(n))
            }
            other => other,
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

pub async fn dial_partial_fail(
    pool: &UpstreamWsPool<PartialWriteFailStream, ManualClock>,
    key: UpstreamPoolKey,
    stream: DuplexStream,
    armed: Arc<AtomicBool>,
    fail_after_bytes: usize,
) -> ExchangeOutcome<PooledUpstreamSocket<PartialWriteFailStream>> {
    let AcquireResult::DialSlot { id, slot } = pool.acquire(&key) else {
        panic!("slot");
    };
    let io = PartialWriteFailStream {
        inner: stream,
        armed,
        fail_after_bytes,
        written_since_arm: 0,
    };
    let dial = UpstreamDialRequest {
        path_and_query: "/backend-api/codex/responses",
        host_header: "chatgpt.com",
        extra_headers: &[],
        key,
    };
    dial_upstream_websocket(io, dial, slot, id, pool.now(), &pool.config()).await
}
