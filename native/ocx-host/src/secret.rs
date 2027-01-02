//! Redacting secret wrapper, process-wide secret scrubbing, and panic redaction.

use std::fmt;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, Once, OnceLock};

use serde::{Deserialize, Deserializer};

pub const REDACTED: &str = "[REDACTED]";
const MAX_REGISTERED_SECRETS: usize = 256;
const MIN_REGISTERED_SECRET_LEN: usize = 6;

static REGISTERED_SECRETS: OnceLock<Mutex<Vec<(u64, SecretString)>>> = OnceLock::new();
static NEXT_SECRET_SEQ: AtomicU64 = AtomicU64::new(1);
static PANIC_HOOK_ONCE: Once = Once::new();

fn secret_registry() -> &'static Mutex<Vec<(u64, SecretString)>> {
    REGISTERED_SECRETS.get_or_init(|| Mutex::new(Vec::new()))
}

/// A heap-allocated secret string that always formats as `[REDACTED]` in both
/// `Debug` and `Display`, uses constant-time equality, never implements
/// `Serialize`, and overwrites its heap buffer with zeros on `Drop`.
#[derive(Clone)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose_secret(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn trim_non_empty(&self) -> Option<&str> {
        let trimmed = self.0.trim();
        (!trimmed.is_empty()).then_some(trimmed)
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        let mut bytes = std::mem::take(&mut self.0).into_bytes();
        bytes.fill(0);
        std::hint::black_box(&bytes);
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED)
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED)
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

impl PartialEq for SecretString {
    fn eq(&self, other: &Self) -> bool {
        constant_time_eq_bytes(self.0.as_bytes(), other.0.as_bytes())
    }
}

impl Eq for SecretString {}

impl PartialEq<str> for SecretString {
    fn eq(&self, other: &str) -> bool {
        constant_time_eq_bytes(self.0.as_bytes(), other.as_bytes())
    }
}

impl PartialEq<&str> for SecretString {
    fn eq(&self, other: &&str) -> bool {
        constant_time_eq_bytes(self.0.as_bytes(), other.as_bytes())
    }
}

impl PartialEq<String> for SecretString {
    fn eq(&self, other: &String) -> bool {
        constant_time_eq_bytes(self.0.as_bytes(), other.as_bytes())
    }
}

impl<'de> Deserialize<'de> for SecretString {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Ok(Self(raw))
    }
}

pub fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    let max_len = a.len().max(b.len());
    for i in 0..max_len {
        let ab = a.get(i).copied().unwrap_or(0);
        let bb = b.get(i).copied().unwrap_or(0);
        diff |= (ab ^ bb) as usize;
    }
    diff == 0
}

/// Register a secret string so `redact_text` scrubs literal occurrences from
/// diagnostics, error messages, and panic output.
pub fn register_redacted_secret(secret: &SecretString) {
    register_raw_secret(secret.expose_secret());
}

/// Register any userinfo credentials (`user:pass@`) embedded in a URL string.
pub fn register_url_userinfo_secret(raw_url: &str) {
    let trimmed = raw_url.trim();
    let Some(sep) = trimmed.find("://") else {
        return;
    };
    let rest = &trimmed[sep + 3..];
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let Some((userinfo, _)) = authority.rsplit_once('@') else {
        return;
    };
    register_raw_secret(userinfo);
    if let Some((_, password)) = userinfo.split_once(':') {
        register_raw_secret(password);
    }
}

fn register_raw_secret(raw: &str) {
    let trimmed = raw.trim();
    if trimmed.len() < MIN_REGISTERED_SECRET_LEN {
        return;
    }
    let mut list = secret_registry().lock().unwrap_or_else(|e| e.into_inner());
    if list
        .iter()
        .any(|(_, existing)| existing.expose_secret() == trimmed)
    {
        return;
    }
    if list.len() >= MAX_REGISTERED_SECRETS
        && let Some((oldest_idx, _)) = list.iter().enumerate().min_by_key(|(_, (seq, _))| *seq)
    {
        list.remove(oldest_idx);
    }
    let seq = NEXT_SECRET_SEQ.fetch_add(1, Ordering::Relaxed);
    list.push((seq, SecretString::new(trimmed)));
    list.sort_by_key(|(_, value)| std::cmp::Reverse(value.len()));
}

