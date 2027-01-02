//! Pure-Rust RFC 6455 HTTP/1.1 upgrade handshake, SHA-1, and Base64 utilities.

use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};

use crate::ws::codec::WsCodecError;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
pub const MAX_HTTP_HANDSHAKE_BYTES: usize = 64 * 1024;
pub const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// Computes RFC 6455 `Sec-WebSocket-Accept` from a trimmed `Sec-WebSocket-Key`.
pub fn compute_accept_key(sec_websocket_key: &str) -> String {
    let mut input = Vec::with_capacity(sec_websocket_key.len() + WS_GUID.len());
    input.extend_from_slice(sec_websocket_key.trim().as_bytes());
    input.extend_from_slice(WS_GUID.as_bytes());
    base64_encode(&sha1_digest(&input))
}

/// Generates a 16-byte OS-CSPRNG Base64 `Sec-WebSocket-Key`.
pub fn generate_ws_key() -> Result<String, WsCodecError> {
    let mut raw = [0u8; 16];
    getrandom::fill(&mut raw).map_err(|_| WsCodecError::EntropyFailure)?;
    Ok(base64_encode(&raw))
}

/// Validates that `Sec-WebSocket-Key` decodes to exactly 16 raw bytes.
pub fn is_valid_ws_key(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() != 24 || !trimmed.ends_with("==") {
        return false;
    }
    base64_decode(trimmed).is_some_and(|decoded| decoded.len() == 16)
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn header_contains_token(value: &str, expected: &str) -> bool {
    value
        .split(',')
        .any(|token| token.trim().eq_ignore_ascii_case(expected))
}

pub fn is_valid_header_value(value: &str) -> bool {
    !value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
        && value
            .bytes()
            .all(|b| b == b'\t' || (0x20..=0x7e).contains(&b))
}

pub fn is_valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

pub struct ParsedHttpHead {
    pub start_line: String,
    pub headers: Vec<(String, String)>,
    pub leftover: Vec<u8>,
}

impl ParsedHttpHead {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn header_values<'a>(&'a self, name: &'a str) -> Vec<&'a str> {
        self.headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect()
    }
}

pub async fn read_http_head_with_timeout<S: AsyncRead + Unpin>(
    stream: &mut S,
    timeout: Duration,
) -> Result<ParsedHttpHead, WsCodecError> {
    tokio::time::timeout(timeout, read_http_head(stream))
        .await
        .map_err(|_| WsCodecError::InvalidHandshake("HTTP handshake timed out"))?
}

pub async fn read_http_head<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> Result<ParsedHttpHead, WsCodecError> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_HTTP_HANDSHAKE_BYTES {
            return Err(WsCodecError::InvalidHandshake(
                "HTTP header block too large",
            ));
        }
        let max_read = (MAX_HTTP_HANDSHAKE_BYTES - buf.len()).min(chunk.len());
        let n = stream.read(&mut chunk[..max_read]).await?;
        if n == 0 {
            return Err(WsCodecError::UnexpectedEof);
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let head_bytes = &buf[..header_end];
    let leftover = buf[header_end + 4..].to_vec();
    let head_str = std::str::from_utf8(head_bytes).map_err(|_| WsCodecError::InvalidUtf8)?;
    let mut lines = head_str.split("\r\n");
    let start_line = lines
        .next()
        .ok_or(WsCodecError::InvalidHandshake("missing HTTP start line"))?
        .to_owned();
    if start_line.is_empty() || !is_valid_header_value(&start_line) {
        return Err(WsCodecError::InvalidHandshake("invalid HTTP start line"));
    }
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            return Err(WsCodecError::InvalidHandshake(
                "unexpected empty line in HTTP header block",
            ));
        }
        if line.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
            return Err(WsCodecError::InvalidHandshake(
                "bare CR/LF/NUL in HTTP header line",
            ));
        }
        let Some((name, val)) = line.split_once(':') else {
            return Err(WsCodecError::InvalidHandshake("malformed HTTP header line"));
        };
        if !is_valid_header_name(name) {
            return Err(WsCodecError::InvalidHandshake("invalid HTTP header name"));
        }
        let trimmed_val = val.trim();
        if !is_valid_header_value(trimmed_val) {
            return Err(WsCodecError::InvalidHandshake("invalid HTTP header value"));
        }
        headers.push((name.to_owned(), trimmed_val.to_owned()));
    }
    Ok(ParsedHttpHead {
        start_line,
        headers,
        leftover,
    })
}

/// Formats an HTTP/1.1 101 Switching Protocols response for a validated key.
pub fn build_server_upgrade_response(sec_websocket_key: &str) -> Vec<u8> {
    let accept = compute_accept_key(sec_websocket_key);
    format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {accept}\r\n\r\n"
    )
    .into_bytes()
}

