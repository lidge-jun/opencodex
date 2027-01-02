use std::fmt;

use crate::edit_plan::EditError;
use crate::json_doc::JsString;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PointerSegment {
    Key(JsString),
    Index(usize),
    /// RFC 6901 untyped token: resolves as an object key on objects or canonical array index on arrays.
    Token(JsString),
}

impl From<&str> for PointerSegment {
    fn from(value: &str) -> Self {
        Self::Key(JsString::from(value))
    }
}

impl From<String> for PointerSegment {
    fn from(value: String) -> Self {
        Self::Key(JsString::from(value))
    }
}

impl From<JsString> for PointerSegment {
    fn from(value: JsString) -> Self {
        Self::Key(value)
    }
}

impl From<usize> for PointerSegment {
    fn from(value: usize) -> Self {
        Self::Index(value)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct Pointer(Vec<PointerSegment>);

impl Pointer {
    pub fn root() -> Self {
        Self(Vec::new())
    }

    pub fn from_segments(segments: impl IntoIterator<Item = PointerSegment>) -> Self {
        Self(segments.into_iter().collect())
    }

    pub fn from_keys(keys: &[&str]) -> Self {
        Self(
            keys.iter()
                .map(|k| PointerSegment::Key(JsString::from(*k)))
                .collect(),
        )
    }

    pub fn from_rfc6901(input: &str) -> Result<Self, EditError> {
        if input.is_empty() {
            return Ok(Self::root());
        }
        let Some(rest) = input.strip_prefix('/') else {
            return Err(EditError::InvalidPointer {
                pointer: input.to_owned(),
            });
        };
        let mut segments = Vec::new();
        for token in rest.split('/') {
            let decoded = unescape_rfc6901_token(token, input)?;
            segments.push(PointerSegment::Token(JsString::from(decoded)));
        }
        Ok(Self(segments))
    }

    pub fn push_key(mut self, key: impl Into<JsString>) -> Self {
        self.0.push(PointerSegment::Key(key.into()));
        self
    }

    pub fn push_index(mut self, index: usize) -> Self {
        self.0.push(PointerSegment::Index(index));
        self
    }

    pub fn segments(&self) -> &[PointerSegment] {
        &self.0
    }

    pub fn is_root(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Display for Pointer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for segment in &self.0 {
            f.write_str("/")?;
            match segment {
                PointerSegment::Key(key) | PointerSegment::Token(key) => {
                    for ch in key.to_string_lossy().chars() {
                        match ch {
                            '~' => f.write_str("~0")?,
                            '/' => f.write_str("~1")?,
                            other => write!(f, "{other}")?,
                        }
                    }
                }
                PointerSegment::Index(idx) => write!(f, "{idx}")?,
            }
        }
        Ok(())
    }
}

fn unescape_rfc6901_token(token: &str, full_input: &str) -> Result<String, EditError> {
    if !token.contains('~') {
        return Ok(token.to_owned());
    }
    let mut out = String::with_capacity(token.len());
    let mut chars = token.chars();
    while let Some(ch) = chars.next() {
        if ch != '~' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('0') => out.push('~'),
            Some('1') => out.push('/'),
            _ => {
                return Err(EditError::InvalidPointer {
                    pointer: full_input.to_owned(),
                });
            }
        }
    }
    Ok(out)
}

/// RFC 6901 canonical array index: `"0"` or `[1-9][0-9]*` fitting in `usize`.
pub(crate) fn parse_rfc6901_array_index(token: &JsString) -> Option<usize> {
    let text = token.as_str()?;
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    if bytes == b"0" {
        return Some(0);
    }
    if bytes[0] == b'0' || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    text.parse::<usize>().ok()
}
