use super::*;
use crate::cards::inside_generated_id;

#[test]
fn uuid_exclusion_requires_a_bounded_canonical_token() {
    let uuid = b"aaaa4111-1111-1111-1111-aaaaaaaaaaaa";
    assert!(inside_generated_id(uuid, 4, 23));
    assert!(!inside_generated_id(
        b"xaaaa4111-1111-1111-1111-aaaaaaaaaaaa",
        5,
        24
    ));
    assert!(!inside_generated_id(
        b"aaaa4111-1111-1111-1111-aaaaaaaaaaag",
        4,
        23
    ));
    assert!(!inside_generated_id(
        b"AAAA4111-1111-1111-1111-aaaaaaaaaaaa",
        4,
        23
    ));
    assert!(inside_generated_id(
        b"bot_aaaa4111111111111111aaaaaaaaaaaa",
        8,
        24
    ));
    assert!(inside_generated_id(
        b"bot_aaaa4111111141118111aaaaaaaaaaaa",
        8,
        24
    ));
    assert!(!inside_generated_id(
        b"Bot_aaaa4111111111111111aaaaaaaaaaaa",
        8,
        24
    ));
    assert!(!inside_generated_id(
        b"goat-aaaaaaaa-4111111111111111",
        14,
        30
    ));
    assert!(!inside_generated_id(
        b"goat-aaaaaaa-4111111111111111",
        13,
        29
    ));
}

#[derive(Deserialize)]
struct Fixtures {
    fields: Vec<FieldCase>,
    texts: Vec<TextCase>,
    #[serde(rename = "overlapPrefixes")]
    overlap_prefixes: Vec<String>,
    #[serde(rename = "overlapCards")]
    overlap_cards: Vec<String>,
    #[serde(rename = "diagnosticTexts")]
    diagnostic_texts: Vec<TextCase>,
}

#[derive(Deserialize)]
struct FieldCase {
    field: FieldAttributes,
    sensitive: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TextCase {
    #[serde(default)]
    input: Option<String>,
    #[serde(default, rename = "inputParts")]
    input_parts: Option<Vec<String>>,
    #[serde(default)]
    output: Option<String>,
    #[serde(default, rename = "outputParts")]
    output_parts: Option<Vec<String>>,
}

impl TextCase {
    fn resolve(direct: Option<&str>, parts: Option<&[String]>, field: &str) -> String {
        match (direct, parts) {
            (Some(value), None) => value.to_owned(),
            (None, Some(chunks)) => {
                assert!(!chunks.is_empty(), "fixture {field}Parts must not be empty");
                chunks.concat()
            }
            _ => panic!("fixture must specify exactly one of {field} or {field}Parts"),
        }
    }

    fn input(&self) -> String {
        Self::resolve(self.input.as_deref(), self.input_parts.as_deref(), "input")
    }

