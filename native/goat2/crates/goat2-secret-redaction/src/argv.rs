//! Child `argv` scrubbing before persisting shell traces, audit records, or tool output spill
//! files (Part 9 §3.1).
//!
//! Masks:
//! - Secret-bearing flags (`--token=...`, `--token <val>`, `--api-key=...`, `--password=...`,
//!   `--secret=...`, etc.)
//! - Sensitive HTTP header arguments (`-H "Authorization: Bearer ..."`, `--header=X-Api-Key: ...`)
//! - URLs containing embedded userinfo credentials (`https://user:pass@host/path`)
//! - Exact live secret literals supplied in [SecretSet] (and globally registered live secrets)
//! - Any credential shapes matched by [crate::redact_text]

use std::fmt;

/// A set of known live secret literals to scrub from persisted `argv`.
///
/// Stored longest-first so a secret that contains another is replaced whole. `Debug` never prints
/// any secret value, and memory is zeroed on drop.
#[derive(Clone, Default)]
pub struct SecretSet {
    values: Vec<Vec<u8>>,
}

impl fmt::Debug for SecretSet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "SecretSet(count={})", self.values.len())
    }
}

impl Drop for SecretSet {
    fn drop(&mut self) {
        for value in &mut self.values {
            value.fill(0);
            std::hint::black_box(&mut *value);
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

impl SecretSet {
    /// Creates an empty secret set.
    pub fn new() -> Self {
        Self::default()
    }

    /// Inserts a non-empty secret literal into the set.
    pub fn insert(&mut self, value: impl AsRef<str>) {
        let raw = value.as_ref().as_bytes();
        if raw.is_empty()
            || self
                .values
                .iter()
                .any(|existing| existing.as_slice() == raw)
        {
            return;
        }
        let at = self
            .values
            .iter()
            .position(|existing| existing.len() < raw.len())
            .unwrap_or(self.values.len());
        self.values.insert(at, raw.to_vec());
    }

    /// Returns `true` when the set holds no secrets.
    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    /// Returns how many secret literals are in the set.
    pub fn len(&self) -> usize {
        self.values.len()
    }

    fn replace_in(&self, text: &str, replacement: &str) -> String {
        if self.values.is_empty() || text.is_empty() {
            return text.to_owned();
        }
        let bytes = text.as_bytes();
        let rep = replacement.as_bytes();
        let mut out: Option<Vec<u8>> = None;
        let mut copied = 0;
        let mut at = 0;
        while at < bytes.len() {
            let rest = &bytes[at..];
            let hit = self
                .values
                .iter()
                .find(|secret| rest.starts_with(secret.as_slice()))
                .map(Vec::len);
            match hit {
                Some(len) => {
                    let buf = out.get_or_insert_with(|| Vec::with_capacity(bytes.len()));
                    buf.extend_from_slice(&bytes[copied..at]);
                    buf.extend_from_slice(rep);
                    at += len;
                    copied = at;
                }
                None => at += 1,
            }
        }
        match out {
            Some(mut buf) => {
                buf.extend_from_slice(&bytes[copied..]);
                String::from_utf8_lossy(&buf).into_owned()
            }
            None => text.to_owned(),
        }
    }
}

impl FromIterator<String> for SecretSet {
    fn from_iter<T: IntoIterator<Item = String>>(iter: T) -> Self {
        let mut set = Self::new();
        for value in iter {
            set.insert(value);
        }
        set
    }
}

impl<'a> FromIterator<&'a str> for SecretSet {
    fn from_iter<T: IntoIterator<Item = &'a str>>(iter: T) -> Self {
        let mut set = Self::new();
        for value in iter {
            set.insert(value);
        }
        set
    }
}

/// Scrubs a child process's `argv` before persisting shell traces, audit records, or `> 64 KiB`
/// tool output spill files.
pub fn scrub_argv_for_persistence(argv: &[String], live_secrets: &SecretSet) -> Vec<String> {
    let rep = crate::replacement();
    let mut out = Vec::with_capacity(argv.len());
    let mut i = 0;
    while i < argv.len() {
        let arg = &argv[i];
        // Stop interpreting flags after `--`, but still scrub URLs, live secrets, and ruleset hits.
        if arg == "--" {
            out.push(arg.clone());
            for tail in &argv[i + 1..] {
                out.push(scrub_scalar(tail, live_secrets, rep));
            }
            break;
        }
        if is_header_flag(arg) {
            out.push(arg.clone());
            if let Some(next) = argv.get(i + 1) {
                out.push(scrub_header_value(next, live_secrets, rep));
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if let Some((prefix, header)) = split_inline_header_flag(arg) {
            let scrubbed_header = scrub_header_value(header, live_secrets, rep);
            out.push(format!("{prefix}{scrubbed_header}"));
            i += 1;
            continue;
        }
        if let Some((flag, _value)) = split_secret_flag_assignment(arg) {
            out.push(format!("{flag}={rep}"));
            i += 1;
            continue;
        }
        if is_secret_value_flag(arg) {
            out.push(arg.clone());
            if let Some(next) = argv.get(i + 1)
                && (!next.starts_with('-') || next == "-")
            {
                out.push(rep.to_owned());
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        out.push(scrub_scalar(arg, live_secrets, rep));
        i += 1;
    }
    out
}

fn is_header_flag(arg: &str) -> bool {
    matches!(arg, "-H" | "--header")
}

fn split_inline_header_flag(arg: &str) -> Option<(&str, &str)> {
    if let Some(rest) = arg.strip_prefix("--header=") {
        return Some(("--header=", rest));
    }
    if let Some(rest) = arg.strip_prefix("-H")
        && !rest.is_empty()
    {
        return Some(("-H", rest));
    }
    None
}

fn is_sensitive_header_name(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed.eq_ignore_ascii_case("authorization")
        || trimmed.eq_ignore_ascii_case("proxy-authorization")
        || trimmed.eq_ignore_ascii_case("cookie")
        || trimmed.eq_ignore_ascii_case("set-cookie")
        || trimmed.eq_ignore_ascii_case("x-api-key")
        || trimmed.eq_ignore_ascii_case("api-key")
        || trimmed.eq_ignore_ascii_case("x-auth-token")
        || trimmed.eq_ignore_ascii_case("x-access-token")
        || crate::is_secret_name(trimmed)
}

fn scrub_header_value(header: &str, live_secrets: &SecretSet, rep: &str) -> String {
    if let Some((name, raw_value)) = header.split_once(':')
        && is_sensitive_header_name(name)
    {
        let leading_ws_len = raw_value.len() - raw_value.trim_start().len();
        let leading_ws = &raw_value[..leading_ws_len];
        let trimmed = &raw_value[leading_ws_len..];
        for scheme in ["Bearer ", "Basic ", "Token ", "Digest ", "ApiKey "] {
            if let Some(original_scheme) = trimmed.get(..scheme.len())
                && original_scheme.eq_ignore_ascii_case(scheme)
            {
                return format!("{name}:{leading_ws}{original_scheme}{rep}");
            }
        }
        return format!("{name}:{leading_ws}{rep}");
    }
    scrub_scalar(header, live_secrets, rep)
}

fn is_secret_flag_name(flag: &str) -> bool {
    if matches!(flag, "-u" | "--user" | "--proxy-user") {
        return true;
    }
    let Some(stripped) = flag.strip_prefix("--") else {
        return false;
    };
    if stripped.is_empty() {
        return false;
    }
    let lower = stripped.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "token"
            | "auth-token"
            | "access-token"
            | "refresh-token"
            | "api-key"
            | "apikey"
            | "secret"
            | "client-secret"
            | "password"
            | "passwd"
            | "passphrase"
            | "bearer"
            | "private-key"
            | "auth"
            | "credential"
            | "credentials"
            | "session-token"
            | "signing-key"
            | "signing-secret"
    ) || crate::is_secret_name(stripped)
}

fn is_secret_value_flag(arg: &str) -> bool {
    is_secret_flag_name(arg)
}

fn split_secret_flag_assignment(arg: &str) -> Option<(&str, &str)> {
    let (flag, value) = arg.split_once('=')?;
    if is_secret_flag_name(flag) {
        Some((flag, value))
    } else {
        None
    }
}

fn scrub_scalar(arg: &str, live_secrets: &SecretSet, rep: &str) -> String {
    let step1 = scrub_url_userinfo(arg, rep);
    let step2 = live_secrets.replace_in(&step1, rep);
    crate::redact_text(&step2)
}

/// Masks `scheme://user:pass@host` and `scheme://token@host` embedded anywhere in `text`.
fn scrub_url_userinfo(text: &str, rep: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(rel) = text[cursor..].find("://") {
        let scheme_end = cursor + rel;
        let auth_start = scheme_end + 3;
        let rest = &text[auth_start..];
        // Authority ends at the first `/`, `?`, `#`, whitespace, or quote.
        let auth_end_rel = rest
            .find(['/', '?', '#', ' ', '\t', '\n', '\r', '"', '\''])
            .unwrap_or(rest.len());
        let authority = &rest[..auth_end_rel];
        if let Some(at_pos) = authority.rfind('@') {
            let userinfo = &authority[..at_pos];
            if !userinfo.is_empty() {
                out.push_str(&text[cursor..auth_start]);
                if let Some((user, pass)) = userinfo.split_once(':') {
                    if pass.is_empty() {
                        out.push_str(rep);
                        out.push(':');
                    } else {
                        out.push_str(user);
                        out.push(':');
                        out.push_str(rep);
                    }
                } else {
                    out.push_str(rep);
                }
                out.push('@');
                cursor = auth_start + at_pos + 1;
                continue;
            }
        }
        out.push_str(&text[cursor..auth_start]);
        cursor = auth_start;
    }
    out.push_str(&text[cursor..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrubs_token_flags_headers_url_credentials_and_live_secrets() {
        let mut secrets = SecretSet::new();
        secrets.insert("my-custom-opaque-secret-value");
        assert_eq!(format!("{secrets:?}"), "SecretSet(count=1)");

        let argv: Vec<String> = [
            "curl",
            "--token=tok_inline_123456",
            "--api-key",
            "key_separate_789012",
            "-H",
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
            "--header=X-Api-Key: custom-header-secret",
            "-HAccept: application/json",
            "https://alice:s3cr3tpass@example.com/v1/items?a=1",
            "https://onlytoken@registry.example.com/pkg",
            "--note",
            "prefix-my-custom-opaque-secret-value-suffix",
        ]
        .into_iter()
        .map(String::from)
        .collect();

        let scrubbed = scrub_argv_for_persistence(&argv, &secrets);
        assert_eq!(
            scrubbed,
            vec![
                "curl",
                "--token=[REDACTED]",
                "--api-key",
                "[REDACTED]",
                "-H",
                "Authorization: Bearer [REDACTED]",
                "--header=X-Api-Key: [REDACTED]",
                "-HAccept: application/json",
                "https://alice:[REDACTED]@example.com/v1/items?a=1",
                "https://[REDACTED]@registry.example.com/pkg",
                "--note",
                "prefix-[REDACTED]-suffix",
            ]
        );
    }

    #[test]
    fn preserves_non_secret_flags_and_handles_double_dash() {
        let secrets = SecretSet::from_iter(["ephemeral-live-token-xyz"]);
        let argv: Vec<String> = [
            "git",
            "clone",
            "--depth",
            "1",
            "--",
            "note-ephemeral-live-token-xyz",
            "https://user:pw@git.example.com/org/repo.git",
        ]
        .into_iter()
        .map(String::from)
        .collect();

        let scrubbed = scrub_argv_for_persistence(&argv, &secrets);
        assert_eq!(
            scrubbed,
            vec![
                "git",
                "clone",
                "--depth",
                "1",
                "--",
                "note-[REDACTED]",
                "https://user:[REDACTED]@git.example.com/org/repo.git",
            ]
        );
    }

    #[test]
    fn handles_multibyte_utf8_sensitive_headers_curl_user_and_empty_password_urls() {
        let secrets = SecretSet::new();
        let argv: Vec<String> = [
            "curl",
            "-H",
            "Authorization: 한국어토큰값",
            "-H",
            "Authorization: 🚀🚀🚀",
            "-u",
            "alice:s3cr3t",
            "--user=bob:pw",
            "https://opaque_token:@registry.example.com/pkg",
        ]
        .into_iter()
        .map(String::from)
        .collect();

        let scrubbed = scrub_argv_for_persistence(&argv, &secrets);
        assert_eq!(
            scrubbed,
            vec![
                "curl",
                "-H",
                "Authorization: [REDACTED]",
                "-H",
                "Authorization: [REDACTED]",
                "-u",
                "[REDACTED]",
                "--user=[REDACTED]",
                "https://[REDACTED]:@registry.example.com/pkg",
            ]
        );
    }
}
