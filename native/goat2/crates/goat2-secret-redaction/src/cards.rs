use std::sync::LazyLock;

use regex::bytes::Regex;

use crate::rules::{CompiledRule, TextRule, compile};
use crate::spans::RedactSpan;

fn luhn(digits: &[u8]) -> bool {
    let sum: u32 = digits
        .iter()
        .rev()
        .enumerate()
        .map(|(i, b)| {
            let mut d = u32::from(b - b'0');
            if i % 2 == 1 {
                d *= 2;
                if d > 9 {
                    d -= 9;
                }
            }
            d
        })
        .sum();
    sum.is_multiple_of(10)
}

// Exact bounded lowercase UUID, goat[-/] plus eight hex digits, or lowercase-letter
// prefix plus underscore and 32 hex digits are exempt. An adversary can disguise a
// card as one of these IDs; this rule protects against accidental exposure only.
pub(crate) fn inside_generated_id(text: &[u8], start: usize, end: usize) -> bool {
    static ID: LazyLock<Regex> = LazyLock::new(|| {
        compile(
            r"^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|goat[-/][0-9a-f]{8})$",
            "",
        )
    });
    let bounded = |a: usize, b: usize| {
        let token_char = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
        (a == 0 || !token_char(text[a - 1])) && (b == text.len() || !token_char(text[b]))
    };
    for at in end.saturating_sub(36)..=start {
        for len in [36, 13] {
            let Some(token) = text.get(at..at + len) else {
                continue;
            };
            if at + len >= end && bounded(at, at + len) && ID.is_match(token) {
                return true;
            }
        }
    }
    // A lower-case alphabetic prefix can have any length; locate the underscore within
    // 33 bytes of the candidate end (underscore plus suffix), and check the whole token.
    for underscore in end.saturating_sub(33)..=start {
        let Some(suffix) = text.get(underscore..underscore + 33) else {
            continue;
        };
        if suffix[0] != b'_'
            || underscore + 33 < end
            || !suffix[1..]
                .iter()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
        {
            continue;
        }
        let mut at = underscore;
        while at > 0 && text[at - 1].is_ascii_lowercase() {
            at -= 1;
        }
        if at < underscore && bounded(at, underscore + 33) {
            return true;
        }
    }
    false
}

/// Which edges of a scanned buffer are the real start and end of the text. A stream is scanned in
/// buffers, and what looks like a whole token at a buffer's edge may go on beyond it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TextEdges {
    pub(crate) start: bool,
    pub(crate) end: bool,
}

impl TextEdges {
    pub(crate) const WHOLE: Self = Self {
        start: true,
        end: true,
    };
}

/// The longest digest [inside_hex_digest] knows (SHA-512 in hex).
const MAX_DIGEST_LEN: usize = 128;

/// A hash digest in hex (SHA-1, -256, -384 or -512) can hold a digit run that passes the card check
/// by chance (about one SHA-256 in 600). The whole run of letters and digits around the candidate
/// must be one: exactly that long, hex in one letter case, with an a, b, c or e in it. Card systems
/// pad card numbers and Track 2 data with F and use D as a separator, so a run with no other letter
/// is still taken for a card. An edge that is not the text's own never bounds the run, and a run right
/// after a replacement marker (`marker`, or the default one from an earlier pass) is never exempt: part
/// of it may be gone.
fn inside_hex_digest(
    text: &[u8],
    start: usize,
    end: usize,
    edges: TextEdges,
    marker: &[u8],
) -> bool {
    let mut from = start;
    while from > 0 && end - from <= MAX_DIGEST_LEN && text[from - 1].is_ascii_alphanumeric() {
        from -= 1;
    }
    let mut to = end;
    while to < text.len() && to - from <= MAX_DIGEST_LEN && text[to].is_ascii_alphanumeric() {
        to += 1;
    }
    if (from == 0 && !edges.start)
        || (to == text.len() && !edges.end)
        || (from > 0 && text[from - 1] == b']')
        || (!marker.is_empty() && text[..from].ends_with(marker))
    {
        return false;
    }
    let run = &text[from..to];
    let hex_in = |first: u8, telling: &[u8]| {
        run.iter()
            .all(|b| b.is_ascii_digit() || (first..=first + 5).contains(b))
            && run.iter().any(|b| telling.contains(b))
    };
    matches!(run.len(), 40 | 64 | 96 | MAX_DIGEST_LEN)
        && (hex_in(b'a', b"abce") || hex_in(b'A', b"ABCE"))
}

