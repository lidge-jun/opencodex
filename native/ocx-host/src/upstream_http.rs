use std::fmt;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{ACCEPT, AUTHORIZATION, CONNECTION, CONTENT_TYPE, HOST};
use hyper::{HeaderMap, Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

#[derive(Debug)]
pub enum UpstreamError {
    InvalidUrl(String),
    Connect(String),
    Protocol(String),
    Cancelled,
}

impl fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidUrl(msg) => write!(f, "invalid upstream url: {msg}"),
            Self::Connect(msg) => write!(f, "upstream connect error: {msg}"),
            Self::Protocol(msg) => write!(f, "upstream http error: {msg}"),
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
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| UpstreamError::InvalidUrl(format!("unsupported scheme in '{trimmed}'")))?;
    let (authority, raw_path) = match rest.find('/') {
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

    Ok(ParsedHttpUrl {
        host,
        port,
        host_header,
        path_and_query,
    })
}

fn parse_authority(authority: &str) -> Result<(String, u16), UpstreamError> {
    if let Some(bracketed) = authority.strip_prefix('[') {
        let end = bracketed
            .find(']')
            .ok_or_else(|| UpstreamError::InvalidUrl(format!("malformed IPv6 '{authority}'")))?;
        let host = bracketed[..end].to_owned();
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
        Some((host, port_str)) if !host.is_empty() => {
            let port = port_str
                .parse::<u16>()
                .map_err(|_| UpstreamError::InvalidUrl(format!("invalid port in '{authority}'")))?;
            Ok((host.to_owned(), port))
        }
        _ => Ok((authority.to_owned(), 80)),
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
        self.headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"))
    }

    pub fn should_retry_header(&self) -> Option<&str> {
        self.headers
            .get("x-should-retry")
            .and_then(|v| v.to_str().ok())
    }

    pub async fn collect_bytes(
        self,
        cancel: &CancellationToken,
    ) -> Result<Bytes, UpstreamError> {
        let collected = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
            res = self.body.collect() => res.map_err(|e| UpstreamError::Protocol(e.to_string()))?,
        };
        Ok(collected.to_bytes())
    }
}

pub fn is_private_or_loopback_host(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        return true;
    }
    if let Ok(ip) = lower.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified()
            }
            std::net::IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6.is_unspecified()
                    || v6.is_unique_local()
                    || v6.is_unicast_link_local()
            }
        };
    }
    false
}

pub async fn post_responses(
    base_url: &str,
    api_key: Option<&str>,
    allow_private_network: Option<bool>,
    body: Bytes,
    expect_stream: bool,
    cancel: &CancellationToken,
) -> Result<UpstreamResponse, UpstreamError> {
    if cancel.is_cancelled() {
        return Err(UpstreamError::Cancelled);
    }
    let parsed = build_responses_url(base_url)?;
    if allow_private_network == Some(false) && is_private_or_loopback_host(&parsed.host) {
        return Err(UpstreamError::InvalidUrl(format!(
            "private network access disabled for host '{}'",
            parsed.host
        )));
    }
    let stream = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
        res = TcpStream::connect((parsed.host.as_str(), parsed.port)) => {
            res.map_err(|e| UpstreamError::Connect(e.to_string()))?
        }
    };
    let _ = stream.set_nodelay(true);
    let io = TokioIo::new(stream);

    let (mut sender, conn) = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
        res = hyper::client::conn::http1::handshake(io) => {
            res.map_err(|e| UpstreamError::Protocol(e.to_string()))?
        }
    };

    let conn_handle = tokio::spawn(async move {
        let _ = conn.await;
    });
    let conn_guard = AbortOnDrop::new(conn_handle);

    let mut builder = Request::builder()
        .method(Method::POST)
        .uri(&parsed.path_and_query)
        .header(HOST, &parsed.host_header)
        .header(CONTENT_TYPE, "application/json")
        .header(
            ACCEPT,
            if expect_stream {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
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
        res = sender.send_request(req) => {
            res.map_err(|e| UpstreamError::Protocol(e.to_string()))?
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
    }
}
