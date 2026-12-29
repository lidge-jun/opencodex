//! The single secret redaction ruleset, Rust engine (lane P3-V, owner decision 2026-11-29). Its own
//! crate so the host (`goat2-host` `secrets::redact`) and the engine drivers (`goat2-engine-codex`
//! diagnostics) use one engine.
//!
//! The rules are data in `packages/secret-redaction/rules.json`, read here with `include_str!`; the
//! TypeScript engine in that package (which P3-B applies at capture time) reads the same file. Both
//! must pass `packages/secret-redaction/fixtures.json`: [tests] runs it here, vitest runs it there.
//! There is no second ruleset: other redaction in the host (for example the Codex driver's
//! `scrub.rs`) moves onto this one.

use serde::Deserialize;

mod cards;
mod markers;
mod render;
mod rules;
mod spans;

use rules::{CompiledRule, RULES};
use spans::{find_first_rule_match, redact_snapshot};

/// Pseudonyms for device, network, chat and person ids in text that is exported.
pub mod identifiers;
pub use identifiers::{Pseudonyms, has_identifiers};

/// Exact values handed to running children, redacted by every call below while registered.
pub mod live;
pub use live::{
    LiveSecret, LiveSecretGroup, MIN_LIVE_SECRET_BYTES, StreamingRedactor,
    find_first_live_secret_offset, live_secret_count, max_live_secret_len, redact_live_values,
    register_live_secret, register_live_secret_variants,
};
/// Child `argv` scrubbing before persisting shell traces, audit records, or spill files.
pub mod argv;
pub use argv::{SecretSet, scrub_argv_for_persistence};

/// The ruleset, as committed (workspace-relative path, checked by a test).
pub const RULES_JSON: &str = include_str!("../../../packages/secret-redaction/rules.json");
/// The shared fixtures both engines must pass.
pub const FIXTURES_JSON: &str = include_str!("../../../packages/secret-redaction/fixtures.json");
/// The workspace-relative path of [RULES_JSON].
pub const RULES_PATH: &str = "packages/secret-redaction/rules.json";

/// The attributes of a form field that decide whether its value is a secret.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct FieldAttributes {
    #[serde(default)]
    pub r#type: Option<String>,
    #[serde(default)]
    pub autocomplete: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub id: Option<String>,
}

/// Whether a field holds a secret: its value must never be captured, logged or mirrored.
pub fn is_sensitive_field(field: &FieldAttributes) -> bool {
    let rules = &*RULES;
    if let Some(t) = field.r#type.as_deref() {
        let lower = t.to_ascii_lowercase();
        if rules.excluded_field_types.contains(&lower) {
            return false;
        }
        if rules.field_types.contains(&lower) {
            return true;
        }
    }
    let autocomplete = field
        .autocomplete
        .as_deref()
        .unwrap_or("")
        .to_ascii_lowercase();
    // HTML space separators (the TS engine splits on the same set).
    if autocomplete
        .split(['\t', '\n', '\u{c}', '\r', ' '])
        .any(|token| rules.field_autocomplete.iter().any(|a| a == token))
    {
        return true;
    }
    rules.name_or_id
        && [&field.name, &field.id]
            .into_iter()
            .flatten()
            .any(|value| rules.secret_name.is_match(value.as_bytes()))
}

/// Whether a name (a field, header, JSON key or query parameter) names a credential.
pub fn is_secret_name(name: &str) -> bool {
    RULES.secret_name.is_match(name.as_bytes())
}

/// Replaces every secret the ruleset recognises in `text` with the replacement marker.
pub fn redact_text(text: &str) -> String {
    redact_with(text, &[], RULES.replacement.as_bytes(), false)
}

/// Like [redact_text], writing `replacement` instead of the default marker.
pub fn redact_text_with_replacement(text: &str, replacement: &str) -> String {
    redact_with(text, &[], replacement.as_bytes(), false)
}

/// The `diagnostic` profile, then [redact_text]'s rules, for diagnostic text a driver hands on (failed-turn
/// and exit reasons, RPC errors, probe messages): credential-named fields in free text, bare hex
/// runs of 32+ characters and short `sk-` keys. Not for logs or snapshots (it removes git SHAs).
pub fn redact_diagnostic(text: &str) -> String {
    // The profile first: its matches are wider (an `sk-` key with a `.` part), so a base rule
    // never cuts a credential short and leaves its tail behind (review r1).
    redact_with(text, &RULES.diagnostic, RULES.replacement.as_bytes(), false)
}

/// Like [redact_diagnostic], writing `replacement` instead of the default marker.
pub fn redact_diagnostic_with_replacement(text: &str, replacement: &str) -> String {
    redact_with(text, &RULES.diagnostic, replacement.as_bytes(), false)
}

/// Like [redact_diagnostic_with_replacement], preserving a `Bearer` / `Basic` scheme word on
/// `Authorization:` header lines (`Authorization: Bearer <replacement>`) and keeping bare
/// `Authorization:` / `Authorization: Bearer` headers intact for multi-line boundary scrubbers.
pub fn redact_diagnostic_preserving_auth_scheme(text: &str, replacement: &str) -> String {
    redact_with(text, &RULES.diagnostic, replacement.as_bytes(), true)
}

fn redact_with(
    text: &str,
    first: &[CompiledRule],
    replacement: &[u8],
    preserve_auth_scheme: bool,
) -> String {
    redact_buffer(
        text,
        first,
        replacement,
        preserve_auth_scheme,
        cards::TextEdges::WHOLE,
    )
}