/// Scans a single Luhn card rule over `slice`, offsetting emitted spans by `base_offset`.
/// `edges`: which ends of `slice` are the text's own. `marker`: what replaces a secret in it.
pub(crate) fn collect_card_spans_in_slice(
    slice: &[u8],
    base_offset: usize,
    compiled: &CompiledRule,
    priority: u32,
    edges: TextEdges,
    marker: &[u8],
    out: &mut Vec<RedactSpan>,
) {
    let TextRule::Luhn {
        id,
        digits_group,
        min_digits,
        max_digits,
        ..
    } = &compiled.rule
    else {
        return;
    };
    let prefixed = id == "card-number-alphanumeric-prefix";
    let mut search = 0;
    while search < slice.len() {
        let caps = if prefixed {
            compiled.regex.captures(&slice[search..])
        } else {
            compiled.regex.captures_at(slice, search)
        };
        let Some(caps) = caps else { break };
        let Some(candidate) = caps.get(*digits_group) else {
            break;
        };
        let local_base = if prefixed { search } else { 0 };
        let start = local_base + candidate.start();
        let end = local_base + candidate.end();
        let digits: Vec<u8> = candidate
            .as_bytes()
            .iter()
            .copied()
            .filter(u8::is_ascii_digit)
            .collect();
        if compiled
            .not_followed_by
            .as_ref()
            .is_none_or(|p| !p.is_match(&slice[end..]))
            && !inside_generated_id(slice, start, end)
            && (*min_digits..=*max_digits).contains(&digits.len())
            && compiled.issuer.as_ref().is_none_or(|p| p.is_match(&digits))
            && luhn(&digits)
            && !inside_hex_digest(slice, start, end, edges, marker)
        {
            out.push(RedactSpan {
                start: base_offset + start,
                end: base_offset + end,
                priority,
                format: None,
            });
        }
        if prefixed {
            search = end;
            while search < slice.len()
                && (slice[search].is_ascii_digit()
                    || (slice[search] == b'-'
                        && slice.get(search + 1).is_some_and(u8::is_ascii_digit)))
            {
                search += 1;
            }
        } else {
            search = start + 1;
        }
    }
}

/// Checks whether a Luhn card rule matches anchored at offset 0 of `gap` (immediately after a
/// rendered marker). Strictly O(1) on non-matching gaps and never inspects rendered markers.
pub(crate) fn collect_exposed_card_at_start(
    gap: &[u8],
    base_offset: usize,
    compiled: &CompiledRule,
    priority: u32,
    out: &mut Vec<RedactSpan>,
) {
    let TextRule::Luhn {
        digits_group,
        min_digits,
        max_digits,
        ..
    } = &compiled.rule
    else {
        return;
    };
    let Some(anchored) = compiled.anchored_regex.as_ref() else {
        return;
    };
    let Some(caps) = anchored.captures(gap) else {
        return;
    };
    let Some(candidate) = caps.get(*digits_group) else {
        return;
    };
    let start = candidate.start();
    let end = candidate.end();
    let digits: Vec<u8> = candidate
        .as_bytes()
        .iter()
        .copied()
        .filter(u8::is_ascii_digit)
        .collect();
    if compiled
        .not_followed_by
        .as_ref()
        .is_none_or(|p| !p.is_match(&gap[end..]))
        && !inside_generated_id(gap, start, end)
        && (*min_digits..=*max_digits).contains(&digits.len())
        && compiled.issuer.as_ref().is_none_or(|p| p.is_match(&digits))
        && luhn(&digits)
    {
        out.push(RedactSpan {
            start: base_offset + start,
            end: base_offset + end,
            priority,
            format: None,
        });
    }
}
