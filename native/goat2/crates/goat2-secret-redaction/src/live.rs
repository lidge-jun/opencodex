//! Live secret values: exact values the host handed to a running child process (project secrets
//! injected into a script's environment, P15-PR5). While a registration lives, every redaction call
//! in this crate ([crate::redact_text], [crate::redact_diagnostic] and their variants) replaces the
//! value too, so text GOAT stores (tool output, script log lines, diagnostics) never holds it, even
//! when the value has no credential shape the ruleset could recognise.
//!
//! Values stay in memory only. Dropping a [LiveSecret] removes its entry and zeroes both copies.

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{LazyLock, RwLock};

/// Values shorter than this many bytes are not registered: every redaction call in the process
/// replaces a registered value, so a short one (`root`, `true`, a port) would rewrite unrelated
/// text of every thread while it is registered. Shorter values still reach the child; the shared
/// ruleset is all that redacts them.
pub const MIN_LIVE_SECRET_BYTES: usize = 8;

struct Entry {
    id: u64,
    value: Vec<u8>,
}

/// Registered values, longest first so a value that contains another is replaced whole.
static LIVE: LazyLock<RwLock<Vec<Entry>>> = LazyLock::new(|| RwLock::new(Vec::new()));
/// Entries in [LIVE]; read without the lock so redaction with nothing registered costs one load.
static LIVE_COUNT: AtomicUsize = AtomicUsize::new(0);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// One registered value. Dropping it unregisters the value. `Debug` never shows it.
pub struct LiveSecret {
    id: u64,
}

impl std::fmt::Debug for LiveSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("LiveSecret(<redacted>)")
    }
}

/// Registers `value` until the returned guard drops. Values shorter than
/// [MIN_LIVE_SECRET_BYTES] are refused (`None`).
pub fn register_live_secret(value: &str) -> Option<LiveSecret> {
    if value.len() < MIN_LIVE_SECRET_BYTES {
        return None;
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let mut live = LIVE.write().unwrap_or_else(|p| p.into_inner());
    let at = live
        .iter()
        .position(|entry| entry.value.len() < value.len())
        .unwrap_or(live.len());
    live.insert(
        at,
        Entry {
            id,
            value: value.as_bytes().to_vec(),
        },
    );
    LIVE_COUNT.store(live.len(), Ordering::SeqCst);
    Some(LiveSecret { id })
}

impl Drop for LiveSecret {
    fn drop(&mut self) {
        let mut live = LIVE.write().unwrap_or_else(|p| p.into_inner());
        if let Some(at) = live.iter().position(|entry| entry.id == self.id) {
            let mut entry = live.remove(at);
            zero(&mut entry.value);
        }
        LIVE_COUNT.store(live.len(), Ordering::SeqCst);
    }
}

fn zero(bytes: &mut [u8]) {
    bytes.fill(0);
    std::hint::black_box(&mut *bytes);
    std::sync::atomic::compiler_fence(Ordering::SeqCst);
}

/// Multiple live secret variants (raw, JSON-escaped, URL-encoded) released and zeroized on drop.
#[derive(Default)]
pub struct LiveSecretGroup {
    guards: Vec<LiveSecret>,
}

impl std::fmt::Debug for LiveSecretGroup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveSecretGroup")
            .field("count", &self.guards.len())
            .finish()
    }
}

/// Registers 3 forms of `value` simultaneously (raw, JSON-escaped, and URL-encoded) when
/// `value.len() >= MIN_LIVE_SECRET_BYTES`. Duplicate encoded forms are deduplicated.
pub fn register_live_secret_variants(value: &str) -> Option<LiveSecretGroup> {
    if value.len() < MIN_LIVE_SECRET_BYTES {
        return None;
    }
    let mut forms: Vec<String> = Vec::with_capacity(3);
    forms.push(value.to_owned());
    if let Ok(json_lit) = serde_json::to_string(value)
        && json_lit.len() >= 2
    {
        let escaped = &json_lit[1..json_lit.len() - 1];
        if escaped.len() >= MIN_LIVE_SECRET_BYTES && !forms.iter().any(|f| f == escaped) {
            forms.push(escaped.to_owned());
        }
    }
    let url_encoded = percent_encode_uri_component(value);
    if url_encoded.len() >= MIN_LIVE_SECRET_BYTES && !forms.iter().any(|f| f == &url_encoded) {
        forms.push(url_encoded);
    }
    let guards: Vec<LiveSecret> = forms
        .iter()
        .filter_map(|f| register_live_secret(f))
        .collect();
    if guards.is_empty() {
        None
    } else {
        Some(LiveSecretGroup { guards })
    }
}

