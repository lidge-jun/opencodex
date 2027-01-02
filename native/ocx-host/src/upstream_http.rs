use std::fmt;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HOST, HeaderValue};
use hyper::{HeaderMap, Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use rustls::pki_types::ServerName;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpStream, lookup_host};
use tokio::sync::Semaphore;
use tokio::time::{Instant, timeout_at};
use tokio_rustls::{TlsConnector, rustls};
use tokio_util::sync::CancellationToken;

use crate::secret::{redact_text, redact_url_userinfo};
use crate::security::{is_restricted_hostname, is_restricted_ip};

mod pool;
pub use pool::AbortOnDrop;
use pool::{Connection, Pool};

const MAX_ACTIVE: usize = 256;
const FINISH_TIMEOUT: Duration = Duration::from_millis(75);
const MAX_UPSTREAM_BODY_BYTES: usize = 32 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const UPSTREAM_HEADER_TIMEOUT: Duration = Duration::from_secs(60);
const UPSTREAM_BODY_TIMEOUT: Duration = Duration::from_secs(60);

pub enum UpstreamError {
    InvalidUrl(String),
    Connect(String),
    Protocol(String),
    /// CR#17: Failure after HTTP/1.1 request write may have reached upstream;
    /// callers must seal non-replayable when `retryOnReset` is disabled.
    AmbiguousSend(String),
    Cancelled,
}

impl fmt::Debug for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidUrl(msg) => write!(f, "InvalidUrl({:?})", redact_text(msg)),
            Self::Connect(msg) => write!(f, "Connect({:?})", redact_text(msg)),
            Self::Protocol(msg) => write!(f, "Protocol({:?})", redact_text(msg)),
            Self::AmbiguousSend(msg) => write!(f, "AmbiguousSend({:?})", redact_text(msg)),
            Self::Cancelled => f.write_str("Cancelled"),
        }
    }
}

impl fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidUrl(msg) => write!(f, "invalid upstream url: {}", redact_text(msg)),
            Self::Connect(msg) => write!(f, "upstream connect error: {}", redact_text(msg)),
            Self::Protocol(msg) => write!(f, "upstream http error: {}", redact_text(msg)),
            Self::AmbiguousSend(msg) => write!(f, "upstream post-send error: {}", redact_text(msg)),
            Self::Cancelled => write!(f, "upstream request cancelled"),
        }
    }
}

impl std::error::Error for UpstreamError {}

#[derive(Clone, PartialEq, Eq)]
pub struct ParsedHttpUrl {
    pub https: bool,
    pub host: String,
    pub port: u16,
    pub host_header: String,
    pub path_and_query: String,
}

impl fmt::Debug for ParsedHttpUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let scheme = if self.https { "https" } else { "http" };
        let sanitized_path = redact_url_userinfo(&format!(
            "{scheme}://{}{}",
            self.host_header, self.path_and_query
        ));
        f.debug_struct("ParsedHttpUrl")
            .field("https", &self.https)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("host_header", &self.host_header)
            .field("url", &sanitized_path)
            .finish()
    }
}

pub fn build_responses_url(base_url: &str) -> Result<ParsedHttpUrl, UpstreamError> {
    let trimmed = base_url.trim();
    let safe_url = redact_url_userinfo(trimmed);
    if trimmed.contains('#') {
        return Err(UpstreamError::InvalidUrl(format!(
            "URI fragment not allowed in '{safe_url}'"
        )));
    }
    let (https, default_port, rest) = if let Some(rest) = trimmed.strip_prefix("https://") {
        (true, 443, rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        (false, 80, rest)
    } else {
        return Err(UpstreamError::InvalidUrl("unsupported scheme".to_owned()));
    };
    // CR#21: Separate authority at first `/` OR `?` so `http://host?q=1` splits cleanly.
    let (authority, raw_path) = match rest.find(['/', '?']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err(UpstreamError::InvalidUrl(format!(
            "missing host in '{safe_url}'"
        )));
    }

    let (host, port) = parse_authority(authority, default_port)?;
    if https && ServerName::try_from(host.as_str()).is_err() {
        return Err(UpstreamError::InvalidUrl(
            "invalid TLS server name".to_owned(),
        ));
    }
    let host_header = if port == default_port {
        if host.contains(':') {
            format!("[{host}]")
        } else {
            host.clone()
        }
    } else if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };

    let (raw_path_only, query) = match raw_path.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw_path, None),
    };
    let base_path = raw_path_only.trim_end_matches('/');
    let mut path_and_query = if base_path.ends_with("/responses") {
        base_path.to_owned()
    } else if base_path.is_empty() {
        "/responses".to_owned()
    } else {
        format!("{base_path}/responses")
    };
    if let Some(q) = query
        && !q.is_empty()
    {
        path_and_query.push('?');
        path_and_query.push_str(q);
    }

    // CR-R2#2: Validate final origin-form HTTP request target & Host header upfront so
    // unusable URLs (raw spaces, fragments, control chars, `//authority`) fail closed.
    let valid_origin_target = !path_and_query.starts_with("//")
        && !path_and_query.bytes().any(|b| b <= 0x20 || b == 0x7f)
        && hyper::Uri::try_from(path_and_query.as_str())
            .is_ok_and(|u| u.scheme().is_none() && u.authority().is_none());
    if !valid_origin_target {
        return Err(UpstreamError::InvalidUrl(format!(
            "invalid HTTP request target in '{safe_url}'"
        )));
    }
    if HeaderValue::from_str(&host_header).is_err() {
        return Err(UpstreamError::InvalidUrl(format!(
            "invalid Host header in '{safe_url}'"
        )));
    }

    Ok(ParsedHttpUrl {
        https,
        host,
        port,
        host_header,
        path_and_query,
    })
}

