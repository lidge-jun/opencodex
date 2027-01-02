//! Pinned, non-pooled HTTP/1.1 OAuth transport abstraction with zero-redirect
//! enforcement and strict pre-wire (`NotSent`) vs post-wire (`Ambiguous`) error split.

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::header::{CONNECTION, HOST, HeaderName, HeaderValue};
use hyper::{Method, Request};
use hyper_util::rt::TokioIo;
use rustls::pki_types::ServerName;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpStream, lookup_host};
use tokio::time::{Instant, timeout_at};
use tokio_rustls::{TlsConnector, rustls};

use crate::secret::{REDACTED, SecretString};
use crate::security::is_restricted_ip;

pub use super::host_pin::{normalize_url_host, validate_pinned_url};

pub const MAX_OAUTH_RESPONSE_BYTES: usize = 256 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OAuthHttpMethod {
    Get,
    Post,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostPinPolicy {
    ExactHttps(&'static [&'static str]),
    ExactHttpsOwned(Vec<String>),
    PublicHttpsOriginOnly,
    LoopbackTestOnly,
}

#[derive(Clone)]
pub struct OAuthHeader {
    pub name: String,
    pub value: SecretString,
    pub sensitive: bool,
}

impl OAuthHeader {
    pub fn public(name: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            value: SecretString::new(value),
            sensitive: false,
        }
    }

    pub fn secret(name: impl Into<String>, value: SecretString) -> Self {
        Self {
            name: name.into(),
            value,
            sensitive: true,
        }
    }
}

impl fmt::Debug for OAuthHeader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.sensitive || is_secret_header_name(&self.name) {
            write!(f, "OAuthHeader({}: {})", self.name, REDACTED)
        } else {
            write!(
                f,
                "OAuthHeader({}: {})",
                self.name,
                self.value.expose_secret()
            )
        }
    }
}

fn is_secret_header_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "authorization"
            | "proxy-authorization"
            | "x-nous-refresh-token"
            | "x-refresh-token"
            | "x-api-key"
            | "cookie"
            | "set-cookie"
    )
}

#[derive(Clone)]
pub struct OAuthHttpRequest {
    pub method: OAuthHttpMethod,
    pub url: String,
    pub headers: Vec<OAuthHeader>,
    pub body: Option<SecretString>,
    pub timeout_ms: u64,
    pub max_response_bytes: usize,
    pub host_pin: HostPinPolicy,
}

impl OAuthHttpRequest {
    pub fn post(url: impl Into<String>, host_pin: HostPinPolicy) -> Self {
        Self {
            method: OAuthHttpMethod::Post,
            url: url.into(),
            headers: Vec::new(),
            body: None,
            timeout_ms: super::DEFAULT_REFRESH_TIMEOUT_MS,
            max_response_bytes: MAX_OAUTH_RESPONSE_BYTES,
            host_pin,
        }
    }

    pub fn get(url: impl Into<String>, host_pin: HostPinPolicy) -> Self {
        Self {
            method: OAuthHttpMethod::Get,
            url: url.into(),
            headers: Vec::new(),
            body: None,
            timeout_ms: super::DEFAULT_REFRESH_TIMEOUT_MS,
            max_response_bytes: MAX_OAUTH_RESPONSE_BYTES,
            host_pin,
        }
    }

    pub fn header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push(OAuthHeader::public(name, value));
        self
    }

    pub fn secret_header(mut self, name: impl Into<String>, value: SecretString) -> Self {
        self.headers.push(OAuthHeader::secret(name, value));
        self
    }

    pub fn body(mut self, body: SecretString) -> Self {
        self.body = Some(body);
        self
    }

    pub fn timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = timeout_ms;
        self
    }

    pub fn max_response_bytes(mut self, max_bytes: usize) -> Self {
        self.max_response_bytes = max_bytes;
        self
    }
}

impl fmt::Debug for OAuthHttpRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthHttpRequest")
            .field("method", &self.method)
            .field("url", &crate::secret::redact_url_userinfo(&self.url))
            .field("headers", &self.headers)
            .field("body_len", &self.body.as_ref().map(SecretString::len))
            .field("timeout_ms", &self.timeout_ms)
            .field("host_pin", &self.host_pin)
            .finish()
    }
}

#[derive(Clone)]
pub struct OAuthHttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    body: SecretString,
}

impl OAuthHttpResponse {
    pub fn new(status: u16, headers: BTreeMap<String, String>, body: impl Into<String>) -> Self {
        Self {
            status,
            headers,
            body: SecretString::new(body),
        }
    }

    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn is_redirect(&self) -> bool {
        (300..400).contains(&self.status)
    }

    pub fn body_bytes(&self) -> &[u8] {
        self.body.expose_secret().as_bytes()
    }

