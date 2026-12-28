use std::fmt;
use std::net::SocketAddr;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{ACCEPT, AUTHORIZATION, CONNECTION, CONTENT_TYPE, HOST, HeaderValue};
use hyper::{HeaderMap, Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::{TcpStream, lookup_host};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::security::{is_restricted_hostname, is_restricted_ip};

const MAX_UPSTREAM_BODY_BYTES: usize = 32 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const UPSTREAM_HEADER_TIMEOUT: Duration = Duration::from_secs(60);
const UPSTREAM_BODY_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug)]
pub enum UpstreamError {
    InvalidUrl(String),
    Connect(String),
    Protocol(String),
    /// CR#17: Failure after HTTP/1.1 request write may have reached upstream;
    /// callers must seal non-replayable when `retryOnReset` is disabled.
    AmbiguousSend(String),
    Cancelled,
}

impl fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidUrl(msg) => write!(f, "invalid upstream url: {msg}"),
            Self::Connect(msg) => write!(f, "upstream connect error: {msg}"),
            Self::Protocol(msg) => write!(f, "upstream http error: {msg}"),
            Self::AmbiguousSend(msg) => write!(f, "upstream post-send error: {msg}"),
            Self::Cancelled => write!(f, "upstream request cancelled"),
        }
    }
}

impl std::error::Error for UpstreamError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHttpUrl {
    pub host: String,
    pub port: u16,
    pub host_header: String,
    pub path_and_query: String,
}

pub fn build_responses_url(base_url: &str) -> Result<ParsedHttpUrl, UpstreamError> {
    let trimmed = base_url.trim();
    if trimmed.contains('#') {
        return Err(UpstreamError::InvalidUrl(format!(
            "URI fragment not allowed in '{trimmed}'"
        )));
    }
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| UpstreamError::InvalidUrl(format!("unsupported scheme in '{trimmed}'")))?;
    // CR#21: Separate authority at first `/` OR `?` so `http://host?q=1` splits cleanly.
    let (authority, raw_path) = match rest.find(['/', '?']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err(UpstreamError::InvalidUrl(format!(
            "missing host in '{trimmed}'"
        )));
    }

    let (host, port) = parse_authority(authority)?;
    let host_header = if port == 80 {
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
            "invalid HTTP request target '{path_and_query}' in '{trimmed}'"
        )));
    }
    if HeaderValue::from_str(&host_header).is_err() {
        return Err(UpstreamError::InvalidUrl(format!(
            "invalid Host header '{host_header}' in '{trimmed}'"
        )));
    }

    Ok(ParsedHttpUrl {
        host,
        port,
        host_header,
        path_and_query,
    })
}

fn parse_authority(authority: &str) -> Result<(String, u16), UpstreamError> {
    if authority.contains('@') || authority.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(UpstreamError::InvalidUrl(format!(
            "invalid authority '{authority}'"
        )));
    }
    if let Some(bracketed) = authority.strip_prefix('[') {
        let end = bracketed
            .find(']')
            .ok_or_else(|| UpstreamError::InvalidUrl(format!("malformed IPv6 '{authority}'")))?;
        let host = bracketed[..end].to_owned();
        // CR-R2#9: Reject empty bracketed host such as `http://[]?region=us`.
        if host.is_empty() {
            return Err(UpstreamError::InvalidUrl(format!(
                "empty bracketed host in '{authority}'"
            )));
        }
        let after = &bracketed[end + 1..];
        let port = if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .map_err(|_| UpstreamError::InvalidUrl(format!("invalid port in '{authority}'")))?
        } else if after.is_empty() {
            80
        } else {
            return Err(UpstreamError::InvalidUrl(format!(
                "invalid authority '{authority}'"
            )));
        };
        return Ok((host, port));
    }

    match authority.rsplit_once(':') {
        Some((host, port_str)) => {
            if host.is_empty() {
                return Err(UpstreamError::InvalidUrl(format!(
                    "missing host in '{authority}'"
                )));
            }
            let port = port_str
                .parse::<u16>()
                .map_err(|_| UpstreamError::InvalidUrl(format!("invalid port in '{authority}'")))?;
            Ok((host.to_owned(), port))
        }
        None => Ok((authority.to_owned(), 80)),
    }
}

/// Aborts the HTTP/1.1 connection driver immediately on drop so upstream TCP
/// sockets close right away when a client cancels or fails over.
pub struct AbortOnDrop {
    handle: Option<JoinHandle<()>>,
}

