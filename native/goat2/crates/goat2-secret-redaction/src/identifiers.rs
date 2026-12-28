//! Pseudonyms for identifiers that name a person, a device or a network in text that leaves the machine: problem reports,
//! support bundles and the mobile diagnostics export.
//!
//! These are not credentials, so [crate::redact_text] keeps them: the local log needs them. An export replaces each one by a
//! numbered marker ("[DEVICE_1]", "[IP_2]"). The same value has the same marker within one export, so a reader can still follow
//! one phone or one chat through a report, and the number says nothing about the value.
//!
//! Three things find an identifier: its shape (addresses, UDIDs, Slack and Telegram ids), the name in front of it ("chat_id=",
//! a JSON key), and an earlier find of the same value. The last one also catches the short forms people write of a long id.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde_json::Value;

/// What an identifier names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum IdentifierKind {
    Device,
    Ip,
    Mac,
    Chat,
    Person,
}

impl IdentifierKind {
    const fn marker(self) -> &'static str {
        match self {
            Self::Device => "DEVICE",
            Self::Ip => "IP",
            Self::Mac => "MAC",
            Self::Chat => "CHAT",
            Self::Person => "PERSON",
        }
    }
}

/// Shortest value that is looked for again where nothing announces it. A shorter one could be any word or count.
const MIN_KNOWN: usize = 5;
/// The same for the name of a person or chat, which a field called an id.
const MIN_NAME: usize = 3;
/// Values of such fields that are words of the report itself and name nobody.
const COMMON_NAMES: &[&str] = &[
    "admin", "agent", "app", "bot", "discord", "error", "general", "goat", "group", "guest",
    "host", "imessage", "main", "nightly", "owner", "person", "phone", "root", "self", "signal",
    "slack", "stable", "system", "telegram", "test", "user", "web", "whatsapp",
];
/// Shortest start or end of a device id that counts as its short form, and the same next to an ellipsis.
const MIN_SHORT: usize = 6;
const MIN_ELIDED: usize = 4;
/// Most device ids whose short forms are looked for. A report names a handful.
const MAX_SHORTENED: usize = 64;
/// Most groups looked at in one run of colons, so a hostile run costs no more than its length.
const MAX_GROUPS: usize = 24;

fn regex(pattern: &str) -> Regex {
    match Regex::new(pattern) {
        Ok(regex) => regex,
        Err(err) => panic!("an identifier pattern does not compile: {err}"),
    }
}

macro_rules! pattern {
    ($name:ident, $pattern:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| regex($pattern));
    };
}

// A name, a separator and a value: "chat_id: -100123", "udid=\"0000\"", "deviceId\":\"x\"".
#[rustfmt::skip]
pattern!(LABELLED, r#"([A-Za-z][A-Za-z0-9_-]{1,40})(\\?["']?[ \t]{0,4}(?:=|:)[ \t]{0,4}(?:Some\()?\\?["']?)([^\s"'\\,;()\[\]{}<>]+)"#);
// The same without a separator, for a value that is a number: "chat 123456789".
pattern!(
    COUNTED,
    r"(?i)\b(chat|person|user|sender|channel|telegram|discord)( )(-?[0-9]{5,20})"
);
// A chat address of a messenger: a phone number or group id at one of its servers.
pattern!(
    JID,
    r"(?i)[0-9]{5,}(?:[-:.][0-9]+)*@(?:s\.whatsapp\.net|c\.us|g\.us|lid|broadcast|newsletter)"
);
pattern!(
    UDID,
    r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}|[0-9A-Fa-f]{40}|bridge-[0-9A-Fa-f]{16}"
);
// Apple tools write simulator ids in capitals. The ids of this app are lowercase.
pattern!(
    UUID,
    r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}"
);
pattern!(
    MAC,
    r"[0-9A-Fa-f]{1,2}(?::[0-9A-Fa-f]{1,2}){5}|[0-9A-Fa-f]{2}(?:-[0-9A-Fa-f]{2}){5}|[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}|[0-9A-Fa-f]{12}"
);
pattern!(
    IPV6,
    r"([0-9A-Fa-f]*:[0-9A-Fa-f]*:[0-9A-Fa-f:.]*)(%[A-Za-z0-9_.~-]+)?"
);
pattern!(IPV4, r"[0-9]{1,3}(?:\.[0-9]{1,3}){3}");
// Slack ids, Telegram supergroups and the 17 to 20 digit ids of Discord.
pattern!(CHAT, r"[CDGTUW][A-Z0-9]{8,11}|-100[0-9]{9,11}|[0-9]{17,20}");
pattern!(PHONE, r"\+[1-9][0-9]{7,14}");
pattern!(
    SHORT,
    r"(…|\.\.\.)?([0-9A-Za-z]+(?:[-_][0-9A-Za-z]+)*)(…|\.\.\.)?"
);