fn percent_encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if unreserved {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Length in bytes of the longest currently registered live secret (0 when none registered).
pub fn max_live_secret_len() -> usize {
    if LIVE_COUNT.load(Ordering::SeqCst) == 0 {
        return 0;
    }
    let live = LIVE.read().unwrap_or_else(|p| p.into_inner());
    live.first().map(|e| e.value.len()).unwrap_or(0)
}

/// Lookbehind streaming redactor (`hold_back = max_secret_len`) that prevents secrets split across
/// arbitrary chunk boundaries from leaking before masking.
pub struct StreamingRedactor {
    buf: String,
    /// Text was emitted: the buffer no longer starts where the stream does.
    emitted: bool,
    min_hold_back: usize,
}

impl StreamingRedactor {
    /// Creates a streaming redactor keeping at least `min_hold_back` bytes (and always at least
    /// `max_live_secret_len()`) buffered across chunk boundaries.
    pub fn new(min_hold_back: usize) -> Self {
        Self {
            buf: String::new(),
            emitted: false,
            min_hold_back,
        }
    }

    /// Appends `chunk`, redacts the buffer, and emits the safe prefix while retaining the trailing
    /// lookbehind window for the next chunk.
    pub fn push(&mut self, chunk: &str) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        self.buf.push_str(chunk);
        let hold_back = self.min_hold_back.max(max_live_secret_len());
        if self.buf.len() <= hold_back {
            return String::new();
        }
        let redacted = crate::redact_stream_buffer(&self.buf, self.edges(false));
        if redacted.len() <= hold_back {
            self.buf = redacted;
            return String::new();
        }
        let mut split_at = redacted.len() - hold_back;
        while split_at > 0 && !redacted.is_char_boundary(split_at) {
            split_at -= 1;
        }
        let emit = redacted[..split_at].to_owned();
        self.buf = redacted[split_at..].to_owned();
        self.emitted |= !emit.is_empty();
        emit
    }

    /// A token at an edge of the buffer that is not the stream's may go on beyond it.
    fn edges(&self, last: bool) -> crate::cards::TextEdges {
        crate::cards::TextEdges {
            start: !self.emitted,
            end: last,
        }
    }

    /// Flushes and redacts all remaining buffered bytes at end-of-stream.
    pub fn finish(self) -> String {
        if self.buf.is_empty() {
            String::new()
        } else {
            crate::redact_stream_buffer(&self.buf, self.edges(true))
        }
    }
}

/// How many values are registered right now.
pub fn live_secret_count() -> usize {
    LIVE_COUNT.load(Ordering::SeqCst)
}

/// `text` with only the registered values replaced (no ruleset): for output that another redactor
/// already passed, to be sure a live value never survives its early returns.
pub fn redact_live_values(text: &str, replacement: &str) -> String {
    redact_live(text, replacement.as_bytes()).unwrap_or_else(|| text.to_owned())
}

/// Returns the 0-based byte offset of the first registered live secret appearing in `bytes`,
/// without exposing the matched secret value. Returns `None` when nothing is registered or found.
pub fn find_first_live_secret_offset(bytes: &[u8]) -> Option<usize> {
    if LIVE_COUNT.load(Ordering::SeqCst) == 0 || bytes.is_empty() {
        return None;
    }
    let live = LIVE.read().unwrap_or_else(|p| p.into_inner());
    if live.is_empty() {
        return None;
    }
    for at in 0..bytes.len() {
        let rest = &bytes[at..];
        if live.iter().any(|entry| rest.starts_with(&entry.value)) {
            return Some(at);
        }
    }
    None
}

