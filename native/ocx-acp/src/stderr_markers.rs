// Trimmed copy of goat-si/goat@9f94716d7c13f57d13e60858cac709c9449e944a crates/goat2-engine-acp/src/agents/antigravity_recovery.rs (MIT).
// Left out: everything except the marker tables and the tests of one stderr line.
// Changed: shorter names, narrower words for a corrupt signature, and no "quota reached" marker.

const MAX_SCAN_BYTES: usize = 16 * 1024;

const SIGNATURE_MARKERS: &[&str] = &[
    "thought_signature",
    "thought signature",
    "thoughtsignature",
    "thinking_signature",
    "thinking signature",
    "thinkingsignature",
];

const STDERR_SIGNATURE_CORRUPTION_CONTEXT: &[&str] = &[
    "invalid",
    "corrupt",
    "mismatch",
    "missing",
    "malformed",
    "rejected",
    "bad",
    "expired",
    "unexpected",
    "cannot verify",
    "verification failed",
    "failed to verify",
    "failed to validate",
];

const QUOTA_MARKERS: &[&str] = &[
    "resource_exhausted",
    "quota_exhausted",
    "quota exhausted",
    "quota exceeded",
    "model quota",
    "too many requests",
    "rate_limit_exceeded",
    "ratelimitexceeded",
    "quotaresettimestamp",
    "quota_reset_timestamp",
];

const HTTP_429_MARKERS: &[&str] = &[
    "http 429",
    "http/1.1 429",
    "http/2 429",
    "status 429",
    "status: 429",
    "status=429",
    "statuscode 429",
    "statuscode: 429",
    "status_code 429",
    "status_code: 429",
    "code 429",
    "code: 429",
    "code=429",
    "error 429",
    "429 too many",
    "429 resource_exhausted",
];

pub(crate) const TRANSPORT_DROP_MARKERS: &[&str] = &[
    "rst_stream",
    "stream closed",
    "stream reset",
    "stream terminated",
    "transport closing",
    "transport is closing",
    "connection reset",
    "connection dropped",
    "broken pipe",
    "unexpected eof",
    "early eof",
    "eof while reading",
    "h2 protocol error",
    "http2 error",
    "grpc unavailable",
    "status::unavailable",
    "channel closed",
    "error reading a body from connection",
    "stream ended unexpectedly",
];

const STDERR_ERROR_PREFIXES: &[&str] = &[
    "error:",
    "[error]",
    "fatal:",
    "[fatal]",
    "panic:",
    "thread '",
    "unhandled",
    "rpc error",
    "agent run failed",
    "stream failed",
    "transport failed",
];

pub(crate) fn bounded_lower(text: &str) -> String {
    let mut end = text.len().min(MAX_SCAN_BYTES);
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_ascii_lowercase()
}

pub(crate) fn is_corrupted_thinking_signature_text(text: &str) -> bool {
    let lower = bounded_lower(text);
    is_corrupted_thinking_signature(&lower)
}

pub(crate) fn is_corrupted_thinking_signature(lower: &str) -> bool {
    if SIGNATURE_MARKERS.iter().any(|m| lower.contains(m))
        && STDERR_SIGNATURE_CORRUPTION_CONTEXT
            .iter()
            .any(|c| lower.contains(c))
    {
        return true;
    }
    (lower.contains("corrupted signature") || lower.contains("signature mismatch"))
        && (lower.contains("thought")
            || lower.contains("thinking")
            || lower.contains("conversation")
            || lower.contains("history"))
}

pub(crate) fn is_quota_exhausted(lower: &str) -> bool {
    if QUOTA_MARKERS.iter().any(|m| lower.contains(m))
        || HTTP_429_MARKERS.iter().any(|m| lower.contains(m))
    {
        return true;
    }
    lower.contains("rate limit")
        && (lower.contains("exceed")
            || lower.contains("reach")
            || lower.contains("exhaust")
            || lower.contains("retry"))
}

fn is_glog_severity(trimmed: &str, severities: &[u8]) -> bool {
    let b = trimmed.as_bytes();
    b.len() >= 6
        && severities.contains(&b[0])
        && b[1..5].iter().all(u8::is_ascii_digit)
        && b[5] == b' '
}

pub(crate) fn is_error_severity_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    if is_glog_severity(trimmed, b"IWD") {
        return false;
    }
    if is_glog_severity(trimmed, b"EF") {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    const IGNORED_PREFIXES: &[&str] = &[
        "info:", "info ", "[info]", "debug:", "debug ", "[debug]", "warn:", "warning:", "[warn]",
    ];
    if IGNORED_PREFIXES.iter().any(|p| lower.starts_with(p)) {
        return false;
    }
    STDERR_ERROR_PREFIXES.iter().any(|p| lower.contains(p))
}
