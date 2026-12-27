use std::sync::LazyLock;

use regex::bytes::Regex;
use serde::Deserialize;

use crate::RULES_JSON;

#[derive(Deserialize)]
pub(crate) struct Rules {
    pub(crate) replacement: String,
    pub(crate) fields: FieldRules,
    #[serde(rename = "secretName")]
    pub(crate) secret_name: Pattern,
    pub(crate) text: Vec<TextRule>,
    /// Rules a named profile adds on top of `text` (only `diagnostic` today).
    #[serde(default)]
    pub(crate) profiles: std::collections::BTreeMap<String, Vec<TextRule>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FieldRules {
    pub(crate) types: Vec<String>,
    #[serde(default)]
    pub(crate) excluded_types: Vec<String>,
    pub(crate) autocomplete: Vec<String>,
    pub(crate) name_or_id_matches_secret_name: bool,
}

#[derive(Deserialize)]
pub(crate) struct Pattern {
    pub(crate) pattern: String,
    pub(crate) flags: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum TextRule {
    Regex {
        #[serde(default)]
        id: String,
        pattern: String,
        flags: String,
        keep: Vec<usize>,
        #[serde(default)]
        redact_group: Option<usize>,
        separator: String,
        /// Around the replacement ('"' keeps a JSON value a string).
        #[serde(default)]
        wrap: String,
        #[serde(default)]
        not_followed_by: Option<String>,
        #[serde(default)]
        followed_by: Option<String>,
    },
    Named {
        #[serde(default)]
        id: String,
        pattern: String,
        flags: String,
        name_group: usize,
        keep: Vec<usize>,
        wrap: String,
        #[serde(default)]
        decode_name: Option<String>,
    },
    Luhn {
        id: String,
        pattern: String,
        flags: String,
        digits_group: usize,
        min_digits: usize,
        max_digits: usize,
        issuer_prefix: String,
        #[serde(default)]
        not_followed_by: Option<String>,
    },
}

impl TextRule {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Regex { id, .. } | Self::Named { id, .. } | Self::Luhn { id, .. } => id,
        }
    }

    pub(crate) fn is_pem(&self) -> bool {
        matches!(
            self.id(),
            "pem-private-key-block" | "pem-private-key-header"
        )
    }

    pub(crate) fn is_structural(&self) -> bool {
        matches!(
            self.id(),
            "header-line"
                | "json-secret-pair"
                | "query-secret-param"
                | "cli-secret-flag"
                | "url-userinfo"
                | "secret-assignment-json-escaped-double"
                | "secret-assignment-json-escaped-unclosed"
                | "secret-assignment-quoted-double"
                | "secret-assignment-unclosed-double"
                | "secret-assignment-quoted-single"
                | "secret-assignment-unclosed-single"
                | "secret-assignment"
                | "credential-field-quoted"
                | "credential-field-quoted-name-bare-value"
                | "credential-field"
        )
    }

    /// Structural rules whose left boundary can be blocked by a preceding PEM `-` character,
    /// excluding line-start (`header-line`) and delimiter-started (`json-secret-pair`,
    /// `query-secret-param`) rules.
    pub(crate) fn needs_pem_boundary_start_check(&self) -> bool {
        self.is_structural()
            && !matches!(
                self.id(),
                "header-line" | "json-secret-pair" | "query-secret-param"
            )
    }

    /// Rules eligible to match a newly exposed boundary immediately after a rendered marker.
    pub(crate) fn can_match_exposed_boundary(&self) -> bool {
        !self.is_pem() && self.id() != "header-line"
    }

    /// Text-context / heuristic rules that assume human-readable text structure (HTTP headers,
    /// JSON key/value pairs, URL query params, CLI flags, `key=value` assignments, generic
    /// `Bearer`/`Basic` prefixes, or Luhn decimal digit runs) and false-positive on compiled
    /// binary string tables and numeric constant pools.
    ///
    /// Fail-closed by default: any unlisted or newly added rule (PEM keys, JWTs, prefixed
    /// provider tokens) is treated as high-confidence and remains enforced inside compiled
    /// binaries.
    pub(crate) fn is_text_context_only(&self) -> bool {
        self.is_structural()
            || matches!(
                self.id(),
                "bearer-auth"
                    | "basic-auth"
                    | "card-number"
                    | "card-number-alphanumeric-prefix"
                    // An authenticator's own string table holds the bare `otpauth://totp/` template.
                    | "otpauth-uri"
            )
    }
}

