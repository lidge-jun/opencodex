use super::{
    AUTH_TIMEOUT, CANCELLABLE_CONNECT_TIMEOUT, CancelSlot, DeadlineStream, FETCH_DEADLINE,
    FETCH_READ_TIMEOUT, PARITY_DEADLINE, PEER_FEATURES, RelayCredentials, RequestLimits,
    UpstreamError, capabilities, persistent, write_all_before,
};
use crate::OCX_PROTOCOL_COMPAT_VERSION;
use crate::http_wire::{
    FramingError, HttpResponseHead, read_bounded_body, read_response_head, response_framing,
};
use crate::parity::LinkChildParityReport;
use crate::platform::SecretBytes;
use crate::relay_auth::{
    LINK_RELAY_AUTH_PATH, LINK_RELAY_AUTH_VERSION, LINK_RELAY_PROBE_HEADER,
    LINK_RELAY_SESSION_HEADER, create_relay_challenge,
};
use crate::routes::RelayAuthKind;
use std::io::{BufReader, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Instant;

pub struct AuthenticatedUpstream {
    pub reader: BufReader<DeadlineStream>,
    pub writer: TcpStream,
    pub nonce: String,
    pub connection_generation: Option<String>,
    /// Whether this very answer named the link WebSocket as on (verified; link_ws_advert).
    pub link_ws_on: bool,
    /// Locally supported mechanism eligible after the mandatory v2 proof.
    pub negotiated_auth: &'static str,
    /// Verified for this connection only, never learned from a probe or another request.
    pub(crate) persistent: bool,
}

/// What the data request is for, which decides the features its preflight asks for.
pub(super) enum DataRoute {
    Other,
    Catalog,
    Responses { watch: bool },
}

fn url_encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Opens ONE `TcpStream` to `127.0.0.1:<tunnel_port>`, runs the v2 HMAC challenge/proof,
/// and returns that exact same `TcpStream` ready to transmit one bound data request.
pub fn open_authenticated_upstream(
    tunnel_port: u16,
    creds: &RelayCredentials,
    probe_only: bool,
) -> Result<AuthenticatedUpstream, UpstreamError> {
    open_authenticated_upstream_with(
        tunnel_port,
        creds,
        probe_only,
        RequestLimits {
            deadline: None,
            cancel: None,
        },
        DataRoute::Other,
    )
}

/// The Home leg of a link WebSocket (link_ws.rs): a data preflight on one connection, bounded by one
/// setup deadline and cancellable by stop.
pub(crate) fn open_link_ws_upstream(
    tunnel_port: u16,
    creds: &RelayCredentials,
    limits: RequestLimits<'_>,
) -> Result<AuthenticatedUpstream, UpstreamError> {
    let route = DataRoute::Responses { watch: false };
    open_authenticated_upstream_with(tunnel_port, creds, false, limits, route)
}

pub(super) fn open_authenticated_upstream_with(
    tunnel_port: u16,
    creds: &RelayCredentials,
    probe_only: bool,
    limits: RequestLimits<'_>,
    route: DataRoute,
) -> Result<AuthenticatedUpstream, UpstreamError> {
    let attempt = capabilities::Attempt::new(&creds.link_id);
    let addr = SocketAddr::from(([127, 0, 0, 1], tunnel_port));
    let connect_cap = if limits.cancel.is_some() {
        CANCELLABLE_CONNECT_TIMEOUT
    } else {
        AUTH_TIMEOUT
    };
    let stream = TcpStream::connect_timeout(&addr, limits.remaining(connect_cap)?)
        .map_err(|e| UpstreamError::HomeUnreachable(format!("tunnel connect failed: {e}")))?;
    if let Some(cancel) = limits.cancel {
        cancel.register(&stream)?;
    }
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(AUTH_TIMEOUT));
    let _ = stream.set_write_timeout(Some(limits.remaining(AUTH_TIMEOUT)?));
    let mut writer = stream
        .try_clone()
        .map_err(|e| UpstreamError::HomeUnreachable(format!("socket clone failed: {e}")))?;
    let mut reader = BufReader::new(DeadlineStream::new(stream, limits.deadline, AUTH_TIMEOUT));

    let challenge =
        create_relay_challenge(&creds.token_fingerprint, &creds.api_key_id, &creds.link_id)
            .map_err(UpstreamError::RelayAuthFailed)?;
    let offer = capabilities::AUTH.join(",");

    let target = format!(
        "{LINK_RELAY_AUTH_PATH}?version={LINK_RELAY_AUTH_VERSION}&key={}&link={}&nonce={}&proof={}",
        url_encode_component(&creds.api_key_id),
        url_encode_component(&creds.link_id),
        challenge.nonce,
        challenge.caller_proof,
    );
    let conn_hdr = if probe_only { "close" } else { "keep-alive" };
    let mut preflight = format!(
        "GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{tunnel_port}\r\nAccept-Encoding: identity\r\nConnection: {conn_hdr}\r\nx-opencodex-link-offer: {offer}\r\nx-opencodex-link-peer-version: {OCX_PROTOCOL_COMPAT_VERSION}\r\nx-opencodex-link-peer-features: {PEER_FEATURES}\r\n"
    );
    if probe_only {
        preflight.push_str(&format!("{LINK_RELAY_PROBE_HEADER}: 1\r\n"));
    }
    if !matches!(route, DataRoute::Other) {
        preflight.push_str("x-opencodex-link-persistent: 1\r\n");
    }
    if matches!(
        route,
        DataRoute::Catalog | DataRoute::Responses { watch: true }
    ) {
        preflight.push_str("x-opencodex-link-response-cancel: 1\r\n");
    }
    crate::acp_quota::append_preflight(&mut preflight, creds, &challenge.nonce);
    preflight.push_str("\r\n");
    // With a whole-request deadline every write call gets only the time left; without one, as before.
    match limits.deadline {
        Some(deadline) => write_all_before(
            &mut writer,
            preflight.as_bytes(),
            deadline,
            AUTH_TIMEOUT,
            &Instant::now,
        ),
        None => writer
            .write_all(preflight.as_bytes())
            .and_then(|()| writer.flush()),
    }
    .map_err(|e| UpstreamError::HomeUnreachable(format!("preflight write failed: {e}")))?;

    let resp = read_response_head(&mut reader).map_err(|e| match e {
        FramingError::Eof => {
            UpstreamError::HomeUnreachable("tunnel closed during preflight".to_owned())
        }
        FramingError::HeadersTooLarge => UpstreamError::ResponseHeadersTooLarge,
        _ => UpstreamError::RelayAuthFailed("malformed preflight response".to_owned()),
    })?;
    if resp.status != 204 {
        return Err(UpstreamError::RelayAuthFailed(format!(
            "preflight returned status {}",
            resp.status
        )));
    }
    if let Some(cl) = resp.header("content-length")
        && cl.trim() != "0"
    {
        return Err(UpstreamError::RelayAuthFailed(
            "preflight 204 carried non-zero content-length".to_owned(),
        ));
    }
    if resp.header("transfer-encoding").is_some() {
        return Err(UpstreamError::RelayAuthFailed(
            "preflight 204 carried transfer-encoding".to_owned(),
        ));
    }
    let (verified_gen, link_ws_on, negotiated_auth) =
        attempt.verify(&resp.headers, creds, &challenge)?;

    Ok(AuthenticatedUpstream {
        reader,
        writer,
        persistent: !matches!(route, DataRoute::Other)
            && persistent::confirmed(&resp.headers, creds, &challenge.nonce),
        nonce: challenge.nonce,
        connection_generation: verified_gen,
        link_ws_on,
        negotiated_auth,
    })
}