fn parse_authority(authority: &str, default_port: u16) -> Result<(String, u16), UpstreamError> {
    let safe_auth = redact_url_userinfo(authority);
    if authority.contains('@') || authority.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(UpstreamError::InvalidUrl(format!(
            "invalid authority '{safe_auth}'"
        )));
    }
    if let Some(bracketed) = authority.strip_prefix('[') {
        let end = bracketed
            .find(']')
            .ok_or_else(|| UpstreamError::InvalidUrl(format!("malformed IPv6 '{safe_auth}'")))?;
        let host = bracketed[..end].to_owned();
        // CR-R2#9: Reject empty bracketed host such as `http://[]?region=us`.
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(UpstreamError::InvalidUrl(format!(
                "invalid bracketed host in '{safe_auth}'"
            )));
        }
        let after = &bracketed[end + 1..];
        let port = if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .map_err(|_| UpstreamError::InvalidUrl(format!("invalid port in '{safe_auth}'")))?
        } else if after.is_empty() {
            default_port
        } else {
            return Err(UpstreamError::InvalidUrl(format!(
                "invalid authority '{safe_auth}'"
            )));
        };
        return Ok((host, port));
    }

    match authority.rsplit_once(':') {
        Some((host, port_str)) => {
            if host.is_empty() {
                return Err(UpstreamError::InvalidUrl(format!(
                    "missing host in '{safe_auth}'"
                )));
            }
            let port = port_str
                .parse::<u16>()
                .map_err(|_| UpstreamError::InvalidUrl(format!("invalid port in '{safe_auth}'")))?;
            Ok((host.to_owned(), port))
        }
        None => Ok((authority.to_owned(), default_port)),
    }
}

pub struct UpstreamResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Incoming,
    pub _conn_guard: AbortOnDrop,
}

impl UpstreamResponse {
    pub fn is_event_stream(&self) -> bool {
        // CR#22: Match only the media type before `;`, not parameters.
        self.headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| {
                ct.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("text/event-stream")
            })
    }

    pub fn should_retry_header(&self) -> Option<&str> {
        self.headers
            .get("x-should-retry")
            .and_then(|v| v.to_str().ok())
    }

    pub async fn collect_bytes(
        mut self,
        cancel: &CancellationToken,
    ) -> Result<Bytes, UpstreamError> {
        let limited = Limited::new(self.body, MAX_UPSTREAM_BODY_BYTES);
        let collected = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
            res = tokio::time::timeout(UPSTREAM_BODY_TIMEOUT, limited.collect()) => {
                match res {
                    Ok(Ok(c)) => c,
                    Ok(Err(err)) => {
                        if err.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
                            return Err(UpstreamError::Protocol(
                                "upstream response body exceeded 32 MiB limit".to_owned(),
                            ));
                        }
                        return Err(UpstreamError::Protocol(err.to_string()));
                    }
                    Err(_) => return Err(UpstreamError::Protocol("upstream body read timed out".to_owned())),
                }
            }
        };
        let _ = tokio::time::timeout(FINISH_TIMEOUT, self._conn_guard.release(cancel)).await;
        Ok(collected.to_bytes())
    }

    pub async fn finish_stream(&mut self, cancel: &CancellationToken) {
        let finish = async {
            let mut remaining = MAX_UPSTREAM_BODY_BYTES;
            while let Some(frame) = self.body.frame().await {
                let Ok(frame) = frame else { return };
                if let Some(data) = frame.data_ref() {
                    let Some(left) = remaining.checked_sub(data.len()) else {
                        return;
                    };
                    remaining = left;
                }
            }
            self._conn_guard.release(cancel).await;
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => (),
            _ = tokio::time::timeout(FINISH_TIMEOUT, finish) => (),
        }
        self._conn_guard.abort_now();
    }
}