impl AbortOnDrop {
    fn new(handle: JoinHandle<()>) -> Self {
        Self {
            handle: Some(handle),
        }
    }

    pub fn abort_now(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.abort_now();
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

    pub async fn collect_bytes(self, cancel: &CancellationToken) -> Result<Bytes, UpstreamError> {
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
        Ok(collected.to_bytes())
    }
}

/// Resolve and validate all candidate upstream addresses before connecting
/// directly to the validated `SocketAddr` (DNS pinning against rebinding).
async fn resolve_pinned_addrs(
    host: &str,
    port: u16,
    allow_private: bool,
    has_credential: bool,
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
    if has_credential && let Some(remote) = addrs.iter().find(|a| !a.ip().is_loopback()) {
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

async fn connect_pinned(
    addrs: &[SocketAddr],
    cancel: &CancellationToken,
) -> Result<TcpStream, UpstreamError> {
    let mut last_err = None;
    for &addr in addrs {
        let res = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
            r = tokio::time::timeout(UPSTREAM_CONNECT_TIMEOUT, TcpStream::connect(addr)) => r,
        };
        match res {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(err)) => last_err = Some(err.to_string()),
            Err(_) => last_err = Some("upstream TCP connect timed out".to_owned()),
        }
    }
    Err(UpstreamError::Connect(last_err.unwrap_or_else(|| {
        "failed to connect to upstream".to_owned()
    })))
}

pub async fn post_responses(
    base_url: &str,
    api_key: Option<&str>,
    allow_private_network: Option<bool>,
    body: Bytes,
    _expect_stream: bool,
    cancel: &CancellationToken,
) -> Result<UpstreamResponse, UpstreamError> {
    if cancel.is_cancelled() {
        return Err(UpstreamError::Cancelled);
    }
    let parsed = build_responses_url(base_url)?;
    // P1-SEC-3 & CR#23: Default-deny private/loopback unless explicitly enabled,
    // and never send bearer credentials over non-loopback cleartext HTTP.
    let allow_private = allow_private_network == Some(true);
    let has_credential = api_key.is_some_and(|k| !k.trim().is_empty());
    let pinned_addrs = resolve_pinned_addrs(
        &parsed.host,
        parsed.port,
        allow_private,
        has_credential,
        cancel,
    )
    .await?;
    let stream = connect_pinned(&pinned_addrs, cancel).await?;
    let _ = stream.set_nodelay(true);
    let io = TokioIo::new(stream);

    let (mut sender, conn) = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
        res = tokio::time::timeout(UPSTREAM_CONNECT_TIMEOUT, hyper::client::conn::http1::handshake(io)) => {
            match res {
                Ok(Ok(pair)) => pair,
                Ok(Err(err)) => return Err(UpstreamError::Protocol(err.to_string())),
                Err(_) => return Err(UpstreamError::Protocol("upstream HTTP handshake timed out".to_owned())),
            }
        }
    };

    let driver = async move {
        let _ = conn.await;
    };
    #[expect(
        clippy::disallowed_methods,
        reason = "AbortOnDrop owns the upstream driver"
    )]
    let conn_handle = tokio::spawn(driver);
    let conn_guard = AbortOnDrop::new(conn_handle);

    let mut builder = Request::builder()
        .method(Method::POST)
        .uri(&parsed.path_and_query)
        .header(HOST, &parsed.host_header)
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "*/*")
        .header(CONNECTION, "close");

    if let Some(key) = api_key
        && !key.trim().is_empty()
    {
        builder = builder.header(AUTHORIZATION, format!("Bearer {}", key.trim()));
    }

    let req = builder
        .body(Full::new(body))
        .map_err(|e| UpstreamError::Protocol(e.to_string()))?;

    let resp = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
        res = tokio::time::timeout(UPSTREAM_HEADER_TIMEOUT, sender.send_request(req)) => {
            match res {
                Ok(Ok(r)) => r,
                Ok(Err(err)) => return Err(UpstreamError::AmbiguousSend(err.to_string())),
                Err(_) => return Err(UpstreamError::AmbiguousSend("upstream response header timed out".to_owned())),
            }
        }
    };

    let (parts, body) = resp.into_parts();
    Ok(UpstreamResponse {
        status: parts.status,
        headers: parts.headers,
        body,
        _conn_guard: conn_guard,
    })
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
    }
}
