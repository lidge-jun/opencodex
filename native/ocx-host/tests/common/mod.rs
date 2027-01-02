#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{AUTHORIZATION, CONTENT_TYPE, HOST};
use hyper::{HeaderMap, Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use ocx_host::config::{ComboConfig, ComboTarget, HostConfig, ProviderConfig};
use ocx_host::{HostState, RunningServer, start_server};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

static NEXT_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct TestHome {
    pub dir: PathBuf,
}

impl TestHome {
    pub fn new(prefix: &str) -> Self {
        let seq = NEXT_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "ocx_host_test_{prefix}_{}_{}",
            std::process::id(),
            seq
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp home");
        Self { dir }
    }
}

impl Drop for TestHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

pub struct CapturedRequest {
    pub method: String,
    pub path: String,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

pub async fn start_raw_upstream<F, Fut>(handler: F) -> u16
where
    F: Fn(TcpStream, CapturedRequest) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind raw upstream");
    let port = listener.local_addr().unwrap().port();
    let handler = Arc::new(handler);
    spawn_fixture(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let _ = stream.set_nodelay(true);
            let h = Arc::clone(&handler);
            spawn_fixture(async move {
                if let Some(req) = read_http_request(&mut stream).await {
                    h(stream, req).await;
                }
            });
        }
    });
    port
}

async fn read_http_request(stream: &mut TcpStream) -> Option<CapturedRequest> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end - 4]);
    let mut lines = head.split("\r\n");
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.to_owned();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }
    let content_len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    while buf.len() < header_end + content_len {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = buf[header_end..buf.len().min(header_end + content_len)].to_vec();
    Some(CapturedRequest {
        method,
        path,
        headers,
        body,
    })
}

pub async fn write_chunk(stream: &mut TcpStream, data: &[u8]) -> std::io::Result<()> {
    let header = format!("{:x}\r\n", data.len());
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(data).await?;
    stream.write_all(b"\r\n").await?;
    stream.flush().await
}

pub async fn finish_chunked(stream: &mut TcpStream) -> std::io::Result<()> {
    stream.write_all(b"0\r\n\r\n").await?;
    stream.flush().await
}

pub fn make_host_config(p1_port: u16, p2_port: u16) -> HostConfig {
    let mut providers = BTreeMap::new();
    providers.insert(
        "p1".to_owned(),
        ProviderConfig {
            adapter: "openai-responses".to_owned(),
            base_url: format!("http://127.0.0.1:{p1_port}/v1"),
            auth_mode: Some("key".to_owned()),
            api_key: Some("key-p1".into()),
            models: None,
            transient_retry_on_5xx: None,
            allow_private_network: Some(true),
            upstream_websocket: Some(false),
            retry_on_reset: None,
        },
    );
    providers.insert(
        "p2".to_owned(),
        ProviderConfig {
            adapter: "openai-responses".to_owned(),
            base_url: format!("http://127.0.0.1:{p2_port}/v1"),
            auth_mode: Some("key".to_owned()),
            api_key: Some("key-p2".into()),
            models: None,
            transient_retry_on_5xx: None,
            allow_private_network: Some(true),
            upstream_websocket: Some(false),
            retry_on_reset: None,
        },
    );
    let mut combos = BTreeMap::new();
    combos.insert(
        "fast".to_owned(),
        ComboConfig {
            alias: Some("combo-fast".to_owned()),
            strategy: Some("fallback".to_owned()),
            wait_for_cooldown_ms: None,
            targets: vec![
                ComboTarget {
                    provider: "p1".to_owned(),
                    model: "m1".to_owned(),
                },
                ComboTarget {
                    provider: "p2".to_owned(),
                    model: "m2".to_owned(),
                },
            ],
        },
    );
    HostConfig {
        hostname: "127.0.0.1".to_owned(),
        port: Some(0),
        default_provider: Some("p1".to_owned()),
        allow_private_network: None,
        upstream_websocket: None,
        retry_on_reset: None,
        providers,
        combos,
        dashboard_trusted_proxy: None,
        shutdown_timeout_ms: None,
    }
}

pub async fn spawn_host(home: &TestHome, config: HostConfig) -> RunningServer {
    let state = HostState::new(config, home.dir.clone(), "test-admin-token".to_owned(), 0);
    start_server(state, "127.0.0.1", 0)
        .await
        .expect("start host server")
}

pub async fn send_http(
    port: u16,
    method: Method,
    path: &str,
    auth: Option<(&str, &str)>,
    body: Option<Bytes>,
) -> (StatusCode, HeaderMap, Bytes) {
    let stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect host");
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .expect("handshake");
    spawn_fixture(async move {
        let _ = conn.await;
    });
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(HOST, format!("127.0.0.1:{port}"))
        .header(CONTENT_TYPE, "application/json");
    if let Some((hdr, val)) = auth {
        builder = builder.header(hdr, val);
    }
    let req = builder
        .body(Full::new(body.unwrap_or_default()))
        .expect("build req");
    let resp = sender.send_request(req).await.expect("send req");
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp
        .into_body()
        .collect()
        .await
        .expect("collect")
        .to_bytes();
    (status, headers, bytes)
}

pub async fn get_admin_json(port: u16, path: &str) -> serde_json::Value {
    let (status, _, body) = send_http(
        port,
        Method::GET,
        path,
        Some((AUTHORIZATION.as_str(), "Bearer test-admin-token")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "GET {path} failed: {body:?}");
    serde_json::from_slice(&body).expect("valid json")
}

/// The per-test Tokio runtime tears down outstanding loopback and cancellation fixtures.
#[expect(clippy::disallowed_methods, reason = "Test runtime owns fixture tasks")]
pub fn spawn_fixture<F>(future: F) -> tokio::task::JoinHandle<F::Output>
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    tokio::spawn(future)
}

pub mod process {
    #[expect(
        clippy::disallowed_methods,
        reason = "Launch integration test subprocesses"
    )]
    pub fn command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
        std::process::Command::new(program)
    }
}

pub fn find_bun() -> Option<PathBuf> {
    let candidates = [
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".bun/bin/bun")),
        Some(PathBuf::from("/usr/local/bin/bun")),
        Some(PathBuf::from("/usr/bin/bun")),
    ];
    for cand in candidates.into_iter().flatten() {
        if cand.is_file() {
            return Some(cand);
        }
    }
    let out = process::command("which").arg("bun").output().ok()?;
    if out.status.success() {
        let p = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if !p.is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    None
}