/// The rules' dialect (rules.json comment): ASCII only, so Unicode is off and flag i folds ASCII
/// case only, as JavaScript RegExp without the u flag does. No other flag is used.
pub(crate) fn compile(pattern: &str, flags: &str) -> Regex {
    // Flags before the minus are on, after it off: `(?i-u)`.
    let mut prefix = String::from("(?");
    for flag in flags.chars() {
        match flag {
            'i' => prefix.push('i'),
            other => panic!("rules.json uses an unsupported regex flag {other:?}"),
        }
    }
    prefix.push_str("-u)");
    match Regex::new(&format!("{prefix}{pattern}")) {
        Ok(regex) => regex,
        Err(err) => panic!("rules.json pattern failed to compile: {err}"),
    }
}

pub(crate) struct CompiledRule {
    pub(crate) rule: TextRule,
    pub(crate) regex: Regex,
    /// Anchored variant (`\A(?:pattern)`) for structural rules to test segment starts in O(1).
    pub(crate) anchored_regex: Option<Regex>,
    pub(crate) issuer: Option<Regex>,
    /// A pattern that must not match right after a match (the dialect has no lookahead); tested,
    /// anchored, on the text after the match.
    pub(crate) not_followed_by: Option<Regex>,
    /// A pattern that must match right after a match (the dialect has no lookahead); tested,
    /// anchored, on the text after the match.
    pub(crate) followed_by: Option<Regex>,
}

fn compile_rules(rules: Vec<TextRule>) -> Vec<CompiledRule> {
    rules
        .into_iter()
        .map(|rule| {
            let (regex, anchored_regex, issuer, not_followed_by, followed_by) = match &rule {
                TextRule::Regex {
                    pattern,
                    flags,
                    not_followed_by,
                    followed_by,
                    ..
                } => (
                    compile(pattern, flags),
                    rule.can_match_exposed_boundary()
                        .then(|| compile(&format!(r"\A(?:{pattern})"), flags)),
                    None,
                    not_followed_by.as_deref(),
                    followed_by.as_deref(),
                ),
                TextRule::Named {
                    pattern,
                    flags,
                    decode_name,
                    ..
                } => {
                    assert!(
                        matches!(
                            decode_name.as_deref(),
                            None | Some("percent-ascii" | "json-ascii")
                        ),
                        "rules.json uses an unknown decodeName {decode_name:?}"
                    );
                    (
                        compile(pattern, flags),
                        rule.can_match_exposed_boundary()
                            .then(|| compile(&format!(r"\A(?:{pattern})"), flags)),
                        None,
                        None,
                        None,
                    )
                }
                TextRule::Luhn {
                    pattern,
                    flags,
                    issuer_prefix,
                    not_followed_by,
                    ..
                } => (
                    compile(pattern, flags),
                    Some(compile(&format!(r"\A(?:{pattern})"), flags)),
                    Some(compile(issuer_prefix, "")),
                    not_followed_by.as_deref(),
                    None,
                ),
            };
            let not_followed_by =
                not_followed_by.map(|pattern| compile(&format!("^(?:{pattern})"), ""));
            let followed_by = followed_by.map(|pattern| compile(&format!("^(?:{pattern})"), ""));
            CompiledRule {
                rule,
                regex,
                anchored_regex,
                issuer,
                not_followed_by,
                followed_by,
            }
        })
        .collect()
}

pub(crate) struct Compiled {
    pub(crate) replacement: String,
    pub(crate) field_types: Vec<String>,
    pub(crate) excluded_field_types: Vec<String>,
    pub(crate) field_autocomplete: Vec<String>,
    pub(crate) name_or_id: bool,
    pub(crate) secret_name: Regex,
    pub(crate) text: Vec<CompiledRule>,
    pub(crate) diagnostic: Vec<CompiledRule>,
}

