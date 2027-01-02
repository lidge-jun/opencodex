//! Link Relay Auth v2 challenge/response verification and authenticated
//! capability negotiation matching `src/link/relay-auth.ts`,
//! `src/link/relay-capabilities.ts`, `src/client/link-auth-negotiation.ts`,
//! and `src/server/index/link-relay-sessions.ts`.
#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::fmt::Write as _;

use serde_json::{Value, json};

use crate::attestation::hmac_sha256;

mod state;
pub use state::{
    ChallengeDecision, ChallengeRequest, ClientPreflightOutcome, HomeAnswerOptions,
    LinkAuthNegotiationCache, LinkRelaySessionBook, NegotiatedTuple, NegotiationTicket,
    ReservedSession,
};

pub const LINK_RELAY_AUTH_PATH: &str = "/.well-known/opencodex/link-relay-auth";
pub const LINK_RELAY_AUTH_VERSION: &str = "2";
pub const LINK_RELAY_AUTH_TIMEOUT_MS: u64 = 5_000;
pub const LINK_RELAY_MAX_RESERVATIONS: usize = 256;
pub const LINK_RELAY_AUTH_FAILED_CODE: &str = "link_relay_auth_failed";
pub const UNSUPPORTED_REQUIRED_REASON: &str = "link_required_capability_unsupported";

pub const LINK_RELAY_SESSION_HEADER: &str = "x-opencodex-link-session";
pub const LINK_RELAY_PROBE_HEADER: &str = "x-opencodex-link-probe";
pub const LINK_RELAY_PROOF_HEADER: &str = "x-opencodex-link-proof";
pub const LINK_RELAY_OFFER_HEADER: &str = "x-opencodex-link-offer";
pub const LINK_RELAY_CAPS_HEADER: &str = "x-opencodex-link-caps";
pub const LINK_RELAY_CAPS_PROOF_HEADER: &str = "x-opencodex-link-caps-proof";
pub const LINK_RELAY_CONNECTION_HEADER: &str = "x-opencodex-link-connection";
pub const LINK_RELAY_CONNECTION_PROOF_HEADER: &str = "x-opencodex-link-connection-proof";
pub const LINK_RELAY_WS_STATE_HEADER: &str = "x-opencodex-link-ws-state";
pub const LINK_RELAY_WS_STATE_PROOF_HEADER: &str = "x-opencodex-link-ws-proof";
pub const LINK_RELAY_HOME_FEATURES_HEADER: &str = "x-opencodex-link-home-features";
pub const LINK_RELAY_TURN_HEADER: &str = "x-opencodex-link-turn";

pub const BASE_AUTH: &str = "relay-auth/2";
pub const MAX_OFFER_ENTRIES: usize = 8;
pub const MAX_CAPABILITY_IDS: usize = 64;
pub const MAX_CAPABILITY_ID_LEN: usize = 80;
pub const MAX_CAPS_RAW_LEN: usize = 64 * 85 - 1;
pub const MAX_NEGOTIATION_ENTRIES: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayDirection {
    Caller,
    Listener,
}

impl RelayDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Caller => "caller",
            Self::Listener => "listener",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WsAdvertState {
    On,
    Off,
}

impl WsAdvertState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::On => "on",
            Self::Off => "off",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChallengeIdentity<'a> {
    pub fingerprint: &'a str,
    pub key_id: &'a str,
    pub link_id: &'a str,
    pub nonce: &'a str,
}

