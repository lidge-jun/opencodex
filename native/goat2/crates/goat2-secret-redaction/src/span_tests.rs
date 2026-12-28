//! Regression tests for the memory-bounded span engine: the in-place merge equals the two-list
//! merge it replaced, spans stay small, and decorations render the same bytes as before.

use crate::markers::MarkerFormats;
use crate::rules::RULES;
use crate::spans::{RedactSpan, merge_spans, redact_snapshot_with};
use crate::{SecretMatchScope, find_first_secret_match};
use crate::{redact_diagnostic_preserving_auth_scheme, redact_text, redact_text_with_replacement};

/// The merge as #6453 shipped it (a second list of the full length), kept as the reference.
fn two_list_merge(mut spans: Vec<RedactSpan>) -> Vec<RedactSpan> {
    if spans.len() <= 1 {
        return spans;
    }
    spans.sort_unstable_by(|a, b| {
        a.start
            .cmp(&b.start)
            .then_with(|| a.priority.cmp(&b.priority))
            .then_with(|| b.end.cmp(&a.end))
    });
    let mut merged: Vec<RedactSpan> = Vec::with_capacity(spans.len());
    for span in spans {
        if let Some(last) = merged.last_mut() {
            if last.start < last.end && span.start < last.end {
                if span.end > last.end {
                    last.end = span.end;
                }
                if last.format.is_none() && span.start == last.start {
                    last.format = span.format;
                }
                continue;
            }
            if last.start == last.end && span.start == last.start {
                last.end = span.end;
                if last.format.is_none() {
                    last.format = span.format;
                }
                continue;
            }
        }
        merged.push(span);
    }
    merged
}

struct XorShift(u64);

