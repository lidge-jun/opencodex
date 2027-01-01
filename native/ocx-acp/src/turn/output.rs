use std::collections::VecDeque;
use std::sync::LazyLock;

use crate::protocol::TurnEvent;
use goat2_secret_redaction::{is_secret_name, max_live_secret_len, redact_text, replacement};
use regex::Regex;

static LOCAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"ocx_(?:(?:admin|session|device|proof|pair|catalog)_[A-Za-z0-9_-]{43}|data_[0-9a-f]{40})|ocxrw_[A-Za-z0-9_-]{43}|\bsk-[A-Za-z0-9][A-Za-z0-9._-]{6,}|\beyJ[A-Za-z0-9_-]{8}[A-Za-z0-9._-]*"
).unwrap()
});
static OAUTH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r#"(?i)\b((?:access|refresh|id)[_-]?token["']?[ \t]*[:=][ \t\r\n]*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"'\x60,;{}\[\]<>]+)"#
).unwrap()
});

static MULTILINE_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(?:access|refresh|id)[_-]?token["']?[ \t]*[:=]"#).unwrap()
});

static JSON_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"("(?:[^"\\\r\n]|\\[^\r\n]){1,128}")[ \t\r\n]{0,64}:[ \t\r\n]{0,64}"#).unwrap()
});

fn redact(raw: &str) -> String {
    let masked = redact_text(raw);
    let local = LOCAL.replace_all(&masked, replacement());
    OAUTH
        .replace_all(&local, |c: &regex::Captures<'_>| {
            format!("{}{}", &c[1], replacement())
        })
        .into_owned()
}

// Track input spans in arrival order. A late continuation on one channel never
// makes the other channel publish its bytes first.
#[derive(Default)]
struct Channel {
    pending: String,
    scheme: String,
    checked: usize,
}

impl Channel {
    fn masked(&self) -> String {
        if self.scheme.is_empty() {
            return redact(&self.pending);
        }
        let masked = redact(&format!("{}{}", self.scheme, self.pending));
        masked
            .strip_prefix(&self.scheme)
            .unwrap_or(&masked)
            .to_owned()
    }

    fn consume(&mut self, n: usize) {
        // Keep the emitted URL scheme for userinfo matching across chunks.
        let prefix = &self.pending[..n];
        if let Some((_, tail)) = prefix.rsplit_once(|c: char| !c.is_ascii_alphabetic()) {
            self.scheme.clear();
            self.scheme.push_str(tail);
        } else {
            self.scheme.push_str(prefix);
        }
        self.scheme.truncate(32);
        self.pending.drain(..n);
        self.checked = 0;
    }