/// Resolve and validate all candidate upstream addresses before connecting
/// directly to the validated `SocketAddr` (DNS pinning against rebinding).
async fn resolve_pinned_addrs(
    host: &str,
    port: u16,
    allow_private: bool,
    cleartext_credential: bool,
    cancel: &CancellationToken,
) -> Result<Vec<SocketAddr>, UpstreamError> {
    if !allow_private && is_restricted_hostname(host) {
        return Err(UpstreamError::InvalidUrl(format!(
            "private network access disabled for host '{host}'"
        )));
    }

    let addrs: Vec<SocketAddr> = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
        res = tokio::time::timeout(UPSTREAM_CONNECT_TIMEOUT, lookup_host((host, port))) => {
            match res {
                Ok(Ok(iter)) => iter.collect(),
                Ok(Err(err)) => return Err(UpstreamError::Connect(err.to_string())),
                Err(_) => return Err(UpstreamError::Connect("upstream DNS lookup timed out".to_owned())),
            }
        }
    };

    if addrs.is_empty() {
        return Err(UpstreamError::Connect(format!(
            "no addresses resolved for '{host}:{port}'"
        )));
    }
    // CR#23 (CWE-319): Never transmit bearer credentials over cleartext HTTP to non-loopback IPs.
    if cleartext_credential && let Some(remote) = addrs.iter().find(|a| !a.ip().is_loopback()) {
        return Err(UpstreamError::InvalidUrl(format!(
            "refusing to send bearer credential over non-loopback cleartext HTTP to '{}'",
            remote.ip()
        )));
    }
    if !allow_private && let Some(bad) = addrs.iter().find(|a| is_restricted_ip(a.ip())) {
        return Err(UpstreamError::InvalidUrl(format!(
            "resolved upstream address '{}' is in a restricted/private network",
            bad.ip()
        )));
    }
    Ok(addrs)
}

pub struct UpstreamClient {
    pool: Arc<Pool>,
    active: Arc<Semaphore>,
    tls: TlsConnector,
}

impl Default for UpstreamClient {
    fn default() -> Self {
        let roots =
            rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        Self::with_roots(roots)
    }
}

#[expect(
    deprecated,
    reason = "ocx-host uses the ring provider, which lacks post-quantum algorithms"
)]
fn ring_provider() -> Arc<rustls::crypto::CryptoProvider> {
    rustls::crypto::ring::default_provider().into()
}

impl UpstreamClient {
    fn with_roots(roots: rustls::RootCertStore) -> Self {
        let mut config = rustls::ClientConfig::builder_with_provider(ring_provider())
            .with_safe_default_protocol_versions()
            .expect("ring supports the default TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Self {
            pool: Arc::default(),
            active: Arc::new(Semaphore::new(MAX_ACTIVE)),
            tls: TlsConnector::from(Arc::new(config)),
        }
    }

    pub(crate) fn shutdown(&self) {
        self.pool.shutdown();
    }