/// The kind of value a field of this name holds. True when the name alone decides; else the value has to look like an id.
fn named(name: &str) -> Option<(IdentifierKind, bool)> {
    let plain: String = name
        .chars()
        .filter(|c| !matches!(c, '_' | '-'))
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let certain = |kind| Some((kind, true));
    let maybe = |kind| Some((kind, false));
    match plain.as_str() {
        "deviceid" | "deviceserial" | "serial" | "serialnumber" | "ecid" | "imei"
        | "hardwareuuid" => certain(IdentifierKind::Device),
        "device" | "phone" | "simulator" => maybe(IdentifierKind::Device),
        "mac" | "macaddr" | "macaddress" | "bssid" | "hwaddr" => maybe(IdentifierKind::Mac),
        "chatid" | "channelid" | "conversationid" | "guildid" | "teamid" | "roomid" | "groupid"
        | "topicid" | "jid" => certain(IdentifierKind::Chat),
        "chat" | "channel" | "conversation" | "telegram" | "tg" | "discord" | "slack"
        | "whatsapp" | "signal" => maybe(IdentifierKind::Chat),
        "personid" | "userid" | "senderid" | "memberid" | "authorid" | "contactid"
        | "phonenumber" => certain(IdentifierKind::Person),
        "person" | "user" | "sender" => maybe(IdentifierKind::Person),
        other if other.ends_with("udid") => certain(IdentifierKind::Device),
        other if other.ends_with("userid") => certain(IdentifierKind::Person),
        other if other.ends_with("chatid") || other.ends_with("channelid") => {
            certain(IdentifierKind::Chat)
        }
        _ => None,
    }
}

/// Words a field holds when it names nothing.
fn is_no_value(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "null"
            | "none"
            // The name before the brackets in "chat_id: Some(..)".
            | "some"
            | "nil"
            | "unknown"
            | "true"
            | "false"
            | "local"
            | "auto"
            | "default"
            | "missing"
            | "invalid"
            | "is"
            | "was"
            | "not"
            | "and"
            | "or"
            | "must"
            | "required"
            | "empty"
    )
}

fn looks_like_id(kind: IdentifierKind, value: &str) -> bool {
    let digits = value.bytes().filter(u8::is_ascii_digit).count();
    match kind {
        IdentifierKind::Device => {
            value.len() >= 8 && digits >= 3 && !value.starts_with("emulator-")
        }
        IdentifierKind::Mac => {
            let hex = value.bytes().filter(u8::is_ascii_hexdigit).count();
            hex == 12
                && value
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() || matches!(b, b':' | b'-' | b'.'))
        }
        _ => digits >= 5,
    }
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Whether a value may begin here: after no letter or digit, or after an escaped line break of a quoted text.
fn begins(before: &str) -> bool {
    let mut back = before.chars().rev();
    match back.next() {
        Some('n' | 'r' | 't') => back.next() == Some('\\'),
        Some(c) => !is_word(c),
        None => true,
    }
}