    fn ready(&mut self) -> usize {
        let raw = &self.pending;
        let live = max_live_secret_len();
        if live == 0 && plain_complete(raw) {
            return raw.len();
        }
        // Do not rescan a growing, unfinished token on every tiny delta.
        if raw.len() < self.checked.saturating_mul(2).max(2048) {
            return 0;
        }
        self.checked = raw.len();
        let limit = raw.floor_char_boundary(raw.len().saturating_sub(live.max(512)));
        if limit == 0 {
            return 0;
        }
        let safe = self.masked();
        let common = common_head(raw, &safe).min(limit);
        let prefix = &raw[..raw.floor_char_boundary(common)];
        // A quoted value may continue across a delta. Advance through complete
        // non-sensitive lines, but keep multiline OAuth fields and PEM blocks.
        let boundary = prefix.find("-----BEGIN").unwrap_or(prefix.len());
        let boundary = MULTILINE_FIELD
            .find(&prefix[..boundary])
            .map_or(boundary, |m| m.start());
        // Field names can be escaped. Keep their source line when JSON whitespace
        // crosses a newline, including while a long quoted value is still incomplete.
        let boundary = JSON_FIELD
            .captures_iter(raw)
            .take_while(|field| field.get(0).unwrap().start() < boundary)
            .find(|field| {
                field[0].contains(['\n', '\r'])
                    && serde_json::from_str::<String>(&field[1])
                        .map_or(true, |name| is_secret_name(&name))
            })
            .map_or(boundary, |field| field.get(0).unwrap().start());
        let prefix = &prefix[..boundary];
        let line = prefix.rfind('\n').map_or(0, |i| i + 1);
        let end = prefix[line..]
            .find(['"', '\'', '=', '?', '&', '@', '\\'])
            .map_or(prefix.len(), |i| line + i);
        let candidate = &prefix[..end];
        let cut = candidate
            .rfind(char::is_whitespace)
            .map(|i| i + candidate[i..].chars().next().unwrap().len_utf8())
            .unwrap_or(0);
        // Keep an unfinished credential label only at the split boundary.
        // A completed phrase such as "keyboard shortcuts" can stream normally.
        let trimmed = candidate[..cut].trim_end();
        let word = trimmed.rsplit(char::is_whitespace).next().unwrap_or("");
        let lower = word.to_ascii_lowercase();
        if [
            "bearer",
            "basic",
            "authorization",
            "cookie",
            "token",
            "secret",
            "password",
            "credential",
            "credentials",
            "passwd",
            "passphrase",
            "key",
        ]
        .iter()
        .any(|label| lower.trim_end_matches(':').ends_with(label))
        {
            trimmed.len() - word.len()
        } else {
            cut
        }
    }
}

fn common_head(a: &str, b: &str) -> usize {
    a.floor_char_boundary(a.bytes().zip(b.bytes()).take_while(|(a, b)| a == b).count())
}

fn plain_complete(raw: &str) -> bool {
    if raw.is_empty()
        || raw.len() > 512
        || !raw.bytes().all(|b| b.is_ascii_alphabetic() || b == b' ')
    {
        return false;
    }
    let lower = raw.to_ascii_lowercase();
    if lower.contains("bearer") || lower.contains("basic") {
        return false;
    }
    let last = lower.trim_end().rsplit(' ').next().unwrap_or_default();
    const PREFIXES: &[&str] = &[
        "bearer",
        "basic",
        "authorization",
        "cookie",
        "token",
        "secret",
        "password",
        "access",
        "refresh",
        "id",
        "apikey",
        "ocx",
        "ocxrw",
        "github",
        "ghp",
        "gho",
        "ghu",
        "ghs",
        "ghr",
        "xai",
        "sk",
        "eyj",
        "aiza",
        "ya",
        "xox",
        "xapp",
        "akia",
        "asia",
        "lin",
        "hf",
        "gsk",
        "npm",
        "ops",
        "goat",
        "whpub",
        "pplx",
        "pypi",
        "otpauth",
        "a",
        "glpat",
        "gldt",
        "glrt",
        "glcbt",
        "gloas",
        "glptt",
        "stripe",
        "rk",
    ];
    const ASSIGNMENT_SUFFIXES: &[&str] = &[
        "token",
        "apikey",
        "secretkey",
        "secret",
        "password",
        "passwd",
        "passphrase",
        "credential",
        "credentials",
        "privatekey",
        "accesskey",
        "signingkey",
        "authkey",
    ];
    !ASSIGNMENT_SUFFIXES
        .iter()
        .any(|name| (1..=name.len()).any(|n| last.ends_with(&name[..n])))
        && !PREFIXES
            .iter()
            .any(|p| p.starts_with(last) || last.starts_with(p))
        && !["o", "oc", "ocx", "ocxr", "ocxrw"]
            .iter()
            .any(|p| last.ends_with(p))
}

struct Span {
    channel: usize,
    len: usize,
}

#[derive(Default)]
pub(super) struct Output {
    channels: [Channel; 2],
    order: VecDeque<Span>,
    pub(super) saw_content: bool,
}