pub(crate) static RULES: LazyLock<Compiled> = LazyLock::new(|| {
    let rules: Rules = match serde_json::from_str(RULES_JSON) {
        Ok(parsed) => parsed,
        Err(err) => panic!("rules.json is valid: {err}"),
    };
    let mut profiles = rules.profiles;
    let diagnostic = compile_rules(profiles.remove("diagnostic").unwrap_or_default());
    assert!(
        profiles.is_empty(),
        "rules.json names an unknown profile {:?}",
        profiles.keys().collect::<Vec<_>>()
    );
    let text = compile_rules(rules.text);
    let lower = |list: &[String]| list.iter().map(|t| t.to_ascii_lowercase()).collect();
    Compiled {
        replacement: rules.replacement,
        field_types: lower(&rules.fields.types),
        excluded_field_types: lower(&rules.fields.excluded_types),
        field_autocomplete: lower(&rules.fields.autocomplete),
        name_or_id: rules.fields.name_or_id_matches_secret_name,
        secret_name: compile(&rules.secret_name.pattern, &rules.secret_name.flags),
        text,
        diagnostic,
    }
});

/// %XX escapes decoded only where they encode ASCII; anything else stays as written (as the TS
/// engine does).
pub(crate) fn decode_percent_ascii(value: &[u8]) -> Vec<u8> {
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(value.len());
    let mut i = 0;
    while i < value.len() {
        if value[i] == b'%'
            && i + 2 < value.len()
            && let (Some(hi), Some(lo)) = (hex(value[i + 1]), hex(value[i + 2]))
            && hi < 8
        {
            out.push(hi * 16 + lo);
            i += 3;
            continue;
        }
        out.push(value[i]);
        i += 1;
    }
    out
}

/// JSON string escapes decoded; a \uXXXX escape only below 0x80, any other code unit becomes U+FFFD
/// (no pattern matches it, as in the TS engine). Anything that is not a valid escape stays as written.
pub(crate) fn decode_json_ascii(value: &[u8]) -> Vec<u8> {
    let hex = |b: u8| (b as char).to_digit(16);
    let mut out = Vec::with_capacity(value.len());
    let mut i = 0;
    while i < value.len() {
        if value[i] == b'\\' && i + 1 < value.len() {
            let simple = match value[i + 1] {
                b'"' => Some(b'"'),
                b'\\' => Some(b'\\'),
                b'/' => Some(b'/'),
                b'b' => Some(0x08),
                b'f' => Some(0x0c),
                b'n' => Some(b'\n'),
                b'r' => Some(b'\r'),
                b't' => Some(b'\t'),
                _ => None,
            };
            if let Some(byte) = simple {
                out.push(byte);
                i += 2;
                continue;
            }
            if value[i + 1] == b'u'
                && i + 5 < value.len()
                && let Some(code) = value[i + 2..i + 6]
                    .iter()
                    .try_fold(0u32, |acc, &b| hex(b).map(|d| acc * 16 + d))
            {
                if code < 0x80 {
                    out.push(code as u8);
                } else {
                    out.extend_from_slice("\u{fffd}".as_bytes());
                }
                i += 6;
                continue;
            }
        }
        out.push(value[i]);
        i += 1;
    }
    out
}

pub(crate) fn is_authorization_header(header: &[u8]) -> bool {
    const AUTH: &[u8] = b"authorization";
    header
        .windows(AUTH.len())
        .any(|w| w.eq_ignore_ascii_case(AUTH))
}

pub(crate) fn trim_ascii_spaces(bytes: &[u8]) -> &[u8] {
    let start = bytes
        .iter()
        .position(|b| !matches!(b, b' ' | b'\t'))
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|b| !matches!(b, b' ' | b'\t'))
        .map_or(start, |i| i + 1);
    &bytes[start..end]
}

pub(crate) fn split_auth_scheme(trimmed: &[u8]) -> Option<(&[u8], &[u8])> {
    for scheme_len in [6usize, 5usize] {
        let Some(prefix) = trimmed.get(..scheme_len) else {
            continue;
        };
        if (scheme_len == 6 && prefix.eq_ignore_ascii_case(b"bearer"))
            || (scheme_len == 5 && prefix.eq_ignore_ascii_case(b"basic"))
        {
            let rest = &trimmed[scheme_len..];
            if rest.is_empty() {
                return Some((prefix, rest));
            }
            if matches!(rest[0], b' ' | b'\t') {
                return Some((prefix, trim_ascii_spaces(rest)));
            }
        }
    }
    None
}