/// `text` with every registered value replaced by `replacement`; `None` when nothing is registered
/// or nothing matched. Registered values are valid UTF-8 and start on a character boundary, so a match
/// never splits a character and the result stays UTF-8.
pub(crate) fn redact_live(text: &str, replacement: &[u8]) -> Option<String> {
    if LIVE_COUNT.load(Ordering::SeqCst) == 0 || text.is_empty() {
        return None;
    }
    let live = LIVE.read().unwrap_or_else(|p| p.into_inner());
    let bytes = text.as_bytes();
    let mut out: Option<Vec<u8>> = None;
    let mut copied = 0;
    let mut at = 0;
    while at < bytes.len() {
        let rest = &bytes[at..];
        let hit = live
            .iter()
            .find(|entry| rest.starts_with(&entry.value))
            .map(|entry| entry.value.len());
        match hit {
            Some(len) => {
                let out = out.get_or_insert_with(|| Vec::with_capacity(bytes.len()));
                out.extend_from_slice(&bytes[copied..at]);
                out.extend_from_slice(replacement);
                at += len;
                copied = at;
            }
            None => at += 1,
        }
    }
    let mut out = out?;
    out.extend_from_slice(&bytes[copied..]);
    Some(
        String::from_utf8(out)
            .unwrap_or_else(|bad| String::from_utf8_lossy(bad.as_bytes()).into_owned()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    // One test: the registry is process-wide, so a second test registering in parallel would make
    // the counts below race.
    #[test]
    fn a_live_value_is_redacted_while_registered_and_only_then() {
        const VALUE: &str = "live-canary-Qx7Lm2";
        const LONGER: &str = "live-canary-Qx7Lm2-and-more";
        let before = live_secret_count();
        assert!(
            register_live_secret("seven77").is_none(),
            "short values are refused"
        );
        assert!(!crate::redact_text(&format!("a {VALUE} b")).contains("[REDACTED]"));

        let guard = register_live_secret(VALUE).unwrap();
        assert_eq!(live_secret_count(), before + 1);
        assert!(!format!("{guard:?}").contains(VALUE));
        let redacted = crate::redact_text(&format!("x={VALUE}; y={VALUE}"));
        assert_eq!(redacted, "x=[REDACTED]; y=[REDACTED]");
        assert!(!crate::redact_diagnostic(&format!("failed: {VALUE}")).contains(VALUE));
        assert_eq!(redact_live_values(&format!("<{VALUE}>"), "***"), "<***>");
        assert_eq!(
            crate::redact_text_with_replacement(&format!("é{VALUE}é"), "***"),
            "é***é"
        );

        // Longest first: a value containing another is replaced whole.
        let longer = register_live_secret(LONGER).unwrap();
        assert_eq!(crate::redact_text(&format!("<{LONGER}>")), "<[REDACTED]>");
        drop(longer);
        drop(guard);
        assert_eq!(live_secret_count(), before);

        // 3-form variant registration (raw, JSON-escaped, URL-encoded) + chunk-boundary streaming!
        let special = "tok_9f/a+b\"c=1234";
        let group = register_live_secret_variants(special).unwrap();
        let json_form = &serde_json::to_string(special).unwrap();
        let json_inner = &json_form[1..json_form.len() - 1];
        let url_form = percent_encode_uri_component(special);
        assert_eq!(
            crate::redact_text(&format!("raw={special}")),
            "raw=[REDACTED]"
        );
        assert_eq!(
            crate::redact_text(&format!("js={json_inner}")),
            "js=[REDACTED]"
        );
        assert_eq!(
            crate::redact_text(&format!("url={url_form}")),
            "url=[REDACTED]"
        );

        let mut streamer = StreamingRedactor::new(32);
        let full = format!("prefix {url_form} middle {special} suffix");
        let mut emitted = String::new();
        for ch in full.as_bytes().chunks(5) {
            emitted.push_str(&streamer.push(std::str::from_utf8(ch).unwrap()));
        }
        emitted.push_str(&streamer.finish());
        assert!(!emitted.contains(special));
        assert!(!emitted.contains(&url_form));
        assert!(emitted.contains("[REDACTED]"));
        drop(group);
        assert_eq!(live_secret_count(), before);
        assert_eq!(
            crate::redact_text(&format!("a {VALUE} b")),
            format!("a {VALUE} b"),
            "an unregistered value is left alone"
        );
    }
}
