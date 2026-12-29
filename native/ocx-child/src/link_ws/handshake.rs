use std::io::Write;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;

use crate::http_wire::{
    CALLER_CREDENTIAL_HEADERS, HOP_BY_HOP_HEADERS, HttpRequestHead, HttpResponseHead,
    write_json_response,
};

const WEBSOCKET_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const UPGRADE_REQUIRED_BODY: &[u8] =
    br#"{"error":{"message":"Responses WebSocket transport is disabled; use HTTP","type":"invalid_request_error","code":"upgrade_required"}}"#;

/// Today's answer to Codex's upgrade, which codex-rs turns into HTTP for the session.
pub fn write_upgrade_required<W: Write>(w: &mut W) -> std::io::Result<()> {
    write_json_response(w, 426, "Upgrade Required", &[], UPGRADE_REQUIRED_BODY)
}

// SHA-1, only for the Sec-WebSocket-Accept value of RFC 6455 (not a security primitive here).

pub(super) fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut message = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());
    for block in message.chunks(64) {
        let mut w = [0u32; 80];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            *word = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let t = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn websocket_accept(key: &str) -> String {
    BASE64.encode(sha1(format!("{key}{WEBSOCKET_GUID}").as_bytes()))
}

pub(super) fn header_values<'a>(headers: &'a [(String, String)], name: &str) -> Vec<&'a str> {
    headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
        .collect()
}

fn single<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let values = header_values(headers, name);
    if values.len() == 1 {
        Some(values[0])
    } else {
        None
    }
}

fn names_token(value: &str, token: &str) -> bool {
    value
        .split(',')
        .any(|t| t.trim().eq_ignore_ascii_case(token))
}

/// Codex's handshake: GET /v1/responses without a query, Upgrade websocket, Connection upgrade,
/// version 13 and a 16-byte key, no body framing. Returns the key.
pub fn codex_handshake_key(req: &HttpRequestHead) -> Option<String> {
    if req.method != "GET" || req.path != "/v1/responses" || !req.query.is_empty() {
        return None;
    }
    let h = &req.headers;
    if !single(h, "upgrade").is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket")) {
        return None;
    }
    if !header_values(h, "connection")
        .iter()
        .any(|v| names_token(v, "upgrade"))
    {
        return None;
    }
    if single(h, "sec-websocket-version") != Some("13") {
        return None;
    }
    if !header_values(h, "content-length").is_empty()
        || !header_values(h, "transfer-encoding").is_empty()
    {
        return None;
    }
    let key = single(h, "sec-websocket-key")?.trim();
    match BASE64.decode(key) {
        Ok(bytes) if bytes.len() == 16 => Some(key.to_owned()),
        _ => None,
    }
}

const INTERNAL_HEADERS: &[&str] = &["x-opencodex-link-session", "x-opencodex-link-turn"];

/// Codex's headers for the Home leg: its handshake, the hop-by-hop set and every header Connection
/// nominates, Origin, Host, framing, caller credentials and the relay's internal headers dropped.
/// None when a value carries CR or LF or Host is repeated.
pub fn forward_upgrade_headers(headers: &[(String, String)]) -> Option<Vec<(String, String)>> {
    if header_values(headers, "host").len() > 1 {
        return None;
    }
    let nominated: Vec<String> = header_values(headers, "connection")
        .iter()
        .flat_map(|v| v.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    let mut out = Vec::new();
    for (name, value) in headers {
        if name.contains(['\r', '\n', ':']) || value.contains(['\r', '\n']) || name.is_empty() {
            return None;
        }
        let lower = name.to_ascii_lowercase();
        if HOP_BY_HOP_HEADERS.contains(&lower.as_str())
            || CALLER_CREDENTIAL_HEADERS.contains(&lower.as_str())
            || INTERNAL_HEADERS.contains(&lower.as_str())
            || nominated.contains(&lower)
            || lower.starts_with("sec-websocket-")
            || matches!(
                lower.as_str(),
                "origin" | "host" | "content-length" | "accept-encoding" | "proxy-connection"
            )
        {
            continue;
        }
        out.push((name.clone(), value.clone()));
    }
    Some(out)
}

/// A 101 that completes the Home-leg upgrade and nothing more.
pub fn valid_home_upgrade(resp: &HttpResponseHead, key: &str) -> bool {
    resp.status == 101
        && single(&resp.headers, "upgrade")
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"))
        && header_values(&resp.headers, "connection")
            .iter()
            .any(|v| names_token(v, "upgrade"))
        && single(&resp.headers, "sec-websocket-accept") == Some(websocket_accept(key).as_str())
        && header_values(&resp.headers, "sec-websocket-extensions").is_empty()
        && header_values(&resp.headers, "sec-websocket-protocol").is_empty()
}