fn ends(after: &str) -> bool {
    !after.chars().next().is_some_and(is_word)
}

/// The word before a value, without the separator between them.
fn word_before(before: &str) -> String {
    let trimmed = before.trim_end_matches(|c: char| !c.is_ascii_alphanumeric());
    let start = trimmed
        .rfind(|c: char| !c.is_ascii_alphanumeric())
        .map_or(0, |at| at + 1);
    trimmed[start..].to_ascii_lowercase()
}

/// The IPv6 address in a run of hex digits and colons, as byte offsets into it. The run can start with the end of a word and
/// end with a port or the colon of a sentence. "expected" says that an address belongs here.
fn ipv6_in(run: &str, expected: bool) -> Option<(usize, usize)> {
    let read = |start: usize, end: usize| {
        let text = run.get(start..end)?;
        // Paths in code ("a::b") are valid addresses too. They have no single colon and seldom a digit.
        let single = text.replace("::", "").contains(':');
        let real = expected || single || text.bytes().any(|b| b.is_ascii_digit());
        (real && text.parse::<Ipv6Addr>().is_ok()).then_some((start, end))
    };
    let colons: Vec<usize> = run
        .bytes()
        .enumerate()
        .filter(|(_, b)| *b == b':')
        .map(|(at, _)| at)
        .take(MAX_GROUPS)
        .collect();
    let trimmed = run.trim_end_matches('.').len();
    let mut finishes = vec![trimmed];
    finishes.extend(colons.iter().rev().copied().filter(|at| *at < trimmed));
    if !run.contains("::") {
        // Eight groups and nothing else, but for a port or a last colon. A longer run is a fingerprint.
        let last = finishes.get(1).copied()?;
        return read(0, trimmed).or_else(|| (colons.len() == 8).then(|| read(0, last)).flatten());
    }
    let starts = std::iter::once(0).chain(colons.iter().map(|at| at + 1));
    for start in starts.chain(colons.iter().copied()) {
        for end in finishes.iter().filter(|end| **end > start) {
            if let Some(found) = read(start, *end) {
                return Some(found);
            }
        }
    }
    None
}

fn names_this_machine(ip: Ipv6Addr) -> bool {
    ip.is_loopback()
        || ip.is_unspecified()
        || ip
            .to_ipv4_mapped()
            .is_some_and(|v4| v4.is_loopback() || v4.is_unspecified())
}

/// The markers of one export.
#[derive(Debug, Default)]
pub struct Pseudonyms {
    numbers: BTreeMap<(IdentifierKind, String), usize>,
    /// The last number given out for each kind.
    last: BTreeMap<IdentifierKind, usize>,
    /// Values that are replaced wherever they show up, and what they are.
    known: BTreeMap<String, IdentifierKind>,
    /// Device ids without their dashes, for their short forms.
    devices: Vec<String>,
    replaced: usize,
}

impl Pseudonyms {
    pub fn new() -> Self {
        Self::default()
    }

    /// How many values were replaced so far.
    pub fn replaced(&self) -> usize {
        self.replaced
    }

    /// Reads a text that belongs to the export before anything is written, so that a value or its short form is also found
    /// where it comes before the place that explains it.
    pub fn learn(&mut self, text: &str) {
        let replaced = self.replaced;
        self.scrub(text);
        self.replaced = replaced;
    }

    /// [Self::learn] for a JSON value.
    pub fn learn_json(&mut self, value: &Value) {
        match value {
            Value::String(text) => self.learn(text),
            Value::Array(items) => items.iter().for_each(|item| self.learn_json(item)),
            Value::Object(map) => {
                for (key, value) in map {
                    let replaced = self.replaced;
                    if self.scrub_field(key, value).is_none() {
                        self.learn_json(value);
                    }
                    self.replaced = replaced;
                }
            }
            _ => {}
        }
    }

