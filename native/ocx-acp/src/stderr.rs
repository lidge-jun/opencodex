//! Bounded 32 KiB, content-free recognition of known `agy` harness and recovery stderr failures.
//!
//! Mirrors `src/adapters/agy-acp/stderr.ts` and `classifyAgyStderrLine` in
//! `src/adapters/agy-acp/recovery.ts`. Raw child-authored stderr text never leaves this module.

use crate::stderr_markers::{
    TRANSPORT_DROP_MARKERS, bounded_lower, is_corrupted_thinking_signature,
    is_corrupted_thinking_signature_text, is_error_severity_line, is_quota_exhausted,
};

/// Exact 32 KiB per-line buffer ceiling matching `src/adapters/agy-acp/stderr.ts`.
pub const STDERR_LINE_LIMIT: usize = 32 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StderrFailureAction {
    Fail,
    FailAndRetire,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct StderrStats {
    pub total_bytes_seen: u64,
    pub lines_scanned: u64,
    pub dropped_oversize_lines: u64,
    pub peak_buffered_bytes: usize,
}

/// Streaming line scanner enforcing the 32 KiB line buffer cap.
/// Lines exceeding 32 KiB (or newline-free floods) drop buffered bytes immediately and
/// ignore remaining bytes until the next `\n`.
#[derive(Default)]
pub struct StderrScanner {
    buf: Vec<u8>,
    dropping: bool,
    stats: StderrStats,
}

impl std::fmt::Debug for StderrScanner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StderrScanner")
            .field("buffered_bytes", &self.buf.len())
            .field("dropping", &self.dropping)
            .field("stats", &self.stats)
            .finish()
    }
}

impl StderrScanner {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stats(&self) -> StderrStats {
        self.stats
    }

    /// Feed a raw stderr chunk, invoking `on_failure` for every matched failure line.
    pub fn push_chunk(&mut self, chunk: &[u8], mut on_failure: impl FnMut(StderrFailureAction)) {
        self.stats.total_bytes_seen = self
            .stats
            .total_bytes_seen
            .saturating_add(chunk.len() as u64);
        let mut start = 0;
        while start < chunk.len() {
            let newline = chunk[start..]
                .iter()
                .position(|&b| b == b'\n')
                .map(|i| start + i);
            let end = newline.unwrap_or(chunk.len());
            let part = &chunk[start..end];

            if !self.dropping && self.buf.len().saturating_add(part.len()) <= STDERR_LINE_LIMIT {
                self.buf.extend_from_slice(part);
                if self.buf.len() > self.stats.peak_buffered_bytes {
                    self.stats.peak_buffered_bytes = self.buf.len();
                }
            } else {
                if !self.dropping {
                    self.stats.dropped_oversize_lines += 1;
                }
                self.buf.clear();
                self.dropping = true;
            }

            let Some(nl) = newline else {
                break;
            };

            if !self.dropping {
                self.stats.lines_scanned += 1;
                let line = String::from_utf8_lossy(&self.buf);
                if let Some(action) = classify_line(&line) {
                    on_failure(action);
                }
            }
            self.buf.clear();
            self.dropping = false;
            start = nl + 1;
        }
    }
}

fn classify_line(line: &str) -> Option<StderrFailureAction> {
    if is_harness_failure_line(line) {
        return Some(if is_corrupted_thinking_signature_text(line) {
            StderrFailureAction::FailAndRetire
        } else {
            StderrFailureAction::Fail
        });
    }
    classify_agy_stderr_line(line)
}

