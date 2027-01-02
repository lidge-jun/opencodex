use std::borrow::Cow;
use std::fmt;

/// A JavaScript string preserving lone UTF-16 surrogates losslessly while keeping
/// valid UTF-8 on a zero-conversion fast path.
///
/// The inner representation is opaque so every `JsString` is canonical by construction:
/// `Wtf16` always contains at least one unpaired surrogate code unit, ensuring `Utf8` and
/// `Wtf16` never alias and derived `PartialEq`/`Eq`/`Hash` are exact.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct JsString(JsStringRepr);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum JsStringRepr {
    Utf8(String),
    Wtf16(Vec<u16>),
}

impl JsString {
    pub fn from_utf16(units: Vec<u16>) -> Self {
        if let Some(text) = try_decode_strict_utf16(&units) {
            Self(JsStringRepr::Utf8(text))
        } else {
            Self(JsStringRepr::Wtf16(units))
        }
    }

    pub(crate) fn from_utf8(text: String) -> Self {
        Self(JsStringRepr::Utf8(text))
    }

    /// Caller guarantees `units` contains at least one unpaired surrogate code unit.
    pub(crate) fn from_wtf16_non_utf8(units: Vec<u16>) -> Self {
        debug_assert!(try_decode_strict_utf16(&units).is_none());
        Self(JsStringRepr::Wtf16(units))
    }

    pub fn as_str(&self) -> Option<&str> {
        match &self.0 {
            JsStringRepr::Utf8(text) => Some(text.as_str()),
            JsStringRepr::Wtf16(_) => None,
        }
    }

    pub fn as_utf16(&self) -> Option<&[u16]> {
        match &self.0 {
            JsStringRepr::Utf8(_) => None,
            JsStringRepr::Wtf16(units) => Some(units.as_slice()),
        }
    }

    pub fn is_empty(&self) -> bool {
        match &self.0 {
            JsStringRepr::Utf8(text) => text.is_empty(),
            JsStringRepr::Wtf16(units) => units.is_empty(),
        }
    }

    pub fn has_lone_surrogate(&self) -> bool {
        matches!(self.0, JsStringRepr::Wtf16(_))
    }

    pub fn utf16_len(&self) -> usize {
        match &self.0 {
            JsStringRepr::Utf8(text) => text.encode_utf16().count(),
            JsStringRepr::Wtf16(units) => units.len(),
        }
    }

    pub fn to_utf16(&self) -> Vec<u16> {
        match &self.0 {
            JsStringRepr::Utf8(text) => text.encode_utf16().collect(),
            JsStringRepr::Wtf16(units) => units.clone(),
        }
    }

    pub fn to_string_lossy(&self) -> Cow<'_, str> {
        match &self.0 {
            JsStringRepr::Utf8(text) => Cow::Borrowed(text.as_str()),
            JsStringRepr::Wtf16(units) => Cow::Owned(String::from_utf16_lossy(units)),
        }
    }

    pub(crate) fn array_index(&self) -> Option<u32> {
        parse_array_index(self.as_str()?)
    }
}

impl From<String> for JsString {
    fn from(value: String) -> Self {
        Self(JsStringRepr::Utf8(value))
    }
}

impl From<&str> for JsString {
    fn from(value: &str) -> Self {
        Self(JsStringRepr::Utf8(value.to_owned()))
    }
}

impl From<&JsString> for JsString {
    fn from(value: &JsString) -> Self {
        value.clone()
    }
}

impl PartialEq<str> for JsString {
    fn eq(&self, other: &str) -> bool {
        match &self.0 {
            JsStringRepr::Utf8(text) => text == other,
            JsStringRepr::Wtf16(_) => false,
        }
    }
}

impl PartialEq<&str> for JsString {
    fn eq(&self, other: &&str) -> bool {
        self == *other
    }
}

impl fmt::Display for JsString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_string_lossy())
    }
}