    fn marker(&mut self, kind: IdentifierKind, value: &str) -> String {
        let plain = value.to_ascii_lowercase();
        let name = matches!(kind, IdentifierKind::Chat | IdentifierKind::Person)
            && value.len() >= MIN_NAME
            && !COMMON_NAMES.contains(&plain.as_str());
        if name || value.len() >= MIN_KNOWN && value.bytes().any(|b| b.is_ascii_digit()) {
            self.known.entry(plain.clone()).or_insert(kind);
            let bare = plain.replace('-', "");
            if kind == IdentifierKind::Device
                && bare.len() >= 2 * MIN_SHORT
                && self.devices.len() < MAX_SHORTENED
                && !self.devices.contains(&bare)
            {
                self.devices.push(bare);
            }
        }
        // One device written with and without dashes, or one MAC address in three styles, is one thing.
        let key = match kind {
            IdentifierKind::Device => plain.replace('-', ""),
            IdentifierKind::Mac => plain.replace([':', '-', '.'], ""),
            _ => plain,
        };
        self.numbered(kind, key)
    }

    fn numbered(&mut self, kind: IdentifierKind, key: String) -> String {
        self.replaced += 1;
        let last = self.last.entry(kind).or_default();
        let number = *self.numbers.entry((kind, key)).or_insert_with(|| {
            *last += 1;
            *last
        });
        format!("[{}_{number}]", kind.marker())
    }

    /// The marker for the value of a JSON field, when the name of the field says that it is an identifier.
    pub fn scrub_field(&mut self, name: &str, value: &Value) -> Option<String> {
        let (kind, certain) = named(name)?;
        let text = match value {
            Value::String(text) => text.trim().to_owned(),
            Value::Number(number) => number.to_string(),
            _ => return None,
        };
        let is_id = if certain {
            !is_no_value(&text)
        } else {
            looks_like_id(kind, &text)
        };
        // A value with a marker in it, or with spaces, is a text and not one id.
        let single = !text.is_empty() && !text.contains(['[', ' ']);
        (is_id && single).then(|| self.marker(kind, &text))
    }