/// Strip `user:pass@` userinfo and redact sensitive query parameters from a URL
/// before formatting it in Debug output or error messages.
pub fn redact_url_userinfo(raw: &str) -> String {
    let trimmed = raw.trim();
    let Some(sep) = trimmed.find("://") else {
        return redact_inline_userinfo(trimmed);
    };
    let scheme = &trimmed[..sep + 3];
    let rest = &trimmed[sep + 3..];
    let (authority, suffix) = match rest.find(['/', '?', '#']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    let clean_authority = match authority.rsplit_once('@') {
        Some((_, host_port)) => format!("{REDACTED}@{host_port}"),
        None => authority.to_owned(),
    };
    let clean_suffix = redact_url_query_and_fragment(suffix);
    format!("{scheme}{clean_authority}{clean_suffix}")
}

fn redact_inline_userinfo(text: &str) -> String {
    match text.rsplit_once('@') {
        Some((_, host_port)) => format!("{REDACTED}@{host_port}"),
        None => text.to_owned(),
    }
}

fn redact_url_query_and_fragment(suffix: &str) -> String {
    let (before_frag, has_frag) = match suffix.split_once('#') {
        Some((before, _)) => (before, true),
        None => (suffix, false),
    };
    let mut out = match before_frag.split_once('?') {
        Some((path, query)) => {
            let redacted_pairs: Vec<String> = query
                .split('&')
                .map(|pair| match pair.split_once('=') {
                    Some((k, v)) if is_sensitive_key(k) && !v.is_empty() => {
                        format!("{k}={REDACTED}")
                    }
                    _ => pair.to_owned(),
                })
                .collect();
            format!("{path}?{}", redacted_pairs.join("&"))
        }
        None => before_frag.to_owned(),
    };
    if has_frag {
        out.push_str("#[REDACTED]");
    }
    out
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "key"
            | "api_key"
            | "apikey"
            | "token"
            | "access_token"
            | "admin_token"
            | "auth"
            | "authorization"
            | "password"
            | "passwd"
            | "proxy_password"
            | "proxypassword"
            | "secret"
            | "client_secret"
            | "attestation_secret"
            | "cookie"
            | "set-cookie"
            | "x-api-key"
            | "x-auth-token"
            | "x-opencodex-api-key"
    )
}

/// Scrub registered secrets and common credential patterns (`Bearer`, `Basic`,
/// `sk-...`, URL userinfo, header/query secret values) from free-form text.
pub fn redact_text(input: &str) -> String {
    let mut out = input.to_owned();
    {
        let list = secret_registry().lock().unwrap_or_else(|e| e.into_inner());
        for (_, secret) in list.iter() {
            let needle = secret.expose_secret();
            if out.contains(needle) {
                out = out.replace(needle, REDACTED);
            }
        }
    }
    out = redact_urls_in_text(&out);
    redact_token_patterns(&out)
}

fn redact_urls_in_text(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(scheme_pos) = find_url_scheme(rest) {
        result.push_str(&rest[..scheme_pos]);
        let url_slice = &rest[scheme_pos..];
        let end = url_slice
            .find(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | ')' | ']' | '>' | ','))
            .unwrap_or(url_slice.len());
        result.push_str(&redact_url_userinfo(&url_slice[..end]));
        rest = &url_slice[end..];
    }
    result.push_str(rest);
    result
}