/// Formats an HTTP/1.1 client WebSocket upgrade request with strict header checks.
pub fn build_client_upgrade_request(
    path_and_query: &str,
    host_header: &str,
    sec_websocket_key: &str,
    extra_headers: &[(String, String)],
) -> Result<Vec<u8>, WsCodecError> {
    if path_and_query.is_empty()
        || !path_and_query.starts_with('/')
        || path_and_query.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(WsCodecError::InvalidHandshake("invalid request target"));
    }
    if host_header.is_empty() || host_header.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(WsCodecError::InvalidHandshake("invalid Host header"));
    }
    if !is_valid_ws_key(sec_websocket_key) {
        return Err(WsCodecError::InvalidHandshake("invalid Sec-WebSocket-Key"));
    }
    let mut out = format!(
        "GET {path_and_query} HTTP/1.1\r\n\
         Host: {host_header}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: {sec_websocket_key}\r\n\
         Sec-WebSocket-Version: 13\r\n"
    );
    for (name, value) in extra_headers {
        if !is_valid_header_name(name) || !is_valid_header_value(value) {
            return Err(WsCodecError::InvalidHandshake("invalid extra header"));
        }
        if name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("transfer-encoding")
        {
            return Err(WsCodecError::InvalidHandshake(
                "forbidden framing header in upgrade request",
            ));
        }
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("upgrade")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("sec-websocket-key")
            || name.eq_ignore_ascii_case("sec-websocket-version")
        {
            continue;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(value);
        out.push_str("\r\n");
    }
    out.push_str("\r\n");
    Ok(out.into_bytes())
}

/// Validates a server's HTTP/1.1 101 Switching Protocols response.
pub fn validate_server_upgrade_response(
    head: &ParsedHttpHead,
    expected_key: &str,
) -> Result<(), WsCodecError> {
    let mut parts = head.start_line.splitn(3, ' ');
    let version = parts
        .next()
        .ok_or(WsCodecError::InvalidHandshake("missing HTTP version"))?;
    if version != "HTTP/1.1" {
        return Err(WsCodecError::InvalidHandshake("expected HTTP/1.1 response"));
    }
    let status_str = parts
        .next()
        .ok_or(WsCodecError::InvalidHandshake("missing HTTP status"))?;
    let status: u16 = status_str
        .parse()
        .map_err(|_| WsCodecError::InvalidHandshake("non-numeric HTTP status"))?;
    let reason = parts.next().unwrap_or("").to_owned();
    if status != 101 {
        return Err(WsCodecError::HandshakeRejected { status, reason });
    }
    let upgrade_ok = head
        .header_values("upgrade")
        .iter()
        .any(|v| header_contains_token(v, "websocket"));
    let conn_ok = head
        .header_values("connection")
        .iter()
        .any(|v| header_contains_token(v, "upgrade"));
    if !upgrade_ok || !conn_ok {
        return Err(WsCodecError::InvalidHandshake(
            "missing Upgrade/Connection headers in 101",
        ));
    }
    let expected_accept = compute_accept_key(expected_key);
    let accept_values = head.header_values("sec-websocket-accept");
    if accept_values.len() != 1 {
        return Err(WsCodecError::InvalidHandshake(
            "expected exactly one Sec-WebSocket-Accept header",
        ));
    }
    if !constant_time_eq(accept_values[0].as_bytes(), expected_accept.as_bytes()) {
        return Err(WsCodecError::InvalidHandshake(
            "Sec-WebSocket-Accept mismatch",
        ));
    }
    Ok(())
}

// FIPS 180-4 SHA-1 used solely for RFC 6455 Sec-WebSocket-Accept derivation.
fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9 + 63) & !63);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in padded.chunks_exact(64) {
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC_u32),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            B64_TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64_TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for (chunk_idx, chunk) in bytes.chunks_exact(4).enumerate() {
        let is_last = chunk_idx + 1 == bytes.len() / 4;
        let v0 = b64_val(chunk[0])?;
        let v1 = b64_val(chunk[1])?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if (pad2 && !pad3) || (pad3 && !is_last) {
            return None;
        }
        let v2 = if pad2 { 0 } else { b64_val(chunk[2])? };
        let v3 = if pad3 { 0 } else { b64_val(chunk[3])? };
        let triple =
            (u32::from(v0) << 18) | (u32::from(v1) << 12) | (u32::from(v2) << 6) | u32::from(v3);
        out.push(((triple >> 16) & 0xff) as u8);
        if !pad2 {
            out.push(((triple >> 8) & 0xff) as u8);
        }
        if !pad3 {
            out.push((triple & 0xff) as u8);
        }
    }
    Some(out)
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{compute_accept_key, generate_ws_key, is_valid_ws_key};

    #[test]
    fn matches_rfc6455_section_1_3_accept_vector() {
        assert_eq!(
            compute_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn generates_and_validates_ws_key() {
        let key = generate_ws_key().expect("csprng key");
        assert!(is_valid_ws_key(&key));
        assert!(!is_valid_ws_key("not-a-valid-key"));
    }
}