    /// Replaces every identifier in a JSON value, by the names of its fields and in its texts and keys.
    pub fn scrub_json(&mut self, value: Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.scrub(&text)),
            Value::Array(items) => Value::Array(
                items
                    .into_iter()
                    .map(|item| self.scrub_json(item))
                    .collect(),
            ),
            Value::Object(map) => Value::Object(
                map.into_iter()
                    .map(|(key, value)| {
                        let value = match self.scrub_field(&key, &value) {
                            Some(marker) => Value::String(marker),
                            None => self.scrub_json(value),
                        };
                        (self.scrub(&key), value)
                    })
                    .collect(),
            ),
            other => other,
        }
    }

    /// Replaces every identifier in "text". Doing it again changes nothing.
    pub fn scrub(&mut self, text: &str) -> String {
        let mut out = self.each(&LABELLED, text, |me, c, before, _| {
            let (kind, certain) = named(&c[1])?;
            let whole = &c[3];
            // "device: chat" of a sentence, "user:password@host", and the colon that ends a clause.
            let value = whole.trim_end_matches([':', '.', '!', '?']);
            let is_id = if certain {
                !is_no_value(value)
            } else {
                looks_like_id(kind, value)
            };
            if value.is_empty() || !is_id || !begins(before) || whole.contains("://") {
                return None;
            }
            let marker = me.marker(kind, value);
            Some(format!(
                "{}{}{marker}{}",
                &c[1],
                &c[2],
                &whole[value.len()..]
            ))
        });
        out = self.each(&COUNTED, &out, |me, c, _, after| {
            let (kind, _) = named(&c[1])?;
            ends(after).then(|| format!("{}{}{}", &c[1], &c[2], me.marker(kind, &c[3])))
        });
        out = self.shaped(&JID, IdentifierKind::Chat, &out, |_, _, _| true);
        out = self.shaped(&UDID, IdentifierKind::Device, &out, |_, before, after| {
            !before.ends_with('-') && !after.starts_with('-')
        });
        out = self.shaped(&UUID, IdentifierKind::Device, &out, |value, before, _| {
            let capital = value.bytes().any(|b| b.is_ascii_uppercase())
                && !value.bytes().any(|b| b.is_ascii_lowercase());
            let named = matches!(
                word_before(before).as_str(),
                "device" | "devices" | "simulator" | "sim" | "udid" | "iphone" | "ipad" | "phone"
            );
            !before.ends_with('-') && (capital || named)
        });
        out = self.shaped(&MAC, IdentifierKind::Mac, &out, is_mac);
        out = self.each(&IPV6, &out, |me, c, before, after| {
            let run = &c[1];
            let zone = c.get(2).map_or("", |zone| zone.as_str());
            let expected = before.ends_with(['[', '=', '/', '@']) || !zone.is_empty();
            let (start, end) = ipv6_in(run, expected)?;
            let (lead, tail) = (&run[..start], &run[end..]);
            let clean = (if lead.is_empty() {
                begins(before)
            } else {
                true
            }) && (!tail.is_empty() || !zone.is_empty() || ends(after));
            if !clean || run[start..end].parse().is_ok_and(names_this_machine) {
                return None;
            }
            let marker = me.numbered(IdentifierKind::Ip, run[start..end].to_ascii_lowercase());
            // The zone names a network interface of this machine and goes with the address.
            let zone = if tail.is_empty() { "" } else { zone };
            Some(format!("{lead}{marker}{tail}{zone}"))
        });
        // The brackets of an address belong to it, also where an error text cut the closing one off.
        for brackets in ["[[IP_", "[[MAC_"] {
            out = unwrap_brackets(&out, brackets);
        }
        out = self.shaped(&IPV4, IdentifierKind::Ip, &out, |value, before, after| {
            let next = after.as_bytes();
            let longer = next.first() == Some(&b'.') && next.get(1).is_some_and(u8::is_ascii_digit);
            // "v1.2.3.4" names a version.
            !longer
                && !before.ends_with('.')
                && value
                    .split('.')
                    .map(str::parse::<u8>)
                    .collect::<Result<Vec<_>, _>>()
                    .is_ok_and(|p| {
                        let ip = Ipv4Addr::new(p[0], p[1], p[2], p[3]);
                        !ip.is_loopback() && !ip.is_unspecified()
                    })
        });
        out = self.shaped(&CHAT, IdentifierKind::Chat, &out, |value, before, _| {
            let first = value.as_bytes()[0];
            let digits = value.bytes().filter(u8::is_ascii_digit).count();
            !before.ends_with(['-', '.', '/', '+', '='])
                && (!first.is_ascii_uppercase() || digits >= 2)
                || before.ends_with(['/', '=']) && first.is_ascii_uppercase() && digits >= 2
        });
        out = self.shaped(&PHONE, IdentifierKind::Person, &out, |_, _, _| true);
        self.known_again(&out)
    }

    /// Values that were found before, and the short forms of device ids.
    fn known_again(&mut self, text: &str) -> String {
        if self.known.is_empty() {
            return text.to_owned();
        }
        self.each(&SHORT, text, |me, c, before, after| {
            let value = &c[2];
            let lead = c.get(1).map_or("", |m| m.as_str());
            let tail = c.get(3).map_or("", |m| m.as_str());
            // Not the inside of a marker.
            if before.ends_with('[') && after.starts_with(']') {
                return None;
            }
            let plain = value.to_ascii_lowercase();
            let marker = if let Some(kind) = me.known.get(&plain).copied() {
                me.marker(kind, value)
            } else {
                let bare = plain.replace('-', "");
                let elided = !lead.is_empty() || !tail.is_empty();
                let least = if elided { MIN_ELIDED } else { MIN_SHORT };
                if bare.len() < least || !bare.bytes().any(|b| b.is_ascii_digit()) {
                    return None;
                }
                let whole = me
                    .devices
                    .iter()
                    .find(|id| id.starts_with(&bare) || id.ends_with(&bare))?
                    .clone();
                me.numbered(IdentifierKind::Device, whole)
            };
            Some(format!("{lead}{marker}{tail}"))
        })
    }

    fn shaped(
        &mut self,
        regex: &Regex,
        kind: IdentifierKind,
        text: &str,
        holds: impl Fn(&str, &str, &str) -> bool,
    ) -> String {
        self.each(regex, text, |me, c, before, after| {
            let value = &c[0];
            (begins(before) && ends(after) && holds(value, before, after))
                .then(|| me.marker(kind, value))
        })
    }

    /// Runs "replace" on each match with the text before and after it. None keeps the match.
    fn each(
        &mut self,
        regex: &Regex,
        text: &str,
        replace: impl Fn(&mut Self, &Captures<'_>, &str, &str) -> Option<String>,
    ) -> String {
        let mut out = String::with_capacity(text.len());
        let mut copied = 0;
        for found in regex.captures_iter(text) {
            let Some(whole) = found.get(0) else { continue };
            let (before, after) = (&text[..whole.start()], &text[whole.end()..]);
            if let Some(new) = replace(self, &found, before, after) {
                out.push_str(&text[copied..whole.start()]);
                out.push_str(&new);
                copied = whole.end();
            }
        }
        out.push_str(&text[copied..]);
        out
    }
}

