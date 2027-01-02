use crate::auth_store::OAuthCredentials;
use crate::error::CredentialError;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

const GRANT_DOMAIN: &str = "ocx-grant-v1\0";
const USED_TOKEN_DOMAIN: &str = "ocx-used-token\0";
const CODEX_GRANT_PREFIX: &str = "codex-refresh-grant:";

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn credential_grant(issuer: &str, refresh_token: &str) -> Result<String, CredentialError> {
    if issuer.is_empty() || refresh_token.is_empty() {
        return Err(CredentialError::InvalidInput(
            "a credential grant needs an issuer and a refresh token".to_owned(),
        ));
    }
    let mut payload =
        String::with_capacity(GRANT_DOMAIN.len() + issuer.len() + 1 + refresh_token.len());
    payload.push_str(GRANT_DOMAIN);
    payload.push_str(issuer);
    payload.push('\0');
    payload.push_str(refresh_token);
    Ok(sha256_hex(payload.as_bytes()))
}

pub fn is_credential_grant(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn credential_identity(issuer: &str, account: &str) -> String {
    let mut payload = String::with_capacity(issuer.len() + 1 + account.len());
    payload.push_str(issuer);
    payload.push('\0');
    payload.push_str(account);
    sha256_hex(payload.as_bytes())
}

pub fn used_token_digest(refresh_token: &str) -> String {
    let mut payload = String::with_capacity(USED_TOKEN_DOMAIN.len() + refresh_token.len());
    payload.push_str(USED_TOKEN_DOMAIN);
    payload.push_str(refresh_token);
    sha256_hex(payload.as_bytes())
}

pub fn refresh_grant_fingerprint(refresh_token: &str) -> String {
    let mut payload = String::with_capacity(CODEX_GRANT_PREFIX.len() + refresh_token.len());
    payload.push_str(CODEX_GRANT_PREFIX);
    payload.push_str(refresh_token);
    sha256_hex(payload.as_bytes())
}

pub fn new_account_id(account_id: Option<&str>, email: Option<&str>, refresh: &str) -> String {
    let identity = account_id.or(email).unwrap_or(refresh);
    sha256_hex(identity.as_bytes())[..32].to_owned()
}

pub fn credential_generation(cred: &OAuthCredentials) -> Result<String, CredentialError> {
    let mut out = String::from("[");
    push_json_string(&mut out, &cred.refresh)?;
    out.push(',');
    push_json_string(&mut out, &cred.access)?;
    out.push(',');
    out.push_str(&cred.expires.to_string());

    if let Some(workbuddy) = cred.workbuddy.as_ref() {
        out.push(',');
        push_ordered_object(
            &mut out,
            workbuddy,
            &["uid", "domain", "enterpriseId", "refreshExpiresAt"],
        )?;
    }
    if let Some(m365) = cred.m365.as_ref() {
        out.push(',');
        push_ordered_object(&mut out, m365, &["cookie", "accountId", "roster"])?;
    }
    if let Some(host) = cred.github_copilot_host.as_deref() {
        out.push(',');
        push_json_string(&mut out, host)?;
    }
    out.push(']');
    Ok(sha256_hex(out.as_bytes()))
}

fn push_json_string(out: &mut String, s: &str) -> Result<(), CredentialError> {
    let encoded = serde_json::to_string(s)
        .map_err(|err| CredentialError::InvalidInput(format!("json encode failed: {err}")))?;
    out.push_str(&encoded);
    Ok(())
}

fn push_ordered_object(
    out: &mut String,
    value: &Value,
    preferred_order: &[&str],
) -> Result<(), CredentialError> {
    let Some(map) = value.as_object() else {
        let encoded = serde_json::to_string(value)
            .map_err(|err| CredentialError::InvalidInput(format!("json encode failed: {err}")))?;
        out.push_str(&encoded);
        return Ok(());
    };
    push_ordered_map(out, map, preferred_order)
}

fn push_ordered_map(
    out: &mut String,
    map: &Map<String, Value>,
    preferred_order: &[&str],
) -> Result<(), CredentialError> {
    out.push('{');
    let mut first = true;
    for &key in preferred_order {
        if let Some(val) = map.get(key) {
            if !first {
                out.push(',');
            }
            first = false;
            push_json_string(out, key)?;
            out.push(':');
            let encoded = serde_json::to_string(val).map_err(|err| {
                CredentialError::InvalidInput(format!("json encode failed: {err}"))
            })?;
            out.push_str(&encoded);
        }
    }
    for (key, val) in map {
        if preferred_order.contains(&key.as_str()) {
            continue;
        }
        if !first {
            out.push(',');
        }
        first = false;
        push_json_string(out, key)?;
        out.push(':');
        let encoded = serde_json::to_string(val)
            .map_err(|err| CredentialError::InvalidInput(format!("json encode failed: {err}")))?;
        out.push_str(&encoded);
    }
    out.push('}');
    Ok(())
}

pub fn uuid_v4() -> Result<String, CredentialError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)
        .map_err(|err| CredentialError::Io(format!("random bytes unavailable: {err}")))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    ))
}

pub fn random_hex(byte_len: usize) -> Result<String, CredentialError> {
    let mut bytes = vec![0u8; byte_len];
    getrandom::fill(&mut bytes)
        .map_err(|err| CredentialError::Io(format!("random bytes unavailable: {err}")))?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(byte_len * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    Ok(out)
}