pub fn is_valid_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn is_valid_link_id(value: &str) -> bool {
    value.len() == 20
        && value.starts_with("lnk_")
        && value[4..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn is_valid_key_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 256
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

pub fn is_valid_connection_generation(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && value.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

pub fn is_valid_feature_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_CAPABILITY_ID_LEN
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
}

pub(crate) fn is_valid_version_token(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 4
        && (b'1'..=b'9').contains(&bytes[0])
        && bytes[1..].iter().all(u8::is_ascii_digit)
}

fn decode_nibble_lower(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    }
}

pub fn decode_hex32_lower(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (slot, pair) in out.iter_mut().zip(bytes.chunks_exact(2)) {
        let hi = decode_nibble_lower(pair[0])?;
        let lo = decode_nibble_lower(pair[1])?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

pub fn encode_hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

pub fn link_relay_proof_matches(actual: Option<&str>, expected: Option<&str>) -> bool {
    let (Some(a), Some(e)) = (actual, expected) else {
        return false;
    };
    let (Some(ab), Some(eb)) = (decode_hex32_lower(a), decode_hex32_lower(e)) else {
        return false;
    };
    constant_time_eq_32(&ab, &eb)
}

fn validated_identity_key(identity: &ChallengeIdentity<'_>) -> Option<[u8; 32]> {
    if !is_valid_link_id(identity.link_id)
        || !is_valid_key_id(identity.key_id)
        || !is_valid_hex64(identity.nonce)
    {
        return None;
    }
    decode_hex32_lower(identity.fingerprint)
}

fn hmac_domain_hex(key: &[u8; 32], parts: &[&[u8]]) -> String {
    let total_len: usize =
        parts.iter().map(|p| p.len()).sum::<usize>() + parts.len().saturating_sub(1);
    let mut payload = Vec::with_capacity(total_len);
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            payload.push(0);
        }
        payload.extend_from_slice(part);
    }
    encode_hex_lower(&hmac_sha256(key, &payload))
}

pub fn link_relay_proof(
    fingerprint: &str,
    direction: RelayDirection,
    key_id: &str,
    link_id: &str,
    nonce: &str,
) -> Option<String> {
    let identity = ChallengeIdentity {
        fingerprint,
        key_id,
        link_id,
        nonce,
    };
    let key = validated_identity_key(&identity)?;
    Some(hmac_domain_hex(
        &key,
        &[
            b"opencodex-link-relay-v2",
            direction.as_str().as_bytes(),
            key_id.as_bytes(),
            link_id.as_bytes(),
            nonce.as_bytes(),
        ],
    ))
}

pub fn link_capability_proof(identity: &ChallengeIdentity<'_>, raw_caps: &str) -> Option<String> {
    let key = validated_identity_key(identity)?;
    Some(hmac_domain_hex(
        &key,
        &[
            b"opencodex-link-caps-v1",
            identity.key_id.as_bytes(),
            identity.link_id.as_bytes(),
            identity.nonce.as_bytes(),
            raw_caps.as_bytes(),
        ],
    ))
}

pub fn link_connection_proof(identity: &ChallengeIdentity<'_>, generation: &str) -> Option<String> {
    if !is_valid_connection_generation(generation) {
        return None;
    }
    let key = validated_identity_key(identity)?;
    Some(hmac_domain_hex(
        &key,
        &[
            b"opencodex-link-connection-v1",
            identity.key_id.as_bytes(),
            identity.link_id.as_bytes(),
            identity.nonce.as_bytes(),
            generation.as_bytes(),
        ],
    ))
}

pub fn link_websocket_state_proof(
    identity: &ChallengeIdentity<'_>,
    state: WsAdvertState,
) -> Option<String> {
    let key = validated_identity_key(identity)?;
    Some(hmac_domain_hex(
        &key,
        &[
            b"opencodex-link-ws-v1",
            identity.key_id.as_bytes(),
            identity.link_id.as_bytes(),
            identity.nonce.as_bytes(),
            state.as_str().as_bytes(),
        ],
    ))
}

/// Validates `x-opencodex-link-offer`: 1..=8 unique `relay-auth/<positive-int>` tokens.
/// Version digits stay opaque to support arbitrarily long future version numbers.
pub fn valid_link_offer(raw: Option<&str>) -> bool {
    let Some(raw) = raw else {
        return false;
    };
    if raw.is_empty() {
        return false;
    }
    let mut seen = HashSet::new();
    let mut count = 0usize;
    for part in raw.split(',') {
        count += 1;
        if count > MAX_OFFER_ENTRIES {
            return false;
        }
        let Some(version) = part.strip_prefix("relay-auth/") else {
            return false;
        };
        let bytes = version.as_bytes();
        if bytes.is_empty()
            || !(b'1'..=b'9').contains(&bytes[0])
            || !bytes[1..].iter().all(u8::is_ascii_digit)
        {
            return false;
        }
        if !seen.insert(part) {
            return false;
        }
    }
    count > 0
}

fn bare_capability(token: &str) -> &str {
    token.strip_suffix(";req").unwrap_or(token)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedCapability<'a> {
    pub id: &'a str,
    pub required: bool,
}

pub fn parse_capabilities(raw: &str) -> Option<Vec<ParsedCapability<'_>>> {
    if raw.is_empty() || raw.len() > MAX_CAPS_RAW_LEN {
        return None;
    }
    let mut parsed = Vec::new();
    let mut previous = "";
    for token in raw.split(',') {
        if parsed.len() >= MAX_CAPABILITY_IDS {
            return None;
        }
        let id = bare_capability(token);
        if !is_valid_feature_id(id) || id <= previous {
            return None;
        }
        previous = id;
        parsed.push(ParsedCapability {
            id,
            required: id != token,
        });
    }
    Some(parsed)
}

