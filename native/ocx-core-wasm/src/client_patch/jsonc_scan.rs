//! Lexical scanner and syntax validator for JSON, JSONC, and JSON5 documents.

use std::collections::HashMap;

use super::{PatchError, PatchErrorCode};

pub const MAX_JSON_NESTING: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Span {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone)]
pub(super) struct JsonMember {
    pub key: String,
    pub key_start: usize,
    pub colon: usize,
    pub value: JsonNode,
    pub comma: Option<usize>,
}

#[derive(Debug, Clone)]
pub(super) struct JsonNode {
    pub start: usize,
    pub end: usize,
    pub members: Option<Vec<JsonMember>>,
}

pub(super) struct JsonSource<'a> {
    pub text: &'a str,
    pub root: JsonNode,
    pub comments: Vec<Span>,
}

pub(super) fn is_newline(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

pub(super) fn is_json5_space(ch: char) -> bool {
    matches!(
        ch,
        ' ' | '\t' | '\n' | '\r' | '\u{000B}' | '\u{000C}' | '\u{00A0}' | '\u{2028}' | '\u{2029}'
    ) || (ch > '\u{00A0}' && ch.is_whitespace() && ch != '\u{FEFF}')
}

pub(super) fn is_inline_space(ch: char) -> bool {
    is_json5_space(ch) && !is_newline(ch)
}

pub(super) fn char_at(text: &str, pos: usize) -> Option<char> {
    text.get(pos..)?.chars().next()
}

pub(super) fn prev_char_before(text: &str, pos: usize) -> Option<(usize, char)> {
    let ch = text.get(..pos)?.chars().next_back()?;
    Some((pos - ch.len_utf8(), ch))
}

pub(super) fn scan_json5(text: &str) -> Result<JsonSource<'_>, PatchError> {
    let mut scanner = Scanner::new(text);
    scanner.skip_trivia()?;
    let root = scanner.read_value()?;
    scanner.skip_trivia()?;
    if scanner.pos != text.len() {
        return Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "unexpected trailing characters after JSON document",
        ));
    }
    if root.members.is_none() {
        return Err(PatchError::new(
            PatchErrorCode::NonObjectRoot,
            "JSON root must be an object",
        ));
    }
    Ok(JsonSource {
        text,
        root,
        comments: scanner.comments,
    })
}

struct Scanner<'a> {
    text: &'a str,
    pos: usize,
    comments: Vec<Span>,
}

impl<'a> Scanner<'a> {
    fn new(text: &'a str) -> Self {
        let pos = if text.starts_with('\u{FEFF}') {
            '\u{FEFF}'.len_utf8()
        } else {
            0
        };
        Self {
            text,
            pos,
            comments: Vec::new(),
        }
    }

    fn peek(&self) -> Option<char> {
        char_at(self.text, self.pos)
    }

    fn starts_with(&self, needle: &str) -> bool {
        self.text[self.pos..].starts_with(needle)
    }