    async fn connect(
        &self,
        url: &ParsedHttpUrl,
        peers: &[SocketAddr],
        budget: Duration,
    ) -> Result<Connection, UpstreamError> {
        let deadline = Instant::now() + budget;
        let mut last = UpstreamError::Connect("upstream connection timed out".to_owned());
        for (i, &peer) in peers.iter().enumerate() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let share = (deadline - now) / (peers.len() - i) as u32;
            match timeout_at(now + share, self.connect_peer(url, peer)).await {
                Ok(Ok(conn)) => return Ok(conn),
                Ok(Err(error)) => last = error,
                Err(_) => last = UpstreamError::Connect("upstream connection timed out".to_owned()),
            }
        }
        Err(last)
    }

    async fn connect_peer(
        &self,
        url: &ParsedHttpUrl,
        addr: SocketAddr,
    ) -> Result<Connection, UpstreamError> {
        let stream = TcpStream::connect(addr)
            .await
            .map_err(|e| UpstreamError::Connect(e.to_string()))?;
        let peer = stream
            .peer_addr()
            .map_err(|e| UpstreamError::Connect(e.to_string()))?;
        if peer != addr {
            return Err(UpstreamError::Connect(
                "unexpected upstream peer".to_owned(),
            ));
        }
        let _ = stream.set_nodelay(true);
        if url.https {
            let name = ServerName::try_from(url.host.clone())
                .map_err(|_| UpstreamError::InvalidUrl("invalid TLS server name".to_owned()))?;
            let tls = self
                .tls
                .connect(name, stream)
                .await
                .map_err(|e| UpstreamError::Connect(format!("TLS handshake failed: {e}")))?;
            handshake(url, peer, tls).await
        } else {
            handshake(url, peer, stream).await
        }
    }

    pub async fn post_responses(
        &self,
        base_url: &str,
        api_key: Option<&str>,
        allow_private_network: Option<bool>,
        body: Bytes,
        cancel: &CancellationToken,
    ) -> Result<UpstreamResponse, UpstreamError> {
        if cancel.is_cancelled() {
            return Err(UpstreamError::Cancelled);
        }
        let url = build_responses_url(base_url)?;
        let key = api_key.map(str::trim).filter(|key| !key.is_empty());
        let permit =
            self.active.clone().try_acquire_owned().map_err(|_| {
                UpstreamError::Connect("upstream connection limit reached".to_owned())
            })?;
        let peers = resolve_pinned_addrs(
            &url.host,
            url.port,
            allow_private_network == Some(true),
            !url.https && key.is_some(),
            cancel,
        )
        .await?;
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(&url.path_and_query)
            .header(HOST, &url.host_header)
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "*/*");
        if let Some(key) = key {
            let mut value = HeaderValue::from_str(&format!("Bearer {key}"))
                .map_err(|_| UpstreamError::Protocol("invalid bearer header".to_owned()))?;
            value.set_sensitive(true);
            builder = builder.header(AUTHORIZATION, value);
        }
        let req = builder
            .body(Full::new(body))
            .map_err(|e| UpstreamError::Protocol(e.to_string()))?;

        let mut pooled = self.pool.checkout(&url, &peers);
        let mut request = req;
        let (conn, resp) = loop {
            let reused = pooled.is_some();
            let mut conn = match pooled.take() {
                Some(conn) => conn,
                None => tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
                    result = self.connect(&url, &peers, UPSTREAM_CONNECT_TIMEOUT) => result?,
                },
            };

            let result = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
                res = tokio::time::timeout(UPSTREAM_HEADER_TIMEOUT, async { conn.sender.try_send_request(request).await }) =>
                    res.map_err(|_| UpstreamError::AmbiguousSend("upstream response header timed out".to_owned()))?,
            };
            match result {
                Ok(response) => break (conn, response),
                Err(mut err) => {
                    // Hyper only returns the request if it never began serialization.
                    if reused && let Some(unsent) = err.take_message() {
                        request = unsent;
                        continue;
                    }
                    return Err(UpstreamError::AmbiguousSend(err.into_error().to_string()));
                }
            }
        };
        let (parts, body) = resp.into_parts();
        Ok(UpstreamResponse {
            status: parts.status,
            headers: parts.headers,
            body,
            _conn_guard: AbortOnDrop::new(conn, &self.pool, permit),
        })
    }
}

async fn handshake(
    url: &ParsedHttpUrl,
    peer: SocketAddr,
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
) -> Result<Connection, UpstreamError> {
    let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|e| UpstreamError::Protocol(e.to_string()))?;
    let driver = async move {
        let _ = conn.await;
    };
    #[expect(
        clippy::disallowed_methods,
        reason = "Connection owns the upstream driver"
    )]
    let handle = tokio::spawn(driver);
    Ok(Connection::new(url, peer, sender, handle))
}

#[cfg(test)]
mod tests {
    use super::build_responses_url;

    #[test]
    fn builds_responses_endpoint_from_base_url() {
        let a = build_responses_url("http://127.0.0.1:8080/v1").unwrap();
        assert_eq!(a.host, "127.0.0.1");
        assert_eq!(a.port, 8080);
        assert_eq!(a.path_and_query, "/v1/responses");

        let b = build_responses_url("http://127.0.0.1:8080/v1/").unwrap();
        assert_eq!(b.path_and_query, "/v1/responses");

        let c = build_responses_url("http://127.0.0.1:8080/v1/responses").unwrap();
        assert_eq!(c.path_and_query, "/v1/responses");

        let d = build_responses_url("http://[::1]/v1?x=1").unwrap();
        assert_eq!(d.host_header, "[::1]");
        assert_eq!(d.path_and_query, "/v1/responses?x=1");

        let tls = build_responses_url("https://example.test:443/v1").unwrap();
        assert_eq!(tls.host_header, "example.test");
        assert_eq!(
            build_responses_url("https://example.test").unwrap().port,
            443
        );
        assert_eq!(
            build_responses_url("https://[::1]:80").unwrap().host_header,
            "[::1]:80"
        );
    }
}

#[cfg(test)]
mod transport_tests;