    fn output(&self) -> String {
        Self::resolve(
            self.output.as_deref(),
            self.output_parts.as_deref(),
            "output",
        )
    }
}

fn fixtures() -> Fixtures {
    serde_json::from_str(FIXTURES_JSON).unwrap()
}

// Drift test (owner): the same fixtures the TypeScript engine runs (vitest,
// packages/secret-redaction/test/fixtures.test.ts).
#[test]
fn the_shared_fixtures_pass() {
    let fixtures = fixtures();
    for case in &fixtures.fields {
        assert_eq!(
            is_sensitive_field(&case.field),
            case.sensitive,
            "{:?}",
            case.field
        );
    }
    for case in &fixtures.diagnostic_texts {
        let input = case.input();
        let output = case.output();
        assert_eq!(redact_diagnostic(&input), output, "{input:?}");
        assert_eq!(redact_diagnostic(&output), output, "idempotent {output:?}");
    }
    for case in &fixtures.texts {
        let input = case.input();
        let output = case.output();
        assert_eq!(redact_text(&input), output, "{input:?}");
        assert_eq!(redact_text(&output), output, "idempotent {output:?}");
    }
}

#[test]
fn neighboring_cards_survive_overlapping_candidates_and_ids() {
    let fixtures = fixtures();
    for prefix in &fixtures.overlap_prefixes {
        for card in &fixtures.overlap_cards {
            let input = format!("{prefix} {card}");
            let output = redact_text(&input);
            assert!(output.ends_with("[REDACTED]"), "{input:?}: {output:?}");
        }
    }
}

// Owner: the include_str! path stays valid from the crate (workspace-relative).
#[test]
fn the_ruleset_is_read_from_the_workspace_package() {
    let workspace = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let on_disk = std::fs::read_to_string(workspace.join(RULES_PATH)).unwrap();
    assert_eq!(on_disk, RULES_JSON);
    let fixtures =
        std::fs::read_to_string(workspace.join("packages/secret-redaction/fixtures.json")).unwrap();
    assert_eq!(fixtures, FIXTURES_JSON);
    let package: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(workspace.join("packages/secret-redaction/package.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(package["name"], "@goat2/secret-redaction");
    // Every rule compiles, and the ruleset points maintainers to the fixtures.
    assert!(!RULES.text.is_empty());
    assert!(RULES_JSON.contains("fixtures.json"));
}

#[test]
fn custom_replacement_and_auth_scheme_preservation_work() {
    assert_eq!(
        redact_text_with_replacement("key=sk-proj-ABCDEFGHIJKLMNOP1234", "***"),
        "key=***"
    );
    assert_eq!(
        redact_text_with_replacement("🔑 --password=4111 1111 1111 1111", "***"),
        "🔑 --password=***"
    );
    assert_eq!(
        redact_diagnostic_with_replacement("auth failed: bearer abcdefgh12345678", "[redacted]"),
        "auth failed: bearer [redacted]"
    );
    assert_eq!(
        redact_diagnostic_preserving_auth_scheme(
            "Invalid config\nAuthorization: Bearer secret-token-value\nCookie: a=1",
            "[redacted]"
        ),
        "Invalid config\nAuthorization: Bearer [redacted]\nCookie: [redacted]"
    );
    assert_eq!(
        redact_diagnostic_preserving_auth_scheme("Authorization: Basic dXNlcjpwYXNz", "[redacted]"),
        "Authorization: Basic [redacted]"
    );
    // Bare `Authorization: Bearer` with no value stays intact for multi-line boundary logic,
    // whereas `Cookie: Bearer` is not an Authorization header and is redacted.
    assert_eq!(
        redact_diagnostic_preserving_auth_scheme("Authorization: Bearer", "[redacted]"),
        "Authorization: Bearer"
    );
    assert_eq!(
        redact_diagnostic_preserving_auth_scheme("Cookie: Bearer", "[redacted]"),
        "Cookie: [redacted]"
    );
    // Idempotent on already-redacted header lines.
    assert_eq!(
        redact_diagnostic_preserving_auth_scheme("Authorization: Bearer [redacted]", "[redacted]"),
        "Authorization: Bearer [redacted]"
    );
}

#[test]
fn exact_needles_and_json_credentials_helpers_work() {
    let scrubbed = redact_exact_needles(
        "prefix secret-longer and secret end",
        &["secret", "secret-longer"],
        "[redacted]",
    );
    assert_eq!(scrubbed, "prefix [redacted] and [redacted] end");

    let mut value = serde_json::json!({
        "apiKey": "my-value",
        "token": null,
        "note": "Authorization: Bearer abcdefgh12345678",
    });
    redact_json_credentials(&mut value);
    assert_eq!(value["apiKey"], replacement());
    assert!(value["token"].is_null());
    assert_eq!(value["note"], "Authorization: [REDACTED]");
}

#[test]
fn rules_v2_json_credentials_and_adversarial_json_escapes_work() {
    let mut value = serde_json::json!({
        "repo": concat!(
            "https://oauth2:",
            "gl",
            "pat-",
            "1234567890abcdefghij@gitlab.com/org/repo.git"
        ),
        "xai": concat!("xa", "i-", "AbCdEfGhIjKlMnOpQrSt123456"),
        "google": concat!("AI", "za", "SyDaGmWKa4JsXZ-HjUFqISLan0912345678"),
        "slack": concat!("xa", "pp-", "1-A0123456789-1234567890123-abcdef0123456789"),
        "mcp": concat!("goat", "_mcp_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcde"),
        "share": concat!("g2", "s1.", "ey", "J2IjoxfQ.dGVzdHNpZ25hdHVyZQ"),
        "jwe": concat!(
            "ey",
            "JhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..48V1_ALb6US04U3b.5eym8TW_c8SuK0lt.XFBoMYUZodetZdvTiFvSkQ"
        ),
        "pem": concat!(
            "-----BE",
            "GIN PRI",
            "VATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----EN",
            "D PRI",
            "VATE KEY-----"
        ),
        "bearer": "bearer abcdefgh12345678",
        "basic": "basic dXNlcjpwYXNz",
        "prose": "In Basic Information and basic implementation",
        "sha": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    });
    redact_json_credentials(&mut value);
    assert_eq!(
        value["repo"],
        "https://oauth2:[REDACTED]@gitlab.com/org/repo.git"
    );
    assert_eq!(value["xai"], "[REDACTED]");
    assert_eq!(value["google"], "[REDACTED]");
    assert_eq!(value["slack"], "[REDACTED]");
    assert_eq!(value["mcp"], "[REDACTED]");
    assert_eq!(value["share"], "[REDACTED]");
    assert_eq!(value["jwe"], "[REDACTED]");
    assert_eq!(value["pem"], "[REDACTED]");
    assert_eq!(value["bearer"], "bearer [REDACTED]");
    assert_eq!(value["basic"], "basic [REDACTED]");
    assert_eq!(
        value["prose"],
        "In Basic Information and basic implementation"
    );
    assert_eq!(
        value["sha"],
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );

    let pathological = format!("\"token\":\"{}", "\\\"".repeat(20_000));
    assert_eq!(redact_text(&pathological), pathological);
}

#[test]
fn single_snapshot_union_merge_pem_and_composite_credentials() {
    let pem = concat!(
        "-----BE",
        "GIN PRI",
        "VATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----EN",
        "D PRI",
        "VATE KEY-----"
    );
    let sk = concat!("sk", "-proj-ABCDEFGHIJKLMNOP1234");
    assert_eq!(
        redact_text(&format!("Authorization: {pem}\nok")),
        "Authorization: [REDACTED]\nok"
    );
    assert_eq!(
        redact_diagnostic_preserving_auth_scheme(&format!("Authorization: Bearer {pem}\nok"), "*"),
        "Authorization: Bearer *\nok"
    );
    assert_eq!(redact_text(&format!("{pem}{sk}")), "[REDACTED][REDACTED]");
    assert_eq!(
        redact_text(&format!("{pem}token=afterpem123")),
        "[REDACTED]token=[REDACTED]"
    );
    assert_eq!(
        redact_text(&format!("https://alice:pre-{sk}@example.com/api")),
        "https://alice:[REDACTED]@example.com/api"
    );
    assert_eq!(
        redact_text(&format!("token=abc-{sk}. Done.")),
        "token=[REDACTED]. Done."
    );
    assert_eq!(
        redact_text_with_replacement("token=abc123", "4111111111111111"),
        "token=4111111111111111",
        "post-render card scan must never re-redact rendered markers"
    );
    let glued_two = concat!(
        "AK",
        "IA1234567890123456",
        "sk",
        "-proj-ABCDEFGHIJKLMNOP1234",
        "11111111"
    );
    assert_eq!(
        redact_text_with_replacement(glued_two, "41111111"),
        "4111111141111111",
        "multi-round exposed-boundary scan must preserve prior-round markers"
    );
    assert_eq!(
        redact_text_with_replacement("token=abc123411111111", "41111111"),
        "token=41111111",
        "single-round numeric replacement stays untouched"
    );
    assert_eq!(
        redact_text_with_replacement(
            &format!(
                "{}11111111",
                concat!("AK", "IA1234567890123456", "AK", "IA1234567890123456")
            ),
            "41111111"
        ),
        "411111114111111111111111",
        "prior-round numeric replacement adjacent to digits must not be re-redacted in round 1+"
    );
}

#[test]
fn union_merge_handles_200k_matches_linearly() {
    let measure = |count: usize| {
        let input = "token=secret123 ".repeat(count);
        let expected = "token=[REDACTED] ".repeat(count);
        crate::spans::reset_scan_stats();
        let output = redact_text(&input);
        let stats = crate::spans::scan_stats();
        assert!(output == expected, "{count} output mismatch");
        stats
    };

    let stats_n = measure(2_000);
    let stats_4n = measure(8_000);
    assert!(stats_n.merge_steps > 0 && stats_n.match_steps > 0);
    assert!(
        stats_4n.merge_steps <= stats_n.merge_steps * 6,
        "union merge grew super-linearly: 1x={stats_n:?}, 4x={stats_4n:?}"
    );
    assert!(
        stats_4n.match_steps <= stats_n.match_steps * 5,
        "span collection grew super-linearly: 1x={stats_n:?}, 4x={stats_4n:?}"
    );
    assert!(
        stats_4n.total_work() <= stats_n.total_work() * 6,
        "200k redaction work grew super-linearly: 1x={stats_n:?}, 4x={stats_4n:?}"
    );
    assert!(
        stats_4n.render_rounds <= 2,
        "unexpected exposed-boundary render rounds: {stats_4n:?}"
    );

    let full = measure(200_000);
    assert!(
        full.merge_steps <= stats_n.merge_steps * 220,
        "200k union-merge work exceeded O(N log N) scaling: 2k={stats_n:?}, 200k={full:?}"
    );
    assert!(
        full.match_steps <= stats_n.match_steps * 110,
        "200k match steps exceeded linear scaling: 2k={stats_n:?}, 200k={full:?}"
    );
}

#[test]
fn repeated_pem_header_with_midline_authorization_stays_linear() {
    let unit = concat!("-----BE", "GIN PRI", "VATE KEY-----Authorization: x");
    let measure = |count: usize| {
        let input = unit.repeat(count);
        let expected = "[REDACTED]Authorization: x".repeat(count);
        crate::spans::reset_scan_stats();
        let output = redact_text(&input);
        let stats = crate::spans::scan_stats();
        assert!(output == expected, "mid-line PEM+Authorization mismatch");
        stats
    };

    let stats_n = measure(1_500);
    let stats_4n = measure(6_000);
    assert!(
        stats_n.boundary_steps > 0 && stats_n.merge_steps > 0 && stats_n.match_steps > 0,
        "expected instrumented work counters > 0: {stats_n:?}"
    );
    assert!(
        stats_4n.boundary_steps <= stats_n.boundary_steps * 5,
        "PEM boundary probe slices grew super-linearly: 1x={stats_n:?}, 4x={stats_4n:?}"
    );
    assert!(
        stats_4n.merge_steps <= stats_n.merge_steps * 6,
        "PEM+Authorization merge grew super-linearly: 1x={stats_n:?}, 4x={stats_4n:?}"
    );
    assert!(
        stats_4n.match_steps <= stats_n.match_steps * 6,
        "PEM+Authorization match steps grew super-linearly: 1x={stats_n:?}, 4x={stats_4n:?}"
    );
    assert!(
        stats_4n.render_rounds <= 2,
        "unexpected exposed-boundary render rounds: {stats_4n:?}"
    );

    let full = measure(12_000);
    assert!(
        full.boundary_steps <= stats_n.boundary_steps * 10,
        "12k PEM boundary work exceeded linear scaling: 1.5k={stats_n:?}, 12k={full:?}"
    );
    assert!(
        full.merge_steps <= stats_n.merge_steps * 14,
        "12k PEM+Authorization merge work exceeded O(N log N) scaling: 1.5k={stats_n:?}, 12k={full:?}"
    );
}

#[test]
fn a_public_webhook_token_is_redacted_in_an_address() {
    let token = format!("whpub_{}", "aB3-_x9Z".repeat(5) + "abc");
    for text in [
        format!("https://relay.example/v1/hooks/{token}"),
        format!("https://relay.example/v1/hooks/{token}/more"),
        format!("{{\"opaqueToken\":\"{token}\"}}"),
        token.clone(),
    ] {
        assert!(!crate::redact_text(&text).contains(&token), "{text}");
    }
    assert_eq!(
        crate::redact_text("tokens start with whpub_ and 43 characters"),
        "tokens start with whpub_ and 43 characters"
    );
}

/// A seeded xorshift: the same digests on every run.
fn random_hex(state: &mut u64, len: usize) -> String {
    let mut out = String::with_capacity(len + 16);
    while out.len() < len {
        *state ^= *state << 13;
        *state ^= *state >> 7;
        *state ^= *state << 17;
        out.push_str(&format!(
            "{:016x}",
            state.wrapping_mul(0x2545_f491_4f6c_dd1d)
        ));
    }
    out.truncate(len);
    out
}

/// Support bundles list the SHA-256 of each file: about one digest in 600 held a digit run that
/// passes the card check, and the bundle was then refused as leaking.
#[test]
fn random_digests_are_never_taken_for_card_numbers() {
    let mut state = 0x9e37_79b9_7f4a_7c15;
    let mut card_like = 0;
    for len in [40, 64, 96, 128] {
        for _ in 0..5_000 {
            let digest = random_hex(&mut state, len);
            assert_eq!(redact_text(&digest), digest);
            // One more letter and it is no digest: how often the card check alone would hit.
            let longer = format!("{digest}a");
            card_like += usize::from(redact_text(&longer) != longer);
        }
    }
    assert!(card_like > 10, "the sample proves something: {card_like}");
}

/// A stream is redacted buffer by buffer. A piece of a longer hex run that happens to be as long as a
/// digest is not one, so a card inside the run never gets through.
#[test]
fn a_card_inside_a_long_hex_stream_is_redacted_whatever_the_chunks() {
    const CARD: &str = "4111111111111111";
    let run = format!("{0}{CARD}{0}{CARD}{0}", "abc01234de".repeat(17));
    assert!(!redact_text(&run).contains(CARD));
    for hold_back in [32, 64, 256] {
        for chunk in [1, 7, 16, 32, 40, 64, 96, 128] {
            for lead in 0..chunk.min(40) {
                let text = format!("{}{run}", "x".repeat(lead));
                let mut stream = StreamingRedactor::new(hold_back);
                let mut out = String::new();
                for piece in text.as_bytes().chunks(chunk) {
                    out.push_str(&stream.push(std::str::from_utf8(piece).unwrap()));
                }
                out.push_str(&stream.finish());
                assert!(
                    !out.contains(CARD),
                    "chunks of {chunk}, hold back {hold_back}: {out}"
                );
            }
        }
    }
}

/// What follows a replaced secret may be the rest of something longer.
#[test]
fn hex_right_after_a_replaced_secret_is_never_a_digest() {
    let hex = format!("ab4111111111111111{}", "c".repeat(46));
    assert_eq!(hex.len(), 64);
    assert_eq!(redact_text(&hex), hex, "alone it is exactly a digest");
    let after = redact_text(&format!("AKIA1234567890123456{hex}"));
    assert!(!after.contains("4111111111111111"), "{after}");
    assert!(!redact_text(&format!("[REDACTED]{hex}")).contains("4111111111111111"));
    // Callers that write another marker get the same answer.
    for marker in ["***", "\u{fdd1}"] {
        let after = crate::redact_text_with_replacement(&format!("{marker}{hex}"), marker);
        assert!(!after.contains("4111111111111111"), "{after}");
    }
}