impl Output {
    pub(super) fn push(&mut self, event: TurnEvent) -> Vec<TurnEvent> {
        let (channel, text) = match event {
            TurnEvent::TextDelta(t) => (0, t),
            TurnEvent::ThinkingDelta(t) => (1, t),
            other => return vec![other],
        };
        if text.is_empty() {
            return Vec::new();
        }
        self.saw_content = true;
        self.channels[channel].pending.push_str(&text);
        if let Some(last) = self.order.back_mut()
            && last.channel == channel
        {
            last.len += text.len();
        } else {
            self.order.push_back(Span {
                channel,
                len: text.len(),
            });
        }
        self.drain()
    }

    fn event(channel: usize, text: String) -> TurnEvent {
        if channel == 0 {
            TurnEvent::TextDelta(text)
        } else {
            TurnEvent::ThinkingDelta(text)
        }
    }

    fn drain(&mut self) -> Vec<TurnEvent> {
        let mut events = Vec::new();
        let mut ready = [0; 2];
        let mut offsets = [0; 2];
        for (i, channel) in self.channels.iter_mut().enumerate() {
            ready[i] = channel.ready();
        }
        while let Some(span) = self.order.front_mut() {
            let i = span.channel;
            let n = span.len.min(ready[i]);
            if n == 0 {
                break;
            }
            let begin = offsets[i];
            let end = begin + n;
            events.push(Self::event(i, self.channels[i].pending[begin..end].into()));
            offsets[i] = end;
            ready[i] -= n;
            span.len -= n;
            if span.len == 0 {
                self.order.pop_front();
            }
        }
        for (i, n) in offsets.into_iter().enumerate() {
            if n > 0 {
                self.channels[i].consume(n);
            }
        }
        events
    }

    pub(super) fn finish(&mut self) -> Vec<TurnEvent> {
        let mut channels = self.channels.each_ref().map(MaskedChannel::new);
        let mut events = Vec::new();
        for span in self.order.drain(..) {
            let text = channels[span.channel].take(span.len);
            if !text.is_empty() {
                events.push(Self::event(span.channel, text.to_owned()));
            }
        }
        events
    }
}

// Emit only bytes from the whole-channel redaction. Align the unchanged
// runs between markers to their input spans so a second mask cannot pull
// intervening text ahead of a thinking event.
struct MaskedChannel<'a> {
    raw: &'a str,
    safe: String,
    source: usize,
    target: usize,
    end: usize,
}

impl<'a> MaskedChannel<'a> {
    fn new(channel: &'a Channel) -> Self {
        Self {
            raw: &channel.pending,
            safe: channel.masked(),
            source: 0,
            target: 0,
            end: 0,
        }
    }

