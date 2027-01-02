//! Versioned NDJSON wire protocol for the on-demand TypeScript file-editor worker
//! (`src/workers/file-editor-protocol.ts`).

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::secret::{REDACTED, redact_text};

pub const FILE_EDITOR_PROTOCOL_VERSION: u32 = 1;
pub const MAX_WORKER_LINE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CORRELATION_ID_BYTES: usize = 128;

const OCX_SECRET_PREFIXES: [&str; 8] = [
    "ocx_admin_",
    "ocx_session_",
    "ocx_data_",
    "ocx_device_",
    "ocx_proof_",
    "ocx_pair_",
    "ocx_hub_relay_",
    "ocxrw_",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WorkerOp {
    #[serde(rename = "worker.ping")]
    Ping,
    #[serde(rename = "client.prepare")]
    ClientPrepare,
    #[serde(rename = "client.apply")]
    ClientApply,
    #[serde(rename = "routing.restore")]
    RoutingRestore,
    #[serde(rename = "codex-app.restart")]
    CodexAppRestart,
    #[serde(rename = "codex-settings.apply")]
    CodexSettingsApply,
}

impl WorkerOp {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ping => "worker.ping",
            Self::ClientPrepare => "client.prepare",
            Self::ClientApply => "client.apply",
            Self::RoutingRestore => "routing.restore",
            Self::CodexAppRestart => "codex-app.restart",
            Self::CodexSettingsApply => "codex-settings.apply",
        }
    }

    pub const fn is_mutating(self) -> bool {
        matches!(
            self,
            Self::ClientApply
                | Self::RoutingRestore
                | Self::CodexAppRestart
                | Self::CodexSettingsApply
        )
    }
}

impl fmt::Display for WorkerOp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum WorkerErrorCode {
    InvalidJson,
    InvalidRequest,
    UnsupportedVersion,
    UnknownOperation,
    ConcurrentEditConflict,
    UncertainWrite,
    Refused,
    Cancelled,
    InternalError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerRequest {
    pub id: String,
    pub version: u32,
    pub op: WorkerOp,
    pub params: Value,
}

impl WorkerRequest {
    pub fn new(id: String, op: WorkerOp, params: Value) -> Result<Self, String> {
        let trimmed = id.trim();
        if trimmed.is_empty() || id.len() > MAX_CORRELATION_ID_BYTES {
            return Err("worker request correlation id must be 1..=128 bytes".to_owned());
        }
        if !params.is_object() {
            return Err("worker request params must be a JSON object".to_owned());
        }
        Ok(Self {
            id,
            version: FILE_EDITOR_PROTOCOL_VERSION,
            op,
            params,
        })
    }