    fn skip_trivia(&mut self) -> Result<(), PatchError> {
        loop {
            while let Some(ch) = self.peek() {
                if is_json5_space(ch) {
                    self.pos += ch.len_utf8();
                } else {
                    break;
                }
            }
            if !self.starts_with("/") {
                return Ok(());
            }
            let start = self.pos;
            if self.starts_with("//") {
                self.pos += 2;
                while let Some(ch) = self.peek() {
                    if is_newline(ch) {
                        break;
                    }
                    self.pos += ch.len_utf8();
                }
            } else if self.starts_with("/*") {
                self.pos += 2;
                let Some(rel_close) = self.text[self.pos..].find("*/") else {
                    return Err(PatchError::new(
                        PatchErrorCode::InvalidSyntax,
                        "unterminated block comment in JSON document",
                    ));
                };
                self.pos += rel_close + 2;
            } else {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "unexpected '/' outside comment or string",
                ));
            }
            self.comments.push(Span {
                start,
                end: self.pos,
            });
        }
    }

    fn read_hex_u16(&mut self, digits: usize) -> Result<u16, PatchError> {
        let end = self.pos + digits;
        let Some(slice) = self.text.get(self.pos..end) else {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "truncated hex escape in string",
            ));
        };
        if !slice.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "invalid hex escape in string",
            ));
        }
        self.pos = end;
        u16::from_str_radix(slice, 16)
            .map_err(|_| PatchError::new(PatchErrorCode::InvalidSyntax, "invalid hex escape"))
    }

    fn read_unicode_escape(&mut self) -> Result<char, PatchError> {
        let unit = self.read_hex_u16(4)?;
        if (0xD800..=0xDBFF).contains(&unit) {
            if !self.starts_with("\\u") {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "unpaired high surrogate in string escape",
                ));
            }
            self.pos += 2;
            let low = self.read_hex_u16(4)?;
            if !(0xDC00..=0xDFFF).contains(&low) {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "invalid low surrogate in string escape",
                ));
            }
            let code = 0x10000 + (((u32::from(unit) - 0xD800) << 10) | (u32::from(low) - 0xDC00));
            return char::from_u32(code).ok_or_else(|| {
                PatchError::new(PatchErrorCode::InvalidSyntax, "invalid surrogate pair")
            });
        }
        if (0xDC00..=0xDFFF).contains(&unit) {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "unpaired low surrogate in string escape",
            ));
        }
        char::from_u32(u32::from(unit))
            .ok_or_else(|| PatchError::new(PatchErrorCode::InvalidSyntax, "invalid unicode escape"))
    }

    fn read_quoted_string(&mut self) -> Result<String, PatchError> {
        let Some(quote) = self.peek() else {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "expected quoted string",
            ));
        };
        if quote != '"' && quote != '\'' {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "expected quoted string",
            ));
        }
        self.pos += 1;
        let mut out = String::new();
        while let Some(ch) = self.peek() {
            if ch == quote {
                self.pos += 1;
                return Ok(out);
            }
            if ch == '\n' || ch == '\r' {
                return Err(PatchError::new(
                    PatchErrorCode::InvalidSyntax,
                    "unescaped line break in string literal",
                ));
            }
            if ch == '\\' {
                self.pos += 1;
                let Some(esc) = self.peek() else {
                    return Err(PatchError::new(
                        PatchErrorCode::InvalidSyntax,
                        "unterminated escape sequence in string literal",
                    ));
                };
                self.pos += esc.len_utf8();
                match esc {
                    '"' => out.push('"'),
                    '\'' => out.push('\''),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'b' => out.push('\u{0008}'),
                    'f' => out.push('\u{000C}'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'v' => out.push('\u{000B}'),
                    '0' => {
                        if self.peek().is_some_and(|next| next.is_ascii_digit()) {
                            return Err(PatchError::new(
                                PatchErrorCode::InvalidSyntax,
                                "octal escape is not permitted in JSON5 string",
                            ));
                        }
                        out.push('\0');
                    }
                    '1'..='9' => {
                        return Err(PatchError::new(
                            PatchErrorCode::InvalidSyntax,
                            "numeric escape is not permitted in JSON5 string",
                        ));
                    }
                    'x' => {
                        let byte = self.read_hex_u16(2)?;
                        out.push(char::from(byte as u8));
                    }
                    'u' => out.push(self.read_unicode_escape()?),
                    '\r' => {
                        if self.peek() == Some('\n') {
                            self.pos += 1;
                        }
                    }
                    '\n' | '\u{2028}' | '\u{2029}' => {}
                    other => out.push(other),
                }
            } else {
                self.pos += ch.len_utf8();
                out.push(ch);
            }
        }
        Err(PatchError::new(
            PatchErrorCode::InvalidSyntax,
            "unterminated string literal",
        ))
    }

    fn read_key(&mut self) -> Result<String, PatchError> {
        match self.peek() {
            Some('"' | '\'') => self.read_quoted_string(),
            Some(_) => self.read_identifier_key(),
            None => Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "unexpected end of input where object key was expected",
            )),
        }
    }

    fn read_identifier_key(&mut self) -> Result<String, PatchError> {
        let mut out = String::new();
        let mut first = true;
        while let Some(ch) = self.peek() {
            if is_json5_space(ch) || matches!(ch, ':' | '/' | '{' | '}' | '[' | ']' | ',') {
                break;
            }
            if ch == '\\' {
                if !self.starts_with("\\u") {
                    return Err(PatchError::new(
                        PatchErrorCode::InvalidSyntax,
                        "invalid escape in unquoted JSON5 key",
                    ));
                }
                self.pos += 2;
                let decoded = self.read_unicode_escape()?;
                if !is_ident_char(decoded, first) {
                    return Err(PatchError::new(
                        PatchErrorCode::InvalidSyntax,
                        "invalid escaped identifier character in JSON5 key",
                    ));
                }
                out.push(decoded);
            } else {
                if !is_ident_char(ch, first) {
                    return Err(PatchError::new(
                        PatchErrorCode::InvalidSyntax,
                        "invalid unquoted identifier character in JSON5 key",
                    ));
                }
                self.pos += ch.len_utf8();
                out.push(ch);
            }
            first = false;
        }
        if out.is_empty() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "empty object key in JSON5 document",
            ));
        }
        Ok(out)
    }

    fn read_value(&mut self) -> Result<JsonNode, PatchError> {
        enum ContainerFrame {
            Object {
                start: usize,
                members: Vec<JsonMember>,
                seen_keys: HashMap<String, usize>,
                pending: Option<(String, usize, usize)>,
            },
            Array {
                start: usize,
            },
        }

        let mut stack: Vec<ContainerFrame> = Vec::new();
        loop {
            // Read the next value (either starting a container or producing a leaf).
            let mut completed: Option<JsonNode> = loop {
                let start = self.pos;
                match self.peek() {
                    Some('{') => {
                        if stack.len() >= MAX_JSON_NESTING {
                            return Err(PatchError::new(
                                PatchErrorCode::NestingLimitExceeded,
                                format!(
                                    "JSON document nests deeper than {MAX_JSON_NESTING} levels"
                                ),
                            ));
                        }
                        self.pos += 1;
                        self.skip_trivia()?;
                        if self.peek() == Some('}') {
                            self.pos += 1;
                            break Some(JsonNode {
                                start,
                                end: self.pos,
                                members: Some(Vec::new()),
                            });
                        }
                        let mut seen_keys = HashMap::new();
                        let (key, key_start, colon) =
                            self.read_object_member_head(&mut seen_keys)?;
                        stack.push(ContainerFrame::Object {
                            start,
                            members: Vec::new(),
                            seen_keys,
                            pending: Some((key, key_start, colon)),
                        });
                    }
                    Some('[') => {
                        if stack.len() >= MAX_JSON_NESTING {
                            return Err(PatchError::new(
                                PatchErrorCode::NestingLimitExceeded,
                                format!(
                                    "JSON document nests deeper than {MAX_JSON_NESTING} levels"
                                ),
                            ));
                        }
                        self.pos += 1;
                        self.skip_trivia()?;
                        if self.peek() == Some(']') {
                            self.pos += 1;
                            break Some(JsonNode {
                                start,
                                end: self.pos,
                                members: None,
                            });
                        }
                        stack.push(ContainerFrame::Array { start });
                    }
                    Some('"' | '\'') => {
                        let _ = self.read_quoted_string()?;
                        break Some(JsonNode {
                            start,
                            end: self.pos,
                            members: None,
                        });
                    }
                    Some(_) => break Some(self.read_primitive(start)?),
                    None => {
                        return Err(PatchError::new(
                            PatchErrorCode::InvalidSyntax,
                            "unexpected end of input where JSON value was expected",
                        ));
                    }
                }
            };

            // Attach the completed node to its enclosing container(s).
            while let Some(node) = completed.take() {
                let Some(mut frame) = stack.pop() else {
                    return Ok(node);
                };
                self.skip_trivia()?;
                match &mut frame {
                    ContainerFrame::Object {
                        start,
                        members,
                        seen_keys,
                        pending,
                    } => {
                        let (key, key_start, colon) =
                            pending.take().expect("object frame has pending key");
                        let comma = if self.peek() == Some(',') {
                            let c = self.pos;
                            self.pos += 1;
                            self.skip_trivia()?;
                            Some(c)
                        } else if self.peek() == Some('}') {
                            None
                        } else {
                            return Err(PatchError::new(
                                PatchErrorCode::InvalidSyntax,
                                "expected ',' or '}' after object member",
                            ));
                        };
                        members.push(JsonMember {
                            key,
                            key_start,
                            colon,
                            value: node,
                            comma,
                        });
                        if self.peek() == Some('}') {
                            self.pos += 1;
                            let finished = JsonNode {
                                start: *start,
                                end: self.pos,
                                members: Some(std::mem::take(members)),
                            };
                            completed = Some(finished);
                        } else {
                            if self.pos >= self.text.len() {
                                return Err(PatchError::new(
                                    PatchErrorCode::InvalidSyntax,
                                    "unterminated JSON object",
                                ));
                            }
                            let next_head = self.read_object_member_head(seen_keys)?;
                            *pending = Some(next_head);
                            stack.push(frame);
                        }
                    }
                    ContainerFrame::Array { start } => {
                        if self.peek() == Some(',') {
                            self.pos += 1;
                            self.skip_trivia()?;
                        } else if self.peek() != Some(']') {
                            return Err(PatchError::new(
                                PatchErrorCode::InvalidSyntax,
                                "expected ',' or ']' after array element",
                            ));
                        }
                        if self.peek() == Some(']') {
                            self.pos += 1;
                            completed = Some(JsonNode {
                                start: *start,
                                end: self.pos,
                                members: None,
                            });
                        } else {
                            if self.pos >= self.text.len() {
                                return Err(PatchError::new(
                                    PatchErrorCode::InvalidSyntax,
                                    "unterminated JSON array",
                                ));
                            }
                            stack.push(frame);
                        }
                    }
                }
            }
        }
    }

    fn read_object_member_head(
        &mut self,
        seen_keys: &mut HashMap<String, usize>,
    ) -> Result<(String, usize, usize), PatchError> {
        if self.pos >= self.text.len() {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "unterminated JSON object",
            ));
        }
        let key_start = self.pos;
        let key = self.read_key()?;
        if seen_keys.insert(key.clone(), key_start).is_some() {
            return Err(PatchError::new(
                PatchErrorCode::DuplicateKey,
                format!("duplicate key '{key}' in JSON object"),
            ));
        }
        self.skip_trivia()?;
        if self.peek() != Some(':') {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                "expected ':' after object key",
            ));
        }
        let colon = self.pos;
        self.pos += 1;
        self.skip_trivia()?;
        Ok((key, key_start, colon))
    }

    fn read_primitive(&mut self, start: usize) -> Result<JsonNode, PatchError> {
        while let Some(ch) = self.peek() {
            if is_json5_space(ch) || matches!(ch, ',' | ']' | '}' | '/') {
                break;
            }
            self.pos += ch.len_utf8();
        }
        let token = &self.text[start..self.pos];
        if !is_valid_json5_primitive(token) {
            return Err(PatchError::new(
                PatchErrorCode::InvalidSyntax,
                format!("invalid JSON5 token '{token}'"),
            ));
        }
        Ok(JsonNode {
            start,
            end: self.pos,
            members: None,
        })
    }
}

