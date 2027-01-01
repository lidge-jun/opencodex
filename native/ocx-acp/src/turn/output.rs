use std::collections::VecDeque;
use std::sync::LazyLock;

use crate::protocol::TurnEvent;
use goat2_secret_redaction::{max_live_secret_len, redact_text, replacement};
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
    checked: usize,
}

impl Channel {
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
        let safe = redact(raw);
        let common = common_head(raw, &safe).min(limit);
        let prefix = &raw[..raw.floor_char_boundary(common)];
        // Markdown punctuation alone is not an open credential. Keep potentially
        // multiline assignments, quoted fields and PEM material until the final pass.
        let end = prefix
            .find(['"', '\'', '=', '?', '&', '@', '\\'])
            .unwrap_or(prefix.len())
            .min(prefix.find("-----BEGIN").unwrap_or(prefix.len()));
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
                let channel = &mut self.channels[i];
                channel.pending.drain(..n);
                channel.checked = 0;
            }
        }
        events
    }

    pub(super) fn finish(&mut self) -> Vec<TurnEvent> {
        let safe = self.channels.each_ref().map(|c| redact(&c.pending));
        let mut consumed = [0; 2];
        let mut offset = [0; 2];
        let mut events = Vec::new();
        for span in self.order.drain(..) {
            let i = span.channel;
            let len = span.len;
            let raw = &self.channels[i].pending;
            let start = offset[i];
            let end = start + len;
            offset[i] = end;
            let rest = &safe[i][consumed[i]..];
            if rest.is_empty() {
                continue;
            }
            let n = if end == raw.len() {
                rest.len()
            } else if rest.starts_with(&raw[start..end]) {
                len
            } else {
                // A replacement spanning several deltas is emitted once at its first delta.
                let suffix = raw[end..]
                    .bytes()
                    .rev()
                    .zip(rest.bytes().rev())
                    .take_while(|(a, b)| a == b)
                    .count();
                rest.ceil_char_boundary(rest.len() - suffix)
            };
            if n > 0 {
                let text = rest[..n].to_owned();
                consumed[i] += n;
                events.push(Self::event(i, text));
            }
        }
        events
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