/// "[[IP_1]]:443" and "[[IP_1]: refused" as "[IP_1]:443" and "[IP_1]: refused".
fn unwrap_brackets(text: &str, opening: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(opening) {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        let end = rest.find(']').map_or(rest.len(), |end| end + 1);
        out.push_str(&rest[..end]);
        rest = &rest[end..];
        rest = rest.strip_prefix(']').unwrap_or(rest);
    }
    out.push_str(rest);
    out
}

fn is_mac(value: &str, before: &str, after: &str) -> bool {
    // Part of a longer run: a fingerprint, an address or a time.
    if before.ends_with([':', '-'])
        || after.starts_with([':', '-']) && after[1..].starts_with(|c: char| c.is_ascii_hexdigit())
    {
        return false;
    }
    let hex: Vec<u8> = value.bytes().filter(u8::is_ascii_hexdigit).collect();
    if hex.iter().all(|b| *b == b'0') || hex.iter().all(|b| b.eq_ignore_ascii_case(&b'f')) {
        return false;
    }
    let mixed = hex.iter().any(u8::is_ascii_digit) && hex.iter().any(u8::is_ascii_alphabetic);
    if value.contains('.') {
        // Only letters is a MAC address too. Only digits is a number.
        return hex.iter().any(u8::is_ascii_alphabetic)
            && !before.ends_with('.')
            && !after.starts_with('.');
    }
    if value.contains([':', '-']) {
        return true;
    }
    // Twelve hex digits are also how commits and builds are written.
    let apart =
        |c: Option<char>| c.is_none_or(|c| !matches!(c, '-' | '.' | '/' | '+' | '=' | ':' | '@'));
    let revision = matches!(
        word_before(before).as_str(),
        "commit"
            | "sha"
            | "rev"
            | "revision"
            | "build"
            | "version"
            | "digest"
            | "hash"
            | "head"
            | "base"
            | "tree"
            | "blob"
    );
    mixed && !revision && apart(before.chars().next_back()) && ends(after)
}

/// Whether "text" still holds an identifier that an export has to replace.
pub fn has_identifiers(text: &str) -> bool {
    Pseudonyms::new().scrub(text) != text
}

#[cfg(test)]
#[path = "identifiers_tests.rs"]
mod tests;