fn find_url_scheme(s: &str) -> Option<usize> {
    const SCHEMES: [&[u8]; 6] = [
        b"http://",
        b"https://",
        b"ws://",
        b"wss://",
        b"socks5://",
        b"socks5h://",
    ];
    let bytes = s.as_bytes();
    for i in 0..bytes.len() {
        let tail = &bytes[i..];
        if SCHEMES.iter().any(|scheme| {
            tail.len() >= scheme.len() && tail[..scheme.len()].eq_ignore_ascii_case(scheme)
        }) {
            return Some(i);
        }
    }
    None
}

fn redact_token_patterns(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut expect_secret_next = false;

    for segment in input.split_inclusive(char::is_whitespace) {
        let split_at = segment.find(char::is_whitespace).unwrap_or(segment.len());
        let (word, ws) = segment.split_at(split_at);
        if word.is_empty() {
            out.push_str(ws);
            continue;
        }

        let trimmed_punct = word.trim_matches(|c: char| matches!(c, '\'' | '"' | '(' | ')' | ','));

        if expect_secret_next {
            if trimmed_punct.eq_ignore_ascii_case("bearer")
                || trimmed_punct.eq_ignore_ascii_case("basic")
            {
                out.push_str(word);
                out.push_str(ws);
                continue;
            }
            expect_secret_next = false;
            if trimmed_punct.eq_ignore_ascii_case(REDACTED) {
                out.push_str(word);
            } else {
                out.push_str(REDACTED);
            }
            out.push_str(ws);
            continue;
        }

        if trimmed_punct.eq_ignore_ascii_case("bearer")
            || trimmed_punct.eq_ignore_ascii_case("basic")
            || trimmed_punct
                .strip_suffix(':')
                .map(|k| k.trim_matches(|c: char| matches!(c, '\'' | '"' | '{' | '(')))
                .is_some_and(is_sensitive_key)
        {
            expect_secret_next = true;
            out.push_str(word);
            out.push_str(ws);
            continue;
        }

        if let Some(redacted_kv) = redact_kv_word(word) {
            out.push_str(&redacted_kv);
            out.push_str(ws);
            continue;
        }

        if is_prefixed_api_key(trimmed_punct) {
            out.push_str(&word.replace(trimmed_punct, REDACTED));
            out.push_str(ws);
            continue;
        }

        out.push_str(word);
        out.push_str(ws);
    }
    out
}

fn redact_kv_word(word: &str) -> Option<String> {
    for sep in ['=', ':'] {
        if let Some((k, v)) = word.split_once(sep) {
            let clean_k = k.trim_matches(|c: char| matches!(c, '\'' | '"' | '{' | '('));
            if is_sensitive_key(clean_k) && !v.is_empty() && v != REDACTED {
                return Some(format!("{k}{sep}{REDACTED}"));
            }
        }
    }
    None
}

fn is_prefixed_api_key(token: &str) -> bool {
    const OCX_PREFIXES: [&str; 10] = [
        "ocx_admin_",
        "ocx_session_",
        "ocx_device_",
        "ocx_proof_",
        "ocx_pair_",
        "ocx_catalog_",
        "ocx_data_",
        "ocx_hub_relay_",
        "ocx_gui_",
        "ocxrw_",
    ];
    (token.starts_with("sk-") && token.len() >= 9)
        || OCX_PREFIXES
            .iter()
            .any(|p| token.starts_with(p) && token.len() > p.len())
}

/// Format a panic notification with all secrets scrubbed.
pub fn format_redacted_panic(
    thread_name: &str,
    location: Option<(&str, u32, u32)>,
    payload: &str,
) -> String {
    let clean_payload = redact_text(payload);
    match location {
        Some((file, line, col)) => {
            format!(
                "ocx-host: panic in thread '{thread_name}' at {file}:{line}:{col}: {clean_payload}"
            )
        }
        None => format!("ocx-host: panic in thread '{thread_name}': {clean_payload}"),
    }
}