/// Request head carrying the link token, built in one allocation of its final size so no
/// partial copy is left behind, and wiped on drop.
pub(crate) fn token_request_head(
    before: &str,
    auth_kind: RelayAuthKind,
    token: &[u8],
    after: &str,
) -> SecretBytes {
    let name: &[u8] = match auth_kind {
        RelayAuthKind::ApiKeyHeader => b"x-opencodex-api-key: ",
        RelayAuthKind::Bearer => b"Authorization: Bearer ",
    };
    let mut head = Vec::with_capacity(before.len() + name.len() + token.len() + 2 + after.len());
    head.extend_from_slice(before.as_bytes());
    head.extend_from_slice(name);
    head.extend_from_slice(token);
    head.extend_from_slice(b"\r\n");
    head.extend_from_slice(after.as_bytes());
    SecretBytes::new(head)
}

pub fn fetch_home_authenticated(
    tunnel_port: u16,
    creds: &RelayCredentials,
    method: &str,
    target: &str,
    auth_kind: RelayAuthKind,
    body: Option<(&str, &[u8])>,
    max_bytes: u64,
) -> Result<(HttpResponseHead, Vec<u8>, Option<String>), UpstreamError> {
    let limits = RequestLimits {
        deadline: Some(Instant::now() + FETCH_DEADLINE),
        cancel: None,
    };
    fetch_home_with_limits(
        tunnel_port,
        creds,
        method,
        target,
        auth_kind,
        body,
        max_bytes,
        limits,
    )
}