fn is_ident_char(ch: char, first: bool) -> bool {
    if first {
        ch == '_' || ch == '$' || ch.is_alphabetic()
    } else {
        ch == '_' || ch == '$' || ch.is_alphanumeric() || matches!(ch, '\u{200C}' | '\u{200D}')
    }
}

fn is_valid_json5_primitive(token: &str) -> bool {
    if matches!(
        token,
        "null"
            | "true"
            | "false"
            | "Infinity"
            | "+Infinity"
            | "-Infinity"
            | "NaN"
            | "+NaN"
            | "-NaN"
    ) {
        return true;
    }
    let body = token
        .strip_prefix('+')
        .or_else(|| token.strip_prefix('-'))
        .unwrap_or(token);
    if let Some(hex) = body.strip_prefix("0x").or_else(|| body.strip_prefix("0X")) {
        return !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    let bytes = body.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut i = 0;
    let has_int = if bytes[i] == b'0' {
        i += 1;
        if i < bytes.len() && bytes[i].is_ascii_digit() {
            return false;
        }
        true
    } else if bytes[i].is_ascii_digit() {
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        true
    } else {
        false
    };
    let mut has_frac = false;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        has_frac = i > frac_start;
    }
    if !has_int && !has_frac {
        return false;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return false;
        }
    }
    i == bytes.len()
}