/// [redact_text] for a buffer of a stream: `edges` says which of its ends are the stream's own.
pub(crate) fn redact_stream_buffer(text: &str, edges: cards::TextEdges) -> String {
    redact_buffer(text, &[], RULES.replacement.as_bytes(), false, edges)
}

fn redact_buffer(
    text: &str,
    first: &[CompiledRule],
    replacement: &[u8],
    preserve_auth_scheme: bool,
    edges: cards::TextEdges,
) -> String {
    // Registered live values first: they may have no shape a rule recognises.
    let live = live::redact_live(text, replacement);
    let snapshot = live.as_deref().unwrap_or(text);
    let out = redact_snapshot(
        snapshot.as_bytes(),
        first,
        &RULES.text,
        replacement,
        preserve_auth_scheme,
        edges,
    );
    // Only ASCII spans are replaced and kept spans are copied whole, so the text stays UTF-8.
    String::from_utf8(out)
        .unwrap_or_else(|bad| String::from_utf8_lossy(bad.as_bytes()).into_owned())
}

/// Single-pass exact-match replacement for `(needle, replacement)` pairs that are already sorted
/// longest-first and deduplicated. Replacement text is never re-scanned.
pub fn redact_exact_pairs_sorted(text: &str, pairs: &[(String, &str)]) -> String {
    if pairs.is_empty() || text.is_empty() {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    'scan: while let Some(c) = rest.chars().next() {
        for (needle, replacement) in pairs {
            if !needle.is_empty() && rest.starts_with(needle.as_str()) {
                out.push_str(replacement);
                rest = &rest[needle.len()..];
                continue 'scan;
            }
        }
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

/// Single-pass longest-first exact-match replacement of opaque `needles` with `replacement`.
/// Empty needles are ignored and replacement text is never re-scanned.
pub fn redact_exact_needles<S: AsRef<str>>(text: &str, needles: &[S], replacement: &str) -> String {
    if needles.is_empty() || text.is_empty() {
        return text.to_owned();
    }
    let mut sorted: Vec<&str> = needles
        .iter()
        .map(AsRef::as_ref)
        .filter(|s| !s.is_empty())
        .collect();
    if sorted.is_empty() {
        return text.to_owned();
    }
    sorted.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    sorted.dedup();
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    'scan: while let Some(c) = rest.chars().next() {
        for needle in &sorted {
            if rest.starts_with(needle) {
                out.push_str(replacement);
                rest = &rest[needle.len()..];
                continue 'scan;
            }
        }
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

/// Applies the shared credential ruleset recursively to a JSON value: every string and object key
/// passes [redact_text], and any non-null value under a key matching [is_secret_name] becomes
/// [replacement]. Colliding redacted keys are kept apart via [insert_apart].
pub fn redact_json_credentials(value: &mut serde_json::Value) {
    use serde_json::Value;
    match value {
        Value::String(s) => {
            let redacted = redact_text(s);
            if redacted != *s {
                *s = redacted;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(redact_json_credentials),
        Value::Object(map) => {
            for (key, mut v) in std::mem::take(map) {
                if is_secret_name(&key) && !v.is_null() {
                    v = Value::from(replacement());
                } else {
                    redact_json_credentials(&mut v);
                }
                insert_apart(map, redact_text(&key), v);
            }
        }
        _ => {}
    }
}

/// Inserts under `key`, or under the first free `"<key> 2"`, `"<key> 3"`, ... when a key redacted
/// alike is already present, so redaction never merges two entries and drops a value.
pub fn insert_apart(
    map: &mut serde_json::Map<String, serde_json::Value>,
    key: String,
    value: serde_json::Value,
) {
    let key = if map.contains_key(&key) {
        let mut n = 2usize;
        loop {
            let candidate = format!("{key} {n}");
            if !map.contains_key(&candidate) {
                break candidate;
            }
            n += 1;
        }
    } else {
        key
    };
    map.insert(key, value);
}

/// The marker every redaction writes.
pub fn replacement() -> &'static str {
    &RULES.replacement
}

/// Which subset of the base secret-redaction ruleset to evaluate during outbound upload inspection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretMatchScope {
    /// All base rules from `rules.json` (`text` rules), matching [redact_text].
    AllText,
    /// Only high-confidence secret patterns (PEM keys, JWTs, prefixed provider API keys/tokens),
    /// skipping text-context heuristics and Luhn digit runs that false-positive on compiled
    /// binary string tables and numeric constants.
    HighConfidenceOnly,
}

/// Metadata for the first matched secret rule (never carries matched secret bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SecretMatch {
    pub rule_id: &'static str,
    pub start: usize,
    pub end: usize,
}

/// Finds the earliest base-ruleset match in `text` under `scope`, returning its rule ID and byte
/// span without mutating `text` or echoing matched bytes. Does not inspect registered live secrets
/// (use [find_first_live_secret_offset] for live-secret checks).
pub fn find_first_secret_match(text: &str, scope: SecretMatchScope) -> Option<SecretMatch> {
    let high_confidence_only = matches!(scope, SecretMatchScope::HighConfidenceOnly);
    find_first_rule_match(
        text.as_bytes(),
        &RULES.text,
        RULES.replacement.as_bytes(),
        high_confidence_only,
    )
    .map(|(rule_id, start, end)| SecretMatch {
        rule_id,
        start,
        end,
    })
}

#[cfg(test)]
mod span_tests;
#[cfg(test)]
mod tests;