#[allow(clippy::too_many_arguments)]
fn fetch_home_with_limits(
    tunnel_port: u16,
    creds: &RelayCredentials,
    method: &str,
    target: &str,
    auth_kind: RelayAuthKind,
    body: Option<(&str, &[u8])>,
    max_bytes: u64,
    limits: RequestLimits<'_>,
) -> Result<(HttpResponseHead, Vec<u8>, Option<String>), UpstreamError> {
    let result = fetch_home_inner(
        tunnel_port,
        creds,
        method,
        target,
        auth_kind,
        body,
        max_bytes,
        limits,
    );
    if let Some(cancel) = limits.cancel {
        cancel.clear();
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn fetch_home_inner(
    tunnel_port: u16,
    creds: &RelayCredentials,
    method: &str,
    target: &str,
    auth_kind: RelayAuthKind,
    body: Option<(&str, &[u8])>,
    max_bytes: u64,
    limits: RequestLimits<'_>,
) -> Result<(HttpResponseHead, Vec<u8>, Option<String>), UpstreamError> {
    let catalog = target == "/v1/catalog";
    let route = if catalog {
        DataRoute::Catalog
    } else {
        DataRoute::Other
    };
    let mut upstream = open_authenticated_upstream_with(tunnel_port, creds, false, limits, route)?;
    upstream.reader.get_mut().per_read = FETCH_READ_TIMEOUT;
    let _ = upstream
        .writer
        .set_write_timeout(Some(limits.remaining(FETCH_READ_TIMEOUT)?));
    std::str::from_utf8(creds.raw_token.as_slice())
        .map_err(|_| UpstreamError::RelayAuthFailed("invalid utf8 token".to_owned()))?;
    let before = format!(
        "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1:{tunnel_port}\r\nAccept-Encoding: identity\r\nConnection: close\r\n{LINK_RELAY_SESSION_HEADER}: {}\r\n",
        upstream.nonce
    );
    let mut after = String::new();
    if let Some((ct, payload)) = body {
        after.push_str(&format!(
            "Content-Type: {ct}\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    after.push_str("\r\n");
    let head = token_request_head(&before, auth_kind, creds.raw_token.as_slice(), &after);
    if creds.requirement_refused() {
        return Err(UpstreamError::UnsupportedRequired);
    }
    upstream
        .writer
        .write_all(head.as_slice())
        .map_err(|e| UpstreamError::HomeUnreachable(format!("request write failed: {e}")))?;
    if let Some((_, payload)) = body {
        upstream
            .writer
            .write_all(payload)
            .map_err(|e| UpstreamError::HomeUnreachable(format!("body write failed: {e}")))?;
    }
    upstream
        .writer
        .flush()
        .map_err(|e| UpstreamError::HomeUnreachable(format!("flush failed: {e}")))?;

    let resp_head = read_response_head(&mut upstream.reader).map_err(|e| match e {
        FramingError::HeadersTooLarge => UpstreamError::ResponseHeadersTooLarge,
        _ => UpstreamError::HomeUnreachable("failed reading Home response head".to_owned()),
    })?;
    let framing = response_framing(resp_head.status, method, &resp_head.headers)
        .map_err(|_| UpstreamError::BadUpstreamResponse("invalid response framing".to_owned()))?;
    let resp_body = read_bounded_body(&mut upstream.reader, framing, max_bytes).map_err(|e| {
        if e.to_string().contains("body_too_large") {
            UpstreamError::ResponseBodyTooLarge
        } else {
            UpstreamError::BadUpstreamResponse(format!("body read failed: {e}"))
        }
    })?;
    // Only this bounded lifecycle download is projected. The streaming relay stays byte-transparent.
    let resp_body = if catalog && resp_head.status == 200 && !upstream.persistent {
        persistent::without_proxy_offers(resp_body)?
    } else {
        resp_body
    };
    Ok((resp_head, resp_body, upstream.connection_generation))
}

pub fn post_child_parity_report(
    tunnel_port: u16,
    creds: &RelayCredentials,
    report: &LinkChildParityReport,
) -> Result<u16, String> {
    post_parity_with(tunnel_port, creds, report, None)
}

pub(super) fn post_parity_with(
    tunnel_port: u16,
    creds: &RelayCredentials,
    report: &LinkChildParityReport,
    cancel: Option<&CancelSlot>,
) -> Result<u16, String> {
    let json_bytes = report.to_bounded_json()?;
    let limits = RequestLimits {
        deadline: Some(Instant::now() + PARITY_DEADLINE),
        cancel,
    };
    let (head, _, _) = fetch_home_with_limits(
        tunnel_port,
        creds,
        "POST",
        "/v1/link-management/child-parity",
        RelayAuthKind::Bearer,
        Some(("application/json", &json_bytes)),
        1024,
        limits,
    )
    .map_err(|e| format!("{e:?}"))?;
    Ok(head.status)
}