    pub fn body_str(&self) -> &str {
        self.body.expose_secret()
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        let lower = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(&lower))
            .map(|(_, v)| v.as_str())
    }
}

impl fmt::Debug for OAuthHttpResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthHttpResponse")
            .field("status", &self.status)
            .field("body_bytes", &self.body.len())
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    NotSent(&'static str),
    HostRejected(&'static str),
    RedirectRefused { status: u16 },
    Ambiguous(&'static str),
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotSent(reason) => write!(f, "request not sent: {reason}"),
            Self::HostRejected(reason) => write!(f, "endpoint host rejected: {reason}"),
            Self::RedirectRefused { status } => write!(f, "HTTP {status} redirect refused"),
            Self::Ambiguous(reason) => write!(f, "post-send transport error: {reason}"),
        }
    }
}

impl std::error::Error for TransportError {}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait OAuthHttpTransport: Send + Sync {
    fn send(
        &self,
        request: OAuthHttpRequest,
    ) -> BoxFuture<'_, Result<OAuthHttpResponse, TransportError>>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedEndpoint {
    pub https: bool,
    pub host: String,
    pub port: u16,
    pub host_header: String,
    pub path_and_query: String,
}

/// Live non-pooled HTTP/1.1 OAuth transport using `hyper` + `tokio-rustls`.
/// Polls the HTTP/1.1 connection driver inline (zero `tokio::spawn`).
pub struct HyperOAuthTransport {
    tls: TlsConnector,
}

impl Default for HyperOAuthTransport {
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

impl HyperOAuthTransport {
    pub fn with_roots(roots: rustls::RootCertStore) -> Self {
        let mut config = rustls::ClientConfig::builder_with_provider(ring_provider())
            .with_safe_default_protocol_versions()
            .expect("ring supports default TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Self {
            tls: TlsConnector::from(Arc::new(config)),
        }
    }

    async fn resolve_peers(
        &self,
        endpoint: &ValidatedEndpoint,
        allow_loopback: bool,
        deadline: Instant,
    ) -> Result<Vec<SocketAddr>, TransportError> {
        let dns_deadline = deadline.min(Instant::now() + CONNECT_TIMEOUT);
        let addrs: Vec<SocketAddr> = match timeout_at(
            dns_deadline,
            lookup_host((endpoint.host.as_str(), endpoint.port)),
        )
        .await
        {
            Ok(Ok(iter)) => iter.collect(),
            Ok(Err(_)) => return Err(TransportError::NotSent("DNS lookup failed")),
            Err(_) => return Err(TransportError::NotSent("DNS lookup timed out")),
        };
        if addrs.is_empty() {
            return Err(TransportError::NotSent("DNS returned no addresses"));
        }
        if !endpoint.https && addrs.iter().any(|a| !a.ip().is_loopback()) {
            return Err(TransportError::HostRejected(
                "cleartext HTTP forbidden for non-loopback peer",
            ));
        }
        if !allow_loopback && addrs.iter().any(|a| is_restricted_ip(a.ip())) {
            return Err(TransportError::HostRejected(
                "resolved address is in restricted/private range",
            ));
        }
        Ok(addrs)
    }

    async fn connect_tcp(
        &self,
        peers: &[SocketAddr],
        deadline: Instant,
    ) -> Result<TcpStream, TransportError> {
        let connect_deadline = deadline.min(Instant::now() + CONNECT_TIMEOUT);
        let mut last_err = TransportError::NotSent("connection timed out");
        for (idx, &peer) in peers.iter().enumerate() {
            let now = Instant::now();
            if now >= connect_deadline {
                break;
            }
            let slice = (connect_deadline - now) / (peers.len() - idx) as u32;
            match timeout_at(now + slice, TcpStream::connect(peer)).await {
                Ok(Ok(stream)) => {
                    let _ = stream.set_nodelay(true);
                    return Ok(stream);
                }
                Ok(Err(_)) => last_err = TransportError::NotSent("TCP connect refused"),
                Err(_) => last_err = TransportError::NotSent("TCP connect timed out"),
            }
        }
        Err(last_err)
    }

    async fn send_on_stream<S>(
        stream: S,
        request: Request<Full<Bytes>>,
        max_response_bytes: usize,
        deadline: Instant,
    ) -> Result<OAuthHttpResponse, TransportError>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (mut sender, mut conn) = match timeout_at(
            deadline,
            hyper::client::conn::http1::handshake(TokioIo::new(stream)),
        )
        .await
        {
            Ok(Ok(pair)) => pair,
            Ok(Err(_)) => return Err(TransportError::NotSent("HTTP/1.1 handshake failed")),
            Err(_) => return Err(TransportError::NotSent("HTTP/1.1 handshake timed out")),
        };