/// Linear-time matcher for `HARNESS_FAILURE` from `src/adapters/agy-acp/stderr.ts`:
/// `^[IWEF]\d{4} \d{2}:\d{2}:\d{2}\.\d+ +\d+ (?:local_connection\.py:\d+\] harness stderr: Agent run failed:|server\.py:\d+\] (?:Failed to rebuild agent for session |Agent connection lost for session ))`
fn is_harness_failure_line(line: &str) -> bool {
    let bytes = line.as_bytes();
    if bytes.len() < 24 {
        return false;
    }
    if !matches!(bytes[0], b'I' | b'W' | b'E' | b'F') {
        return false;
    }
    if !bytes[1..5].iter().all(u8::is_ascii_digit) || bytes[5] != b' ' {
        return false;
    }
    if !bytes[6..8].iter().all(u8::is_ascii_digit)
        || bytes[8] != b':'
        || !bytes[9..11].iter().all(u8::is_ascii_digit)
        || bytes[11] != b':'
        || !bytes[12..14].iter().all(u8::is_ascii_digit)
        || bytes[14] != b'.'
    {
        return false;
    }
    let mut i = 15;
    let frac_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == frac_start {
        return false;
    }
    let sp_start = i;
    while i < bytes.len() && bytes[i] == b' ' {
        i += 1;
    }
    if i == sp_start {
        return false;
    }
    let tid_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == tid_start || i >= bytes.len() || bytes[i] != b' ' {
        return false;
    }
    i += 1;

    let rest = &line[i..];
    if let Some(after) = rest.strip_prefix("local_connection.py:") {
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        return digits > 0 && after[digits..].starts_with("] harness stderr: Agent run failed:");
    }
    if let Some(after) = rest.strip_prefix("server.py:") {
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return false;
        }
        let tail = &after[digits..];
        return tail.starts_with("] Failed to rebuild agent for session ")
            || tail.starts_with("] Agent connection lost for session ");
    }
    false
}

/// Classify a single stderr line into a recovery action, or `None` to ignore.
pub fn classify_agy_stderr_line(line: &str) -> Option<StderrFailureAction> {
    if line.trim().is_empty() || !is_error_severity_line(line) {
        return None;
    }
    let lower = bounded_lower(line);
    if is_corrupted_thinking_signature(&lower) {
        return Some(StderrFailureAction::FailAndRetire);
    }
    if is_quota_exhausted(&lower) {
        return None;
    }
    if TRANSPORT_DROP_MARKERS.iter().any(|m| lower.contains(m)) {
        return Some(StderrFailureAction::Fail);
    }
    None
}

use crate::protocol::{ACP_AUTH_REQUIRED, AcpFailureCode};
use serde_json::Value;

pub fn classify_agy_prompt_error(
    code: Option<i64>,
    message: &str,
    data: Option<&Value>,
) -> Option<AcpFailureCode> {
    let mut lower = bounded_lower(message);
    if code == Some(ACP_AUTH_REQUIRED)
        || (code == Some(-32603) && message.starts_with("No browser is available here"))
        || [
            "authentication required",
            "sign in required",
            "not signed in",
            "login required",
        ]
        .iter()
        .any(|s| lower.contains(s))
    {
        return Some(AcpFailureCode::LoginRequired);
    }
    let message_len = lower.len();
    if let Some(value) = data {
        collect_details(value, 0, &mut 64, &mut lower, message_len + 16 * 1024);
    }
    let signature = [
        "thought_signature",
        "thought signature",
        "thoughtsignature",
        "thinking_signature",
        "thinking signature",
        "thinkingsignature",
    ];
    if is_corrupted_thinking_signature(&lower)
        || (signature.iter().any(|s| lower.contains(s))
            && ["failed", "error", "verification"]
                .iter()
                .any(|s| lower.contains(s)))
    {
        return Some(AcpFailureCode::CorruptedThinkingSignature);
    }
    if code == Some(429) || is_quota_exhausted(&lower) {
        return Some(AcpFailureCode::QuotaExhausted);
    }
    static OVERLOAD: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?-u:\b503 (?:service unavailable|server overloaded)\b)").unwrap()
    });
    if OVERLOAD.is_match(&lower[..message_len]) {
        return Some(AcpFailureCode::Overloaded);
    }
    if lower.contains("goaway") || TRANSPORT_DROP_MARKERS.iter().any(|s| lower.contains(s)) {
        return Some(AcpFailureCode::TransientTransportDrop);
    }
    None
}

fn collect_details(value: &Value, depth: usize, nodes: &mut usize, out: &mut String, limit: usize) {
    if depth > 8 || *nodes == 0 || out.len() >= limit {
        return;
    }
    *nodes -= 1;
    if let Some(s) = value.as_str() {
        out.push(' ');
        let n = s.floor_char_boundary((limit - out.len()).min(1024));
        out.push_str(&s[..n].to_ascii_lowercase());
    } else if depth < 8 {
        let mut visit = |v: &Value| {
            collect_details(v, depth + 1, nodes, out, limit);
            *nodes == 0 || out.len() >= limit
        };
        match value {
            Value::Array(values) => {
                values.iter().any(&mut visit);
            }
            Value::Object(values) => {
                values.values().any(&mut visit);
            }
            _ => {}
        }
    }
}