    pub fn serialize_bounded_line(&self) -> Result<Vec<u8>, String> {
        let mut bytes = serde_json::to_vec(self)
            .map_err(|e| format!("failed to serialize worker request: {e}"))?;
        if bytes.len() > MAX_WORKER_LINE_BYTES {
            return Err(format!(
                "worker request exceeds max line size of {MAX_WORKER_LINE_BYTES} bytes"
            ));
        }
        bytes.push(b'\n');
        Ok(bytes)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WorkerErrorPayload {
    pub code: WorkerErrorCode,
    pub message: String,
    pub retryable: bool,
    #[serde(default)]
    pub details: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkerResponse {
    Ok {
        id: String,
        result: Value,
    },
    Err {
        id: Option<String>,
        error: WorkerErrorPayload,
    },
}

#[derive(Debug, Deserialize)]
struct RawWorkerResponse {
    id: Option<String>,
    version: u32,
    ok: bool,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<WorkerErrorPayload>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolParseError {
    FrameTooLarge {
        limit: usize,
    },
    EmptyResponse,
    UnterminatedFrame,
    TrailingData,
    InvalidJson(String),
    UnsupportedVersion(u32),
    CorrelationMismatch {
        expected: String,
        actual: Option<String>,
    },
    MalformedEnvelope(String),
}

impl fmt::Display for ProtocolParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FrameTooLarge { limit } => {
                write!(
                    f,
                    "worker response exceeded {limit}-byte NDJSON frame limit"
                )
            }
            Self::EmptyResponse => f.write_str("worker closed stdout without sending a response"),
            Self::UnterminatedFrame => {
                f.write_str("worker closed stdout before terminating NDJSON frame with newline")
            }
            Self::TrailingData => {
                f.write_str("worker emitted unexpected trailing data after NDJSON response frame")
            }
            Self::InvalidJson(detail) => write!(f, "worker returned malformed JSON: {detail}"),
            Self::UnsupportedVersion(v) => {
                write!(
                    f,
                    "worker returned unsupported protocol version {v} (expected {FILE_EDITOR_PROTOCOL_VERSION})"
                )
            }
            Self::CorrelationMismatch { expected, actual } => write!(
                f,
                "worker response correlation id mismatch (expected {expected}, got {:?})",
                actual
            ),
            Self::MalformedEnvelope(msg) => write!(f, "malformed worker response envelope: {msg}"),
        }
    }
}

pub fn parse_worker_response_line(
    raw_line: &[u8],
    expected_id: &str,
) -> Result<WorkerResponse, ProtocolParseError> {
    let trimmed = trim_line_endings(raw_line);
    if trimmed.is_empty() {
        return Err(ProtocolParseError::EmptyResponse);
    }
    if trimmed.len() > MAX_WORKER_LINE_BYTES {
        return Err(ProtocolParseError::FrameTooLarge {
            limit: MAX_WORKER_LINE_BYTES,
        });
    }
    let parsed: RawWorkerResponse = serde_json::from_slice(trimmed)
        .map_err(|e| ProtocolParseError::InvalidJson(sanitize_worker_text(&e.to_string())))?;
    if parsed.version != FILE_EDITOR_PROTOCOL_VERSION {
        return Err(ProtocolParseError::UnsupportedVersion(parsed.version));
    }
    if parsed.id.as_deref() != Some(expected_id) {
        return Err(ProtocolParseError::CorrelationMismatch {
            expected: expected_id.to_owned(),
            actual: parsed.id,
        });
    }
    if parsed.ok {
        let Some(result) = parsed.result else {
            return Err(ProtocolParseError::MalformedEnvelope(
                "ok=true response missing result object".to_owned(),
            ));
        };
        if !result.is_object() {
            return Err(ProtocolParseError::MalformedEnvelope(
                "ok=true response result must be a JSON object".to_owned(),
            ));
        }
        return Ok(WorkerResponse::Ok {
            id: expected_id.to_owned(),
            result,
        });
    }
    let Some(mut err) = parsed.error else {
        return Err(ProtocolParseError::MalformedEnvelope(
            "ok=false response missing error payload".to_owned(),
        ));
    };
    err.message = sanitize_worker_text(&err.message);
    err.details = err.details.map(|d| sanitize_json_value(d, 0));
    Ok(WorkerResponse::Err {
        id: Some(expected_id.to_owned()),
        error: err,
    })
}

fn trim_line_endings(mut bytes: &[u8]) -> &[u8] {
    while let Some(&last) = bytes.last() {
        if last == b'\n' || last == b'\r' {
            bytes = &bytes[..bytes.len() - 1];
        } else {
            break;
        }
    }
    bytes
}

pub fn sanitize_worker_text(input: &str) -> String {
    let mut scrubbed = redact_user_paths(input);
    scrubbed = redact_text(&scrubbed);
    for prefix in OCX_SECRET_PREFIXES {
        scrubbed = redact_prefixed_tokens(&scrubbed, prefix);
    }
    scrubbed
}

fn redact_user_paths(input: &str) -> String {
    let mut out = input.to_owned();
    for root in ["/Users/", "/home/"] {
        out = replace_home_prefix(&out, root, '/');
    }
    replace_windows_home_prefix(&out)
}

fn replace_home_prefix(input: &str, prefix: &str, sep: char) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(prefix) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + prefix.len()..];
        let seg_len = after
            .bytes()
            .take_while(|b| {
                *b != sep as u8
                    && !b.is_ascii_whitespace()
                    && !matches!(b, b'\'' | b'"' | b')' | b']' | b',' | b';')
            })
            .count();
        if seg_len == 0 {
            out.push_str(prefix);
            rest = after;
        } else {
            out.push('~');
            rest = &after[seg_len..];
        }
    }
    out.push_str(rest);
    out
}