        let send_fut = sender.try_send_request(request);
        tokio::pin!(send_fut);
        let mut conn_done = false;
        let resp = loop {
            tokio::select! {
                biased;
                res = timeout_at(deadline, &mut send_fut) => match res {
                    Ok(Ok(resp)) => break resp,
                    Ok(Err(mut err)) => {
                        if err.take_message().is_some() {
                            return Err(TransportError::NotSent("request not written to socket"));
                        }
                        return Err(TransportError::Ambiguous("connection failed after request write"));
                    }
                    Err(_) => return Err(TransportError::Ambiguous("response header timed out")),
                },
                conn_res = &mut conn, if !conn_done => match conn_res {
                    Ok(()) => conn_done = true,
                    Err(_) => return Err(TransportError::Ambiguous("connection closed before response")),
                },
            }
        };

        let status = resp.status().as_u16();
        if (300..400).contains(&status) {
            return Err(TransportError::RedirectRefused { status });
        }

        let mut headers = BTreeMap::new();
        for (name, val) in resp.headers() {
            if let Ok(text) = val.to_str() {
                headers.insert(name.as_str().to_ascii_lowercase(), text.to_owned());
            }
        }

        let collect_fut = Limited::new(resp.into_body(), max_response_bytes).collect();
        tokio::pin!(collect_fut);
        let collected = loop {
            tokio::select! {
                biased;
                res = timeout_at(deadline, &mut collect_fut) => match res {
                    Ok(Ok(bytes)) => break bytes.to_bytes(),
                    Ok(Err(err)) => {
                        if err.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
                            return Err(TransportError::Ambiguous("response body exceeded size limit"));
                        }
                        return Err(TransportError::Ambiguous("response body read failed"));
                    }
                    Err(_) => return Err(TransportError::Ambiguous("response body timed out")),
                },
                conn_res = &mut conn, if !conn_done => match conn_res {
                    Ok(()) => conn_done = true,
                    Err(_) => return Err(TransportError::Ambiguous("connection reset during response body")),
                },
            }
        };

        let text = String::from_utf8(collected.to_vec())
            .map_err(|_| TransportError::Ambiguous("response body is not valid UTF-8"))?;
        Ok(OAuthHttpResponse::new(status, headers, text))
    }
}

impl OAuthHttpTransport for HyperOAuthTransport {
    fn send(
        &self,
        request: OAuthHttpRequest,
    ) -> BoxFuture<'_, Result<OAuthHttpResponse, TransportError>> {
        Box::pin(async move {
            let deadline = Instant::now() + Duration::from_millis(request.timeout_ms.max(1));
            let allow_loopback = matches!(request.host_pin, HostPinPolicy::LoopbackTestOnly);
            let endpoint = validate_pinned_url(&request.url, &request.host_pin)?;
            let peers = self
                .resolve_peers(&endpoint, allow_loopback, deadline)
                .await?;

            let method = match request.method {
                OAuthHttpMethod::Get => Method::GET,
                OAuthHttpMethod::Post => Method::POST,
            };
            let mut builder = Request::builder()
                .method(method)
                .uri(&endpoint.path_and_query)
                .header(HOST, &endpoint.host_header)
                .header(CONNECTION, "close");

            for hdr in &request.headers {
                let name = HeaderName::from_bytes(hdr.name.as_bytes())
                    .map_err(|_| TransportError::NotSent("invalid request header name"))?;
                let mut val = HeaderValue::from_str(hdr.value.expose_secret())
                    .map_err(|_| TransportError::NotSent("invalid request header value"))?;
                if hdr.sensitive || is_secret_header_name(&hdr.name) {
                    val.set_sensitive(true);
                }
                builder = builder.header(name, val);
            }

            let body_bytes = match request.body {
                Some(secret) => Bytes::copy_from_slice(secret.expose_secret().as_bytes()),
                None => Bytes::new(),
            };
            let hyper_req = builder
                .body(Full::new(body_bytes))
                .map_err(|_| TransportError::NotSent("failed to build HTTP request"))?;

            let tcp = self.connect_tcp(&peers, deadline).await?;

            if endpoint.https {
                let server_name = ServerName::try_from(endpoint.host.clone())
                    .map_err(|_| TransportError::HostRejected("invalid TLS server name"))?;
                let tls = match timeout_at(deadline, self.tls.connect(server_name, tcp)).await {
                    Ok(Ok(stream)) => stream,
                    Ok(Err(_)) => return Err(TransportError::NotSent("TLS handshake failed")),
                    Err(_) => return Err(TransportError::NotSent("TLS handshake timed out")),
                };
                Self::send_on_stream(tls, hyper_req, request.max_response_bytes, deadline).await
            } else {
                Self::send_on_stream(tcp, hyper_req, request.max_response_bytes, deadline).await
            }
        })
    }
}
