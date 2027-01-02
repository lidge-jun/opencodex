use crate::hash::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const REDACTED_LITERAL: &str = "[REDACTED]";

const FORBIDDEN_EXACT: &[&str] = &[
    "access",
    "refresh",
    "authorization",
    "bearer",
    "code",
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "client_secret",
    "oauth_code",
    "code_verifier",
    "clientsecret",
    "device_auth_id",
    "cookie",
    "oauth_access_token",
    "api_key",
    "apikey",
    "headers",
    "password",
    "passwd",
    "secret",
];

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(transparent)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn fingerprint(&self) -> String {
        redact_with_fingerprint(&self.0)
    }
}

impl From<String> for SecretString {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for SecretString {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED_LITERAL)
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED_LITERAL)
    }
}

pub fn redact_token(token: &str) -> String {
    if token.is_empty() {
        return String::new();
    }
    REDACTED_LITERAL.to_owned()
}

pub fn redact_with_fingerprint(token: &str) -> String {
    if token.is_empty() {
        return String::new();
    }
    let digest = sha256_hex(token.as_bytes());
    format!("[REDACTED:sha256:{}]", &digest[..12])
}

fn normalize_field_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    let mut out = String::with_capacity(key.len() + 4);
    for (idx, &ch) in chars.iter().enumerate() {
        if ch == '-' {
            out.push('_');
            continue;
        }
        if ch.is_ascii_uppercase() {
            let prev = idx.checked_sub(1).map(|i| chars[i]);
            let next = chars.get(idx + 1).copied();
            let boundary_from_lower =
                prev.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit());
            let acronym_end = prev.is_some_and(|p| p.is_ascii_uppercase())
                && next.is_some_and(|n| n.is_ascii_lowercase());
            if boundary_from_lower || acronym_end {
                out.push('_');
            }
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch.to_ascii_lowercase());
        }
    }
    out
}

pub fn is_forbidden_secret_key(key: &str) -> bool {
    let normalized = normalize_field_key(key);
    FORBIDDEN_EXACT.contains(&normalized.as_str())
        || normalized.ends_with("_token")
        || normalized.ends_with("_secret")
        || normalized.ends_with("_code")
        || normalized.ends_with("_password")
        || normalized.ends_with("_api_key")
}

pub fn redact_json_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (key, entry) in map {
                if is_forbidden_secret_key(key) {
                    let replacement = match entry {
                        Value::String(raw) if raw.is_empty() => Value::String(String::new()),
                        Value::Null => Value::Null,
                        _ => Value::String(REDACTED_LITERAL.to_owned()),
                    };
                    out.insert(key.clone(), replacement);
                } else {
                    out.insert(key.clone(), redact_json_value(entry));
                }
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(redact_json_value).collect()),
        other => other.clone(),
    }
}

pub fn redact_auth_store_json(raw: &Value) -> Value {
    redact_json_value(raw)
}

pub fn redact_codex_accounts_json(raw: &Value) -> Value {
    redact_json_value(raw)
}