fn replace_windows_home_prefix(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + 9 <= bytes.len()
            && bytes[i].is_ascii_alphabetic()
            && bytes[i + 1] == b':'
            && bytes[i + 2] == b'\\'
            && bytes[i + 3..i + 9].eq_ignore_ascii_case(b"Users\\")
        {
            let after = &input[i + 9..];
            let seg_len = after
                .bytes()
                .take_while(|b| {
                    *b != b'\\'
                        && *b != b'/'
                        && !b.is_ascii_whitespace()
                        && !matches!(b, b'\'' | b'"' | b')' | b']' | b',' | b';')
                })
                .count();
            if seg_len > 0 {
                out.push('~');
                i += 9 + seg_len;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_prefixed_tokens(input: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(prefix) {
        out.push_str(&rest[..pos]);
        out.push_str(REDACTED);
        let after = &rest[pos + prefix.len()..];
        let token_len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-' || *b == b'.')
            .count();
        rest = &after[token_len..];
    }
    out.push_str(rest);
    out
}

pub fn sanitize_json_value(value: Value, depth: usize) -> Value {
    if depth > 8 {
        return Value::String("[TRUNCATED]".to_owned());
    }
    match value {
        Value::String(s) => Value::String(sanitize_worker_text(&s)),
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .map(|v| sanitize_json_value(v, depth + 1))
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, v)| (k, sanitize_json_value(v, depth + 1)))
                .collect(),
        ),
        other => other,
    }
}

pub fn generate_correlation_id(seq: u64) -> String {
    let mut nonce = [0u8; 8];
    if getrandom::fill(&mut nonce).is_err() {
        nonce = seq.to_le_bytes();
    }
    let mut hex = String::with_capacity(16);
    for byte in nonce {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("ocx-w-{seq}-{hex}")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn parses_valid_ok_and_error_envelopes_and_rejects_mismatches() {
        let ok_line = br#"{"id":"req-1","version":1,"ok":true,"result":{"engine":"ts"}}"#;
        let parsed = parse_worker_response_line(ok_line, "req-1").expect("valid ok");
        assert!(matches!(parsed, WorkerResponse::Ok { id, .. } if id == "req-1"));

        let mismatch = parse_worker_response_line(ok_line, "req-2").expect_err("id mismatch");
        assert!(matches!(
            mismatch,
            ProtocolParseError::CorrelationMismatch { .. }
        ));

        let bad_ver = br#"{"id":"req-1","version":2,"ok":true,"result":{}}"#;
        let ver_err = parse_worker_response_line(bad_ver, "req-1").expect_err("version mismatch");
        assert_eq!(ver_err, ProtocolParseError::UnsupportedVersion(2));

        let oversized = vec![b'a'; MAX_WORKER_LINE_BYTES + 1];
        let size_err = parse_worker_response_line(&oversized, "req-1").expect_err("oversized");
        assert_eq!(
            size_err,
            ProtocolParseError::FrameTooLarge {
                limit: MAX_WORKER_LINE_BYTES
            }
        );
    }

    #[test]
    fn redacts_opencodex_token_prefixes_in_errors() {
        let tok = format!("{}{}", "ocx_admin_", "a".repeat(24));
        let line = serde_json::to_vec(&json!({
            "id": "r1",
            "version": 1,
            "ok": false,
            "error": {
                "code": "REFUSED",
                "message": format!("bad secret {tok}"),
                "retryable": false,
                "details": { "leak": format!("token={tok}") }
            }
        }))
        .expect("serialize");
        let parsed = parse_worker_response_line(&line, "r1").expect("err envelope");
        match parsed {
            WorkerResponse::Err { error, .. } => {
                assert!(!error.message.contains(&tok));
                assert!(error.message.contains(REDACTED));
                let details = error.details.expect("details").to_string();
                assert!(!details.contains(&tok));
            }
            _ => panic!("expected error response"),
        }
    }
}