impl XorShift {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

#[test]
fn in_place_merge_equals_the_two_list_merge() {
    let mut formats = MarkerFormats::default();
    let ids = [
        None,
        formats.intern(b" ", None, b""),
        formats.intern(b"", None, b"\""),
        formats.intern(b" ", Some(b"bEaReR"), b""),
    ];
    let mut rng = XorShift(0x2545_f491_4f6c_dd1d);
    for round in 0..4000 {
        // Short texts and many spans: overlaps, nesting, adjacency and empty spans all occur.
        let text_len = 1 + rng.below(40);
        let spans: Vec<RedactSpan> = (0..rng.below(24))
            .map(|_| {
                let start = rng.below(text_len) as usize;
                let len = if rng.below(6) == 0 { 0 } else { rng.below(12) };
                RedactSpan {
                    start,
                    end: (start + len as usize).min(text_len as usize),
                    priority: rng.below(5) as u32,
                    format: ids[rng.below(ids.len() as u64) as usize],
                }
            })
            .collect();
        assert_eq!(
            merge_spans(spans.clone()),
            two_list_merge(spans.clone()),
            "round {round}: {spans:?}"
        );
    }
}

#[test]
fn a_span_holds_no_heap_and_stays_small() {
    // 72 bytes plus two heap buffers per span before; 400k spans then cost ~28 MB per list.
    assert!(std::mem::size_of::<RedactSpan>() <= 24);
    assert_eq!(std::mem::size_of::<Option<crate::markers::FormatId>>(), 4);
}

#[test]
fn marker_formats_are_shared_and_render_the_same_bytes() {
    let mut formats = MarkerFormats::default();
    assert_eq!(formats.intern(b"", None, b""), None);
    let quoted = formats.intern(b"", None, b"\"");
    assert!(quoted.is_some());
    assert_eq!(formats.intern(b"", None, b"\""), quoted);
    let scheme = formats.intern(b" ", Some(b"Basic"), b"\"");
    assert_ne!(scheme, quoted);
    let mut out = Vec::new();
    formats.write_marker(&mut out, b"***", scheme);
    // separator, scheme and a space, wrap, replacement, wrap (the old prefix/suffix layout).
    assert_eq!(out, b" Basic \"***\"");
    assert_eq!(formats.marker_len(b"***", scheme), out.len());
    out.clear();
    formats.write_marker(&mut out, b"***", None);
    assert_eq!(out, b"***");
    assert!(!formats.exhausted());
}

#[test]
fn overlapping_adjacent_and_exposed_secrets_render_as_before() {
    // Expected outputs recorded from the #6453 engine before the memory change.
    let cases = [
        (
            "Bearer abcdefgh12345678 Bearer zyxwvuts87654321",
            "Bearer [REDACTED] Bearer [REDACTED]",
            "Bearer *** Bearer ***",
        ),
        (
            "token=abc123 sk-abcdefgh12345678sk-abcdefgh12345678",
            "token=[REDACTED] [REDACTED]",
            "token=*** ***",
        ),
        (
            "AKIAIOSFODNN7EXAMPLE4111111111111111 done",
            "[REDACTED][REDACTED] done",
            "****** done",
        ),
        (
            "id AKIAIOSFODNN7EXAMPLEAKIAIOSFODNN7EXAMPLE x",
            "id [REDACTED][REDACTED] x",
            "id ****** x",
        ),
        (
            "Authorization: bEaReR tok12345678\nAuthorization: BASIC dXNlcjpwYXNz",
            "Authorization: [REDACTED]\nAuthorization: [REDACTED]",
            "Authorization: bEaReR ***\nAuthorization: BASIC ***",
        ),
        (
            "Authorization: Bearer\nAuthorization: Basic",
            "Authorization: [REDACTED]\nAuthorization: [REDACTED]",
            "Authorization: Bearer\nAuthorization: Basic",
        ),
        (
            "https://a:p1@h1.example/x https://b:p2@h2.example/y",
            "https://a:[REDACTED]@h1.example/x https://b:[REDACTED]@h2.example/y",
            "https://a:***@h1.example/x https://b:***@h2.example/y",
        ),
        (
            "password=\"hunter22\" api_key='zzzz9999' secret=plain",
            "password=\"[REDACTED]\" api_key='[REDACTED]' secret=[REDACTED]",
            "password=\"***\" api_key='***' secret=***",
        ),
        (
            "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----sk-abcdefgh12345678",
            "[REDACTED][REDACTED]",
            "******",
        ),
        (
            "\"token\":\"abc\\\"def\" next",
            "\"token\":\"[REDACTED]\" next",
            "\"token\":\"***\" next",
        ),
    ];
    for (input, text, auth) in cases {
        assert_eq!(redact_text(input), text, "{input}");
        assert_eq!(
            redact_diagnostic_preserving_auth_scheme(input, "***"),
            auth,
            "{input}"
        );
    }
}

#[test]
fn many_secrets_render_once_with_mixed_scheme_case() {
    // Every letter case of the scheme is kept, while the table holds one entry per variant.
    let line = "Authorization: bearer abcdefgh12345678\nAuthorization: BEARER abcdefgh12345678\n";
    let input = line.repeat(20_000);
    let out = redact_diagnostic_preserving_auth_scheme(&input, "***");
    assert_eq!(
        out,
        "Authorization: bearer ***\nAuthorization: BEARER ***\n".repeat(20_000)
    );
}

#[test]
fn empty_markers_and_the_round_cutoff_render_as_before() {
    // Recorded from the #6453 engine. Two outputs below keep a secret visible and are kept as they
    // were (this change only moves memory): an empty marker skips the exposed-boundary check after
    // it, and only four renders follow the first, so a sixth glued key stays. A fix for either
    // belongs in its own change, which updates these lines.
    let six_keys = format!("{} x", "AKIAIOSFODNN7EXAMPLE".repeat(6));
    let cases: [(&str, &str, &str, &str); 5] = [
        (
            &six_keys,
            "[REDACTED][REDACTED][REDACTED][REDACTED][REDACTED]AKIAIOSFODNN7EXAMPLE x",
            "AKIAIOSFODNN7EXAMPLEAKIAIOSFODNN7EXAMPLEAKIAIOSFODNN7EXAMPLEAKIAIOSFODNN7EXAMPLEAKIAIOSFODNN7EXAMPLE x",
            "***************AKIAIOSFODNN7EXAMPLE x",
        ),
        (
            "AKIAIOSFODNN7EXAMPL04111111111111111 x",
            "[REDACTED][REDACTED] x",
            "4111111111111111 x",
            "****** x",
        ),
        (
            "Authorization: Bearer abcdefgh12345678\n{\"token\":\"abc\"}token=xyz sk-abcdefgh12345678",
            "Authorization: [REDACTED]\n{\"token\":\"[REDACTED]\"}token=[REDACTED] [REDACTED]",
            "Authorization: \n{\"token\":\"\"}token= ",
            "Authorization: Bearer ***\n{\"token\":\"***\"}token=*** ***",
        ),
        (
            "\"password\":\"hunter22\"\"api_key\":\"zz\"",
            "\"password\":\"[REDACTED]\"\"api_key\":\"[REDACTED]\"",
            "\"password\":\"\"\"api_key\":\"\"",
            "\"password\":\"***\"\"api_key\":\"***\"",
        ),
        (
            "https://a:p1@h1.example/x token=abc123 sk-abcdefgh12345678sk-abcdefgh12345678",
            "https://a:[REDACTED]@h1.example/x token=[REDACTED] [REDACTED]",
            "https://a:@h1.example/x token= ",
            "https://a:***@h1.example/x token=*** ***",
        ),
    ];
    for (input, text, empty, auth) in cases {
        assert_eq!(redact_text(input), text, "{input}");
        assert_eq!(redact_text_with_replacement(input, ""), empty, "{input}");
        assert_eq!(
            redact_diagnostic_preserving_auth_scheme(input, "***"),
            auth,
            "{input}"
        );
    }
}

#[test]
fn an_exhausted_format_table_fails_closed() {
    let mut formats = MarkerFormats::with_limit(1);
    let first = formats.intern(b" ", None, b"");
    assert!(first.is_some());
    assert_eq!(formats.intern(b" ", None, b""), first);
    assert_eq!(formats.intern(b"", None, b"\""), None);
    assert!(formats.exhausted());
    // Once exhausted, even a known format is refused, so no further span is decorated.
    assert_eq!(formats.intern(b" ", None, b""), None);

    let redact = |text: &str, formats| {
        String::from_utf8(redact_snapshot_with(
            text.as_bytes(),
            &[],
            &RULES.text,
            b"***",
            true,
            formats,
            crate::cards::TextEdges::WHOLE,
        ))
        .unwrap_or_default()
    };
    // A decorated span with no room for its format: the whole text becomes the marker.
    assert_eq!(
        redact(
            "Authorization: Bearer abcdefgh12345678 ok",
            MarkerFormats::with_limit(0)
        ),
        "***"
    );
    // Undecorated spans need no format, so a full table changes nothing for them.
    assert_eq!(
        redact("key sk-abcdefgh12345678 ok", MarkerFormats::with_limit(0)),
        "key *** ok"
    );
    assert_eq!(
        redact(
            "Authorization: Bearer abcdefgh12345678 ok",
            MarkerFormats::default()
        ),
        "Authorization: Bearer ***"
    );
}

#[test]
fn one_time_code_uris_are_text_context_and_vault_tokens_are_high_confidence() {
    let rule = |text: &str, scope| find_first_secret_match(text, scope).map(|m| m.rule_id);
    // A program's string table may hold the bare URI template, which is no secret.
    let template = "\0otpauth://totp/%s:%s\0";
    assert_eq!(rule(template, SecretMatchScope::HighConfidenceOnly), None);
    assert_eq!(
        rule(template, SecretMatchScope::AllText),
        Some("otpauth-uri")
    );
    let token = ["\0op", "s_ey", "JzaWduSW5BZGRyZXNzIjoiZXhhbXBsZSJ9\0"].concat();
    let key = ["\0A", "3-ABCDEF-GHJKLM-NPQRS-TVWXY-Z2345-6789A\0"].concat();
    for (text, id) in [
        (&token, "onepassword-service-token"),
        (&key, "onepassword-secret-key"),
    ] {
        assert_eq!(rule(text, SecretMatchScope::HighConfidenceOnly), Some(id));
    }
}
