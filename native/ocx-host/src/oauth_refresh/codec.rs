//! Shared OAuth cryptographic digests, JWT payload decoding, form encoding,
//! and closed-vocabulary error classification helpers.

use sha2::{Digest, Sha256};

use crate::secret::SecretString;

use super::{
    CredentialSource, ExchangeFailureKind, OAuthCredentials, ProviderRefreshPolicy, RateLimitPolicy,
};

const GRANT_DOMAIN: &str = "ocx-grant-v1\0";
const USED_TOKEN_DOMAIN: &str = "ocx-used-token\0";

pub const STANDARD_TERMINAL_CODES: &[&str] = &[
    "invalid_grant",
    "refresh_token_reused",
    "refresh_token_invalidated",
    "refresh_token_expired",
    "refresh_token_revoked",
    "revoked",
    "revoked_token",
    "expired_token",
    "access_denied",
];

pub const STANDARD_REQUEST_CODES: &[&str] = &[
    "invalid_request",
    "invalid_client",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
];

pub fn classify_http_rejection(
    status: Option<u16>,
    oauth_error: Option<&str>,
    explicit_terminal: bool,
    policy: ProviderRefreshPolicy,
) -> ExchangeFailureKind {
    if let Some(code_status) = status
        && !(400..500).contains(&code_status)
    {
        return ExchangeFailureKind::Uncertain;
    }
    if status == Some(429) {
        return match policy.rate_limited {
            RateLimitPolicy::Refused => ExchangeFailureKind::Refused { terminal: false },
            RateLimitPolicy::Uncertain => ExchangeFailureKind::Uncertain,
        };
    }
    if let Some(code) = oauth_error {
        if explicit_terminal
            || STANDARD_TERMINAL_CODES.contains(&code)
            || policy.terminal_codes.contains(&code)
        {
            return ExchangeFailureKind::Refused { terminal: true };
        }
        if STANDARD_REQUEST_CODES.contains(&code) {
            return ExchangeFailureKind::Refused { terminal: false };
        }
    } else if explicit_terminal {
        return ExchangeFailureKind::Refused { terminal: true };
    }
    if let Some(code_status) = status
        && policy.refused_statuses.contains(&code_status)
    {
        return ExchangeFailureKind::Refused { terminal: false };
    }
    ExchangeFailureKind::Uncertain
}

/// Parse an allowlisted lowercase ASCII OAuth error code (`^[a-z_]{1,64}$`).
/// Never returns free-form `error_description` or arbitrary upstream strings.
pub fn parse_allowlisted_oauth_error(body: &[u8]) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_slice(body).ok()?;
    let code = parsed.get("error")?.as_str()?;
    is_valid_oauth_code(code).then(|| code.to_owned())
}

pub fn is_valid_oauth_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 64
        && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

/// `sha256("ocx-grant-v1\0{issuer}\0{refresh}")` matching `src/oauth/credential-protocol/grant.ts`.
pub fn credential_grant_hash(issuer: &str, refresh: &SecretString) -> String {
    let mut hasher = Sha256::new();
    hasher.update(GRANT_DOMAIN.as_bytes());
    hasher.update(issuer.as_bytes());
    hasher.update(b"\0");
    hasher.update(refresh.expose_secret().as_bytes());
    hex_lower(&hasher.finalize())
}

/// `sha256("{issuer}\0{account}")` matching `src/oauth/credential-protocol/grant.ts`.
pub fn credential_identity_hash(issuer: &str, account: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(issuer.as_bytes());
    hasher.update(b"\0");
    hasher.update(account.as_bytes());
    hex_lower(&hasher.finalize())
}

/// `sha256("ocx-used-token\0{refresh}")` matching `src/oauth/used-token-pause.ts`.
pub fn used_token_digest(refresh: &SecretString) -> String {
    let mut hasher = Sha256::new();
    hasher.update(USED_TOKEN_DOMAIN.as_bytes());
    hasher.update(refresh.expose_secret().as_bytes());
    hex_lower(&hasher.finalize())
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex_lower(&Sha256::digest(data))
}

/// Deterministic credential generation fingerprint (never embeds raw tokens).
pub fn credential_generation(creds: &OAuthCredentials) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"ocx-cred-gen-v1\0");
    hasher.update(creds.refresh.expose_secret().as_bytes());
    hasher.update(b"\0");
    hasher.update(creds.access.expose_secret().as_bytes());
    hasher.update(b"\0");
    hasher.update(creds.expires_at_ms.to_be_bytes());
    hex_lower(&hasher.finalize())
}

pub fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Decode a JWT payload segment (base64url without padding) as a JSON object.
/// Used solely for local routing/expiry hints; never as a signature proof.
pub fn decode_jwt_payload(token: &str) -> Option<serde_json::Map<String, serde_json::Value>> {
    let mut parts = token.split('.');
    let _header = parts.next()?;
    let payload_b64 = parts.next()?;
    let _sig = parts.next()?;
    if parts.next().is_some() || payload_b64.is_empty() {
        return None;
    }
    let decoded = base64url_decode(payload_b64)?;
    let value: serde_json::Value = serde_json::from_slice(&decoded).ok()?;
    match value {
        serde_json::Value::Object(map) => Some(map),
        _ => None,
    }
}

pub fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    let trimmed = match bytes.iter().rposition(|&b| b != b'=') {
        Some(idx) => &bytes[..=idx],
        None => return Some(Vec::new()),
    };
    if trimmed.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity((trimmed.len() * 3) / 4);
    let mut buf = 0u32;
    let mut bits = 0u8;
    for &b in trimmed {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1u32 << bits) - 1;
        }
    }
    Some(out)
}

pub fn form_urlencode(pairs: &[(&str, &str)]) -> SecretString {
    let mut out = String::new();
    for (idx, (k, v)) in pairs.iter().enumerate() {
        if idx > 0 {
            out.push('&');
        }
        push_form_component(&mut out, k);
        out.push('=');
        push_form_component(&mut out, v);
    }
    SecretString::new(out)
}

fn push_form_component(out: &mut String, raw: &str) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    for &b in raw.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push('+'),
            _ => {
                out.push('%');
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0f) as usize] as char);
            }
        }
    }
}

pub fn merge_refreshed_metadata(
    mut fresh: OAuthCredentials,
    previous: &OAuthCredentials,
) -> OAuthCredentials {
    fresh.source = match (fresh.source, previous.source) {
        (CredentialSource::LocalCli, _) => CredentialSource::LocalCli,
        (_, CredentialSource::LocalCli) => CredentialSource::OAuth,
        (src, _) => src,
    };
    if fresh.project_id.is_none() {
        fresh.project_id.clone_from(&previous.project_id);
    }
    if fresh.api_base_url.is_none() {
        fresh.api_base_url.clone_from(&previous.api_base_url);
    }
    if fresh.github_copilot_host.is_none() {
        fresh
            .github_copilot_host
            .clone_from(&previous.github_copilot_host);
    }
    if fresh.email.is_none() {
        fresh.email.clone_from(&previous.email);
    }
    if fresh.account_id.is_none() {
        fresh.account_id.clone_from(&previous.account_id);
    }
    if fresh.plan.is_none() {
        fresh.plan.clone_from(&previous.plan);
    }
    if fresh.organization_name.is_none() {
        fresh
            .organization_name
            .clone_from(&previous.organization_name);
    }
    if fresh.kiro.is_none() {
        fresh.kiro.clone_from(&previous.kiro);
    }
    if fresh.workbuddy.is_none() {
        fresh.workbuddy.clone_from(&previous.workbuddy);
    }
    fresh
}