/// Install a process-wide panic hook that scrubs registered secrets and common
/// credential patterns before printing to stderr.
pub fn install_redacting_panic_hook() {
    PANIC_HOOK_ONCE.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                *s
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.as_str()
            } else {
                "non-string panic payload"
            };
            let current = std::thread::current();
            let thread_name = current.name().unwrap_or("<unnamed>");
            let loc = info.location().map(|l| (l.file(), l.line(), l.column()));
            let line = format_redacted_panic(thread_name, loc, payload);
            let _ = writeln!(std::io::stderr().lock(), "{line}");
        }));
    });
}

#[cfg(test)]
mod tests {
    use super::{
        REDACTED, SecretString, format_redacted_panic, redact_text, redact_url_userinfo,
        register_redacted_secret, register_url_userinfo_secret,
    };

    #[test]
    fn secret_string_redacts_debug_and_display_and_compares_safely() {
        let sentinel = "sentinel-secret-9a8b7c6d";
        let secret = SecretString::new(sentinel);
        assert_eq!(format!("{secret:?}"), REDACTED);
        assert_eq!(format!("{secret}"), REDACTED);
        assert_eq!(secret.expose_secret(), sentinel);
        assert_eq!(secret, sentinel);
        assert_ne!(secret, "other-value");
    }

    #[test]
    fn redacts_registered_secrets_urls_headers_and_panics() {
        let api_sentinel = concat!("sk-", "unit-sentinel-key-991122");
        let api_key = SecretString::new(api_sentinel);
        let admin = SecretString::new("unit-admin-sentinel-token-4455");
        register_redacted_secret(&api_key);
        register_redacted_secret(&admin);
        register_url_userinfo_secret("http://proxy:unit-proxy-pass-7788@127.0.0.1:9000/v1");

        let url = redact_url_userinfo(
            "http://proxy:unit-proxy-pass-7788@127.0.0.1:9000/v1?api_key=abc#frag",
        );
        assert!(!url.contains("unit-proxy-pass-7788"));
        assert!(!url.contains("abc"));
        assert!(url.contains(REDACTED));

        let panic_line = format_redacted_panic(
            "worker",
            Some(("src/lib.rs", 10, 5)),
            &format!(
                "boom Bearer some-token {api_sentinel} unit-admin-sentinel-token-4455 http://u:unit-proxy-pass-7788@127.0.0.1:80/v1"
            ),
        );
        assert!(!panic_line.contains(api_sentinel));
        assert!(!panic_line.contains("unit-admin-sentinel-token-4455"));
        assert!(!panic_line.contains("unit-proxy-pass-7788"));
        assert!(!panic_line.contains("some-token"));
        assert!(panic_line.contains(REDACTED));

        let generic = redact_text(
            "Authorization: Bearer unregistered-tok-abc x-opencodex-api-key: raw-tok-12345 api_key=foo_bar \"password\": \"unreg-pass\" socks5://u:socks-pass@127.0.0.1:1080",
        );
        assert!(!generic.contains("unregistered-tok-abc"));
        assert!(!generic.contains("raw-tok-12345"));
        assert!(!generic.contains("foo_bar"));
        assert!(!generic.contains("unreg-pass"));
        assert!(!generic.contains("socks-pass"));
        assert!(generic.contains("Authorization: Bearer [REDACTED]"));
    }

    #[test]
    fn redacts_multibyte_utf8_text_without_panicking() {
        let utf8_diag = "Invalid OCX_MAX_IN_FLIGHT_BODY_BYTES (expected 32–512 MiB in bytes) 한글 https://u:utf8-pass@127.0.0.1:9000/v1";
        let redacted = redact_text(utf8_diag);
        assert!(redacted.contains("32–512"));
        assert!(redacted.contains("한글"));
        assert!(!redacted.contains("utf8-pass"));
        assert!(redacted.contains(REDACTED));

        let panic_line = format_redacted_panic("main", None, utf8_diag);
        assert!(panic_line.contains("32–512"));
        assert!(!panic_line.contains("utf8-pass"));
    }
}