/// ECMA-262 array index classifier: canonical base-10 integer in `0..=u32::MAX - 1`.
pub(crate) fn parse_array_index(key: &str) -> Option<u32> {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 10 {
        return None;
    }
    if bytes == b"0" {
        return Some(0);
    }
    if bytes[0] == b'0' || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let mut value: u64 = 0;
    for &b in bytes {
        value = value * 10 + u64::from(b - b'0');
    }
    if value < u64::from(u32::MAX) {
        Some(value as u32)
    } else {
        None
    }
}

pub(crate) fn is_high_surrogate(unit: u16) -> bool {
    (0xD800..=0xDBFF).contains(&unit)
}

pub(crate) fn is_low_surrogate(unit: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&unit)
}

pub(crate) fn combine_surrogates(high: u16, low: u16) -> char {
    let scalar = 0x10000 + ((u32::from(high) - 0xD800) << 10) + (u32::from(low) - 0xDC00);
    char::from_u32(scalar).expect("valid UTF-16 surrogate pair maps to Unicode scalar")
}

fn try_decode_strict_utf16(units: &[u16]) -> Option<String> {
    let mut out = String::with_capacity(units.len());
    let mut i = 0;
    while i < units.len() {
        let u = units[i];
        if is_high_surrogate(u) {
            let next = *units.get(i + 1)?;
            if !is_low_surrogate(next) {
                return None;
            }
            out.push(combine_surrogates(u, next));
            i += 2;
        } else if is_low_surrogate(u) {
            return None;
        } else {
            out.push(char::from_u32(u32::from(u))?);
            i += 1;
        }
    }
    Some(out)
}

/// ECMA-262 25.5.2.2 `QuoteJSONString`.
pub(crate) fn write_json_string(value: &JsString, out: &mut String) {
    out.push('"');
    match &value.0 {
        JsStringRepr::Utf8(text) => write_escaped_utf8(text, out),
        JsStringRepr::Wtf16(units) => write_escaped_wtf16(units, out),
    }
    out.push('"');
}

pub(crate) fn write_escaped_utf8(text: &str, out: &mut String) {
    let bytes = text.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b < 0x20 || b == b'"' || b == b'\\' {
            if start < i {
                out.push_str(&text[start..i]);
            }
            write_escaped_ascii_byte(b, out);
            start = i + 1;
        }
        i += 1;
    }
    if start < bytes.len() {
        out.push_str(&text[start..]);
    }
}

fn write_escaped_wtf16(units: &[u16], out: &mut String) {
    let mut i = 0;
    while i < units.len() {
        let u = units[i];
        if is_high_surrogate(u) {
            if let Some(&next) = units.get(i + 1)
                && is_low_surrogate(next)
            {
                out.push(combine_surrogates(u, next));
                i += 2;
                continue;
            }
            write_u16_hex_escape(u, out);
            i += 1;
        } else if is_low_surrogate(u) {
            write_u16_hex_escape(u, out);
            i += 1;
        } else if u < 0x20 || u == u16::from(b'"') || u == u16::from(b'\\') {
            write_escaped_ascii_byte(u as u8, out);
            i += 1;
        } else if let Some(ch) = char::from_u32(u32::from(u)) {
            out.push(ch);
            i += 1;
        } else {
            write_u16_hex_escape(u, out);
            i += 1;
        }
    }
}

fn write_escaped_ascii_byte(b: u8, out: &mut String) {
    match b {
        b'"' => out.push_str("\\\""),
        b'\\' => out.push_str("\\\\"),
        0x08 => out.push_str("\\b"),
        0x0C => out.push_str("\\f"),
        b'\n' => out.push_str("\\n"),
        b'\r' => out.push_str("\\r"),
        b'\t' => out.push_str("\\t"),
        other => write_u16_hex_escape(u16::from(other), out),
    }
}

fn write_u16_hex_escape(unit: u16, out: &mut String) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let buf = [
        b'\\',
        b'u',
        HEX[((unit >> 12) & 0xF) as usize],
        HEX[((unit >> 8) & 0xF) as usize],
        HEX[((unit >> 4) & 0xF) as usize],
        HEX[(unit & 0xF) as usize],
    ];
    if let Ok(escaped) = std::str::from_utf8(&buf) {
        out.push_str(escaped);
    }
}