pub fn signed_link_capabilities(
    identity: &ChallengeIdentity<'_>,
    features: &[&str],
) -> Option<(String, String)> {
    let mut tokens: Vec<&str> = features.to_vec();
    if !tokens
        .iter()
        .any(|token| bare_capability(token) == BASE_AUTH)
    {
        tokens.push(BASE_AUTH);
    }
    tokens.sort_by(|a, b| bare_capability(a).cmp(bare_capability(b)));
    let raw = tokens.join(",");
    parse_capabilities(&raw)?;
    let proof = link_capability_proof(identity, &raw)?;
    Some((raw, proof))
}

/// Inspect original un-folded header lines: returns `None` when absent OR duplicated.
pub fn single_link_header<'a>(lines: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let mut found: Option<&'a str> = None;
    for (header_name, value) in lines {
        if !header_name.eq_ignore_ascii_case(name) {
            continue;
        }
        if found.is_some() {
            return None;
        }
        found = Some(value.as_str());
    }
    found
}

pub(crate) fn has_header(lines: &[(String, String)], name: &str) -> bool {
    lines.iter().any(|(k, _)| k.eq_ignore_ascii_case(name))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CapabilityVerification {
    BaselineEmpty,
    Verified(Vec<String>),
    FallbackBaseline,
    UnsupportedRequired { capability: String },
}

pub fn verified_link_capabilities(
    identity: &ChallengeIdentity<'_>,
    raw_headers: &[(String, String)],
    supported: &[&str],
) -> CapabilityVerification {
    let has_any = has_header(raw_headers, LINK_RELAY_CAPS_HEADER)
        || has_header(raw_headers, LINK_RELAY_CAPS_PROOF_HEADER);
    if !has_any {
        return CapabilityVerification::BaselineEmpty;
    }
    let Some(raw) = single_link_header(raw_headers, LINK_RELAY_CAPS_HEADER) else {
        return CapabilityVerification::FallbackBaseline;
    };
    let Some(tokens) = parse_capabilities(raw) else {
        return CapabilityVerification::FallbackBaseline;
    };
    let expected = link_capability_proof(identity, raw);
    let actual = single_link_header(raw_headers, LINK_RELAY_CAPS_PROOF_HEADER);
    if !link_relay_proof_matches(actual, expected.as_deref()) {
        return CapabilityVerification::FallbackBaseline;
    }
    let mut accepted = Vec::new();
    for cap in tokens {
        if supported.contains(&cap.id) {
            accepted.push(cap.id.to_owned());
        } else if cap.required {
            return CapabilityVerification::UnsupportedRequired {
                capability: cap.id.to_owned(),
            };
        }
    }
    CapabilityVerification::Verified(accepted)
}

pub fn verify_connection_header<'a>(
    identity: &ChallengeIdentity<'_>,
    raw_headers: &'a [(String, String)],
) -> Option<&'a str> {
    let generation = single_link_header(raw_headers, LINK_RELAY_CONNECTION_HEADER)?;
    let expected = link_connection_proof(identity, generation)?;
    let actual = single_link_header(raw_headers, LINK_RELAY_CONNECTION_PROOF_HEADER);
    link_relay_proof_matches(actual, Some(&expected)).then_some(generation)
}

pub fn auth_failed_error_body(message: &str) -> Value {
    json!({
        "error": message,
        "code": LINK_RELAY_AUTH_FAILED_CODE,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChallengeQuery {
    pub version: String,
    pub key_id: String,
    pub link_id: String,
    pub nonce: String,
    pub proof: String,
}

fn percent_decode_form(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = (bytes[i + 1] as char).to_digit(16)? as u8;
                let lo = (bytes[i + 2] as char).to_digit(16)? as u8;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

pub fn parse_challenge_query(raw_query: &str) -> Option<ChallengeQuery> {
    let query = raw_query.strip_prefix('?').unwrap_or(raw_query);
    if query.is_empty() {
        return None;
    }
    let mut pairs = Vec::new();
    for segment in query.split('&') {
        let (k, v) = segment.split_once('=').unwrap_or((segment, ""));
        pairs.push((percent_decode_form(k)?, percent_decode_form(v)?));
    }
    let borrowed: Vec<(&str, &str)> = pairs
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    parse_challenge_params(&borrowed)
}

pub fn parse_challenge_params(params: &[(&str, &str)]) -> Option<ChallengeQuery> {
    if params.len() != 5 {
        return None;
    }
    let (mut version, mut key_id, mut link_id, mut nonce, mut proof) =
        (None, None, None, None, None);
    for &(name, value) in params {
        let slot = match name {
            "version" => &mut version,
            "key" => &mut key_id,
            "link" => &mut link_id,
            "nonce" => &mut nonce,
            "proof" => &mut proof,
            _ => return None,
        };
        if slot.is_some() {
            return None;
        }
        *slot = Some(value.to_owned());
    }
    Some(ChallengeQuery {
        version: version?,
        key_id: key_id?,
        link_id: link_id?,
        nonce: nonce?,
        proof: proof?,
    })
}
