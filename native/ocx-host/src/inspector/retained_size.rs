//! Retained memory sizing, bounded raw-body serialization, and safe session file stems.

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::advisor::budget::hex_encode;
use crate::secret::{REDACTED, redact_text};

use super::{CapturedTurn, StoredSession};

pub const MAX_RAW_BODY_JSON_CHARS: usize = 512 * 1024;
pub const MAX_RAW_BODY_TURNS_PER_SESSION: usize = 3;

pub fn serialize_bounded_raw_body(raw_body: &Value, redact: bool) -> (Option<String>, bool) {
    let cleaned = sanitize_raw_body_value(raw_body, redact, 0);
    let Ok(text) = serde_json::to_string_pretty(&cleaned) else {
        return (None, false);
    };
    let char_count = text.chars().count();
    if char_count > MAX_RAW_BODY_JSON_CHARS {
        let head: String = text.chars().take(MAX_RAW_BODY_JSON_CHARS).collect();
        return (
            Some(format!(
                "{head}\n… [truncated {} chars]",
                char_count - MAX_RAW_BODY_JSON_CHARS
            )),
            true,
        );
    }
    (Some(text), false)
}

fn sanitize_raw_body_value(value: &Value, redact: bool, depth: usize) -> Value {
    if depth > 12 {
        return Value::String("[…]".to_owned());
    }
    match value {
        Value::String(s) => Value::String(if redact { redact_text(s) } else { s.clone() }),
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|v| sanitize_raw_body_value(v, redact, depth + 1))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if redact && is_sensitive_field(k) {
                    out.insert(k.clone(), Value::String(REDACTED.to_owned()));
                } else if let Value::String(s) = v
                    && s.len() > 512
                    && (s.starts_with("data:")
                        || matches!(k.as_str(), "data" | "encrypted_content" | "signature"))
                {
                    let label = if k.is_empty() { "media" } else { k.as_str() };
                    out.insert(
                        k.clone(),
                        Value::String(format!("[{label}: {} chars]", s.len())),
                    );
                } else {
                    out.insert(k.clone(), sanitize_raw_body_value(v, redact, depth + 1));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Anchored credential-bearing key check matching `SENSITIVE_KEY_PATTERN` in `src/lib/redact.ts`.
pub(crate) fn is_sensitive_field(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "authorization"
            | "proxy-authorization"
            | "cookie"
            | "set-cookie"
            | "set-cookie2"
            | "x-api-key"
            | "x-opencodex-api-key"
            | "x-goog-api-key"
            | "x-amz-security-token"
            | "x-dsh-auth-token"
            | "x-openai-agent-assertion"
            | "token"
            | "secret"
            | "password"
    ) {
        return true;
    }
    let compact: String = lower.chars().filter(|&c| c != '-' && c != '_').collect();
    let sep_only_valid = lower
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    sep_only_valid
        && matches!(
            compact.as_str(),
            "apikey"
                | "copilotsessiontoken"
                | "sessiontoken"
                | "accesstoken"
                | "refreshtoken"
                | "idtoken"
                | "clientsecret"
                | "profilearn"
                | "exaapikey"
        )
}

/// Safe filesystem stem for a session ID (never allows path traversal).
pub fn safe_session_stem(session_id: &str) -> String {
    let cleaned: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    let mut hasher = Sha256::new();
    hasher.update(session_id.as_bytes());
    let suffix = &hex_encode(&hasher.finalize())[..12];
    if cleaned.is_empty() {
        format!("sess-{suffix}")
    } else {
        format!("{cleaned}-{suffix}")
    }
}

/// Conservative expanded-size accounting matching `src/session-inspector/retained-size.ts`,
/// short-circuiting immediately above `limit` (`limit + 1`).
pub fn expanded_retained_bytes(value: &Value, limit: usize) -> usize {
    let mut stack: Vec<&Value> = vec![value];
    let mut total: usize = 0;
    while let Some(current) = stack.pop() {
        if total > limit {
            return limit.saturating_add(1);
        }
        match current {
            Value::Null | Value::Bool(_) => total = total.saturating_add(4),
            Value::Number(_) => total = total.saturating_add(8),
            Value::String(s) => {
                let utf16_units = s.encode_utf16().count();
                total = total.saturating_add(s.len().max(utf16_units.saturating_mul(2)));
            }
            Value::Array(arr) => {
                total = total.saturating_add(32 + arr.len().saturating_mul(8));
                if total <= limit {
                    for item in arr.iter().rev() {
                        stack.push(item);
                    }
                }
            }
            Value::Object(map) => {
                total = total.saturating_add(64 + map.len().saturating_mul(16));
                if total <= limit {
                    for (k, v) in map {
                        let k_utf16 = k.encode_utf16().count();
                        total = total.saturating_add(k.len().max(k_utf16.saturating_mul(2)));
                        if total > limit {
                            return limit.saturating_add(1);
                        }
                        stack.push(v);
                    }
                }
            }
        }
    }
    if total > limit {
        limit.saturating_add(1)
    } else {
        total
    }
}

pub fn retained_turn_bytes(turn: &CapturedTurn, limit: usize) -> usize {
    let Ok(val) = serde_json::to_value(turn) else {
        return limit.saturating_add(1);
    };
    expanded_retained_bytes(&val, limit)
}

pub fn retained_session_bytes(session: &StoredSession, limit: usize) -> usize {
    let mut total = 128usize
        .saturating_add(session.id.len() * 2)
        .saturating_add(session.title.len() * 2)
        .saturating_add(session.turns.len().saturating_mul(8));
    if let Some(ref c) = session.conversation_id {
        total = total.saturating_add(c.len() * 2);
    }
    if let Some(ref cl) = session.client {
        total = total.saturating_add(cl.len() * 2);
    }
    if total > limit {
        return limit.saturating_add(1);
    }
    for turn in &session.turns {
        let remaining = limit.saturating_sub(total);
        let sz = retained_turn_bytes(turn, remaining);
        total = total.saturating_add(sz);
        if total > limit {
            return limit.saturating_add(1);
        }
    }
    total
}
