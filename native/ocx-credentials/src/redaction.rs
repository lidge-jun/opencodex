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
    let mut out = String::with_capacity(key.len() + 4);
    let mut prev_alnum_lower_or_digit = false;
    for ch in key.chars() {
        if ch == '-' {
            out.push('_');
            prev_alnum_lower_or_digit = false;
        } else if ch.is_ascii_uppercase() {
            if prev_alnum_lower_or_digit {
                out.push('_');
            }
            out.push(ch.to_ascii_lowercase());
            prev_alnum_lower_or_digit = false;
        } else {
            out.push(ch.to_ascii_lowercase());
            prev_alnum_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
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