    fn take(&mut self, len: usize) -> &str {
        let start = self.target;
        self.end += len;
        if self.end == self.raw.len() {
            self.target = self.safe.len();
        }
        while self.source < self.end && self.target < self.safe.len() {
            let rest = &self.safe[self.target..];
            let n = common_head(&self.raw[self.source..self.end], rest);
            if n > 0 {
                self.source += n;
                self.target += n;
                continue;
            }
            let Some(marker) = rest.find(replacement()) else {
                self.target = self.safe.len();
                break;
            };
            let quoted_number = marker == 1
                && rest.starts_with('"')
                && rest[marker + replacement().len()..].starts_with('"')
                && self.raw[self.source..].starts_with(|c: char| c.is_ascii_digit() || c == '-');
            self.target += marker + replacement().len();
            if quoted_number {
                self.target += 1;
                self.source += self.raw[self.source..]
                    .bytes()
                    .take_while(|b| {
                        b.is_ascii_digit() || matches!(b, b'e' | b'E' | b'-' | b'+' | b'.')
                    })
                    .count();
                continue;
            }
            let tail = &self.safe[self.target..];
            if let Some((literal, _)) = tail.split_once(replacement()) {
                if literal.is_empty() {
                    continue;
                }
                if let Some(skip) = self.raw[self.source..].find(literal) {
                    self.source += skip;
                    continue;
                }
            }
            let suffix = self.raw[self.source..]
                .bytes()
                .rev()
                .zip(tail.bytes().rev())
                .take_while(|(a, b)| a == b)
                .count();
            self.source = self.raw.ceil_char_boundary(self.raw.len() - suffix);
            self.target = self.safe.ceil_char_boundary(self.safe.len() - suffix);
        }
        &self.safe[start..self.target]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_interleaved_safe_chunks_and_split_token_order() {
        let mut output = Output::default();
        let mut emitted = Vec::new();
        for event in [
            TurnEvent::ThinkingDelta("one: ".into()),
            TurnEvent::TextDelta("two: ".into()),
            TurnEvent::ThinkingDelta("three.".into()),
            TurnEvent::TextDelta("four.".into()),
        ] {
            emitted.extend(output.push(event));
        }
        emitted.extend(output.finish());
        assert_eq!(
            emitted,
            [
                TurnEvent::ThinkingDelta("one: ".into()),
                TurnEvent::TextDelta("two: ".into()),
                TurnEvent::ThinkingDelta("three.".into()),
                TurnEvent::TextDelta("four.".into()),
            ]
        );
    }

    #[test]
    fn separate_masks_leave_interleaved_thinking_between_their_source_spans() {
        let mut output = Output::default();
        let mut emitted = Vec::new();
        for event in [
            TurnEvent::TextDelta("access_token=QQQ".into()),
            TurnEvent::ThinkingDelta("between".into()),
            TurnEvent::TextDelta(" done; refresh_token=RRR".into()),
            TurnEvent::ThinkingDelta("later".into()),
            TurnEvent::TextDelta(" tail".into()),
        ] {
            emitted.extend(output.push(event));
        }
        emitted.extend(output.finish());
        assert_eq!(
            emitted,
            [
                TurnEvent::TextDelta(redact("access_token=QQQ")),
                TurnEvent::ThinkingDelta("between".into()),
                TurnEvent::TextDelta(redact(" done; refresh_token=RRR")),
                TurnEvent::ThinkingDelta("later".into()),
                TurnEvent::TextDelta(" tail".into()),
            ]
        );
    }

    #[test]
    fn inserted_json_quotes_stay_with_their_masked_field() {
        let mut output = Output::default();
        let first = r#"{"otp":123456}"#;
        let second = r#" next {"cvv":234}"#;
        let mut emitted = output.push(TurnEvent::TextDelta(first.into()));
        emitted.extend(output.push(TurnEvent::ThinkingDelta("between".into())));
        emitted.extend(output.push(TurnEvent::TextDelta(second.into())));
        emitted.extend(output.finish());
        assert_eq!(
            emitted,
            [
                TurnEvent::TextDelta(redact(first)),
                TurnEvent::ThinkingDelta("between".into()),
                TurnEvent::TextDelta(redact(second)),
            ]
        );
    }

    #[test]
    fn multiline_fields_keep_the_label_until_the_value_is_masked() {
        for value in ["fixture-value".to_owned(), "word ".repeat(1500)] {
            let before = "ordinary output.\n".repeat(200);
            let field = format!("{{\"password\":\n\"{value}\"}}\n");
            let after = "ordinary suffix.\n".repeat(200);
            let full = format!("{before}{field}{after}");
            let mut output = Output::default();
            let split = before.len() + field.len() - 3;
            let mut events = output.push(TurnEvent::TextDelta(full[..split].into()));
            events.extend(output.push(TurnEvent::TextDelta(full[split..].into())));
            events.extend(output.finish());
            let actual = events
                .into_iter()
                .map(|event| match event {
                    TurnEvent::TextDelta(text) => text,
                    _ => panic!("unexpected channel"),
                })
                .collect::<String>();
            assert_eq!(actual, redact(&full));
        }
    }

    #[test]
    fn complete_quoted_lines_stream_before_the_end() {
        let mut output = Output::default();
        let code = "{\"title\":\n\"ok\"}\nprint(\"hello\")\n".repeat(400);
        let mut events = Vec::new();
        for _ in 0..3 {
            let next = output.push(TurnEvent::TextDelta(code.clone()));
            assert!(!next.is_empty());
            events.extend(next);
        }
        events.extend(output.finish());
        assert_eq!(
            events
                .into_iter()
                .map(|event| match event {
                    TurnEvent::TextDelta(text) => text,
                    _ => panic!("unexpected channel"),
                })
                .collect::<String>(),
            code.repeat(3)
        );
    }

    #[test]
    fn markdown_does_not_hold_back_later_output_until_the_turn_ends() {
        let mut output = Output::default();
        let list = "Keyboard shortcuts\n- **Overview**: this is ordinary text.\n".repeat(128);
        let mut events = output.push(TurnEvent::TextDelta(list.clone()));
        assert!(!events.is_empty());
        events.extend(output.push(TurnEvent::TextDelta("Bearer ".into())));
        events.extend(output.push(TurnEvent::TextDelta("Q".repeat(43))));
        events.extend(output.finish());
        let text = events
            .into_iter()
            .map(|event| match event {
                TurnEvent::TextDelta(value) => value,
                _ => panic!("unexpected channel"),
            })
            .collect::<String>();
        assert_eq!(text, redact(&format!("{list}Bearer {}", "Q".repeat(43))));
    }

    #[test]
    fn masks_every_split_including_provider_and_local_tokens() {
        let fixture = "Q".repeat(43);
        for value in [
            format!("Bearer {fixture}"),
            format!("postgres://user:{fixture}@db.example/test"),
            format!("ocxrw_{fixture}"),
            format!("ocx_session_{fixture}"),
            format!("access_token: {fixture}"),
            format!("sk-{fixture}"),
            format!("passphrase={fixture}"),
            format!("clientCredentials={fixture}"),
            format!("signingKey={fixture}"),
            format!("passwd={fixture}"),
        ] {
            for channel in 0..2 {
                for split in 1..value.len() {
                    let mut output = Output::default();
                    let mut events = output.push(Output::event(channel, value[..split].into()));
                    events.extend(output.push(Output::event(1 - channel, "other channel".into())));
                    events.extend(output.push(Output::event(channel, value[split..].into())));
                    events.extend(output.finish());
                    let text = events
                        .iter()
                        .filter_map(|ev| match ev {
                            TurnEvent::TextDelta(t) if channel == 0 => Some(t.as_str()),
                            TurnEvent::ThinkingDelta(t) if channel == 1 => Some(t.as_str()),
                            _ => None,
                        })
                        .collect::<String>();
                    assert_eq!(text, redact(&value), "split at {split}");
                    assert!(!text.contains("QQQQ"));
                }
            }
        }
    }

    #[test]
    fn long_quoted_unicode_and_registered_values_keep_surrounding_bytes() {
        let _guard =
            goat2_secret_redaction::register_live_secret("fixture-boundary-value").unwrap();
        let prefix = "멀티바이트 text ".repeat(12_000);
        let suffix = format!(r#"{{"description":"{}"}}"#, "文".repeat(60_000));
        let mut output = Output::default();
        let mut events = output.push(TurnEvent::TextDelta(format!("{prefix}fixture-boundary-")));
        assert!(!events.is_empty());
        events.extend(output.push(TurnEvent::TextDelta(format!("value{suffix}"))));
        events.extend(output.finish());
        let text = events
            .into_iter()
            .map(|e| match e {
                TurnEvent::TextDelta(t) => t,
                _ => panic!("wrong channel"),
            })
            .collect::<String>();
        assert_eq!(text, format!("{prefix}{}{suffix}", replacement()));
    }
}
