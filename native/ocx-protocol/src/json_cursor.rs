//! Shared RFC 8259 lexer for streaming scanners and the bounded JSON parser.

/// Parse four strictly ASCII hexadecimal digits from `bytes[pos..pos+4]`.
fn parse_hex4_at(bytes: &[u8], pos: &mut usize) -> Option<u16> {
    let slice = bytes.get(*pos..*pos + 4)?;
    if !slice.iter().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut val: u16 = 0;
    for &b in slice {
        let digit = match b {
            b'0'..=b'9' => u16::from(b - b'0'),
            b'a'..=b'f' => u16::from(b - b'a' + 10),
            b'A'..=b'F' => u16::from(b - b'A' + 10),
            _ => return None,
        };
        val = (val << 4) | digit;
    }
    *pos += 4;
    Some(val)
}

#[cfg(test)]
thread_local! {
    pub(crate) static PARSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(crate) struct JsonCursor<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    pub(crate) nodes: usize,
    pub(crate) max_depth: usize,
}

impl<'a> JsonCursor<'a> {
    pub(crate) fn new(input: &'a str) -> Self {
        #[cfg(test)]
        PARSES.with(|n| n.set(n.get() + 1));
        Self {
            src: input,
            bytes: input.as_bytes(),
            pos: 0,
            nodes: 0,
            max_depth: 0,
        }
    }

    pub(crate) fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    pub(crate) fn advance(&mut self) {
        self.pos += 1;
    }

    pub(crate) fn is_eof(&self) -> bool {
        self.pos == self.bytes.len()
    }

    pub(crate) fn pos(&self) -> usize {
        self.pos
    }

    pub(crate) fn count_value(&mut self, depth: usize) {
        self.nodes += 1;
        self.max_depth = self.max_depth.max(depth);
    }

    pub(crate) fn since(&self, start: usize) -> &'a str {
        &self.src[start..self.pos]
    }

    /// Iteratively skip any single RFC 8259 JSON value with no recursion and no
    /// depth/node cap. Returns `None` on malformed JSON.
    pub(crate) fn skip_value(&mut self, depth: usize) -> Option<()> {
        enum Container {
            Object,
            Array,
        }
        let mut stack: Vec<Container> = Vec::new();
        loop {
            self.count_value(depth + stack.len());
            self.skip_ws();
            match self.peek()? {
                b'{' => {
                    self.advance();
                    self.skip_ws();
                    if self.peek() == Some(b'}') {
                        self.advance();
                    } else {
                        self.skip_string()?;
                        self.skip_ws();
                        if self.peek() != Some(b':') {
                            return None;
                        }
                        self.advance();
                        stack.push(Container::Object);
                        continue;
                    }
                }
                b'[' => {
                    self.advance();
                    self.skip_ws();
                    if self.peek() == Some(b']') {
                        self.advance();
                    } else {
                        stack.push(Container::Array);
                        continue;
                    }
                }
                b'"' => self.skip_string()?,
                b't' => self.expect_lit(b"true")?,
                b'f' => self.expect_lit(b"false")?,
                b'n' => self.expect_lit(b"null")?,
                b'-' | b'0'..=b'9' => self.skip_number()?,
                _ => return None,
            }
            loop {
                let Some(top) = stack.last() else {
                    return Some(());
                };
                self.skip_ws();
                match (top, self.peek()?) {
                    (Container::Object, b',') => {
                        self.advance();
                        self.skip_ws();
                        self.skip_string()?;
                        self.skip_ws();
                        if self.peek() != Some(b':') {
                            return None;
                        }
                        self.advance();
                        break;
                    }
                    (Container::Object, b'}') | (Container::Array, b']') => {
                        self.advance();
                        stack.pop();
                    }
                    (Container::Array, b',') => {
                        self.advance();
                        break;
                    }
                    _ => return None,
                }
            }
        }
    }

    pub(crate) fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    pub(crate) fn expect_lit(&mut self, lit: &[u8]) -> Option<()> {
        if self.bytes.get(self.pos..)?.starts_with(lit) {
            self.pos += lit.len();
            Some(())
        } else {
            None
        }
    }

    pub(crate) fn skip_string(&mut self) -> Option<()> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return None;
        }
        self.pos += 1;
        while let Some(&b) = self.bytes.get(self.pos) {
            match b {
                b'"' => {
                    self.pos += 1;
                    return Some(());
                }
                b'\\' => {
                    self.pos += 1;
                    let &esc = self.bytes.get(self.pos)?;
                    self.pos += 1;
                    match esc {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                        b'u' => {
                            let _ = parse_hex4_at(self.bytes, &mut self.pos)?;
                        }
                        _ => return None,
                    }
                }
                0x00..=0x1F => return None,
                _ => self.pos += 1,
            }
        }
        None
    }

    pub(crate) fn parse_string(&mut self) -> Option<String> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        // ASCII delimiters cannot occur inside a multibyte UTF-8 sequence.
        let mut run_start = self.pos;
        while let Some(&b) = self.bytes.get(self.pos) {
            match b {
                b'"' => {
                    if self.pos > run_start {
                        out.push_str(&self.src[run_start..self.pos]);
                    }
                    self.pos += 1;
                    return Some(out);
                }
                b'\\' => {
                    if self.pos > run_start {
                        out.push_str(&self.src[run_start..self.pos]);
                    }
                    self.pos += 1;
                    let &esc = self.bytes.get(self.pos)?;
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let code = parse_hex4_at(self.bytes, &mut self.pos)?;
                            if (0xD800..=0xDBFF).contains(&code) {
                                if self.bytes.get(self.pos..self.pos + 2) == Some(b"\\u") {
                                    let saved = self.pos;
                                    self.pos += 2;
                                    let low = parse_hex4_at(self.bytes, &mut self.pos)?;
                                    if (0xDC00..=0xDFFF).contains(&low) {
                                        let combined = 0x10000
                                            + ((u32::from(code) - 0xD800) << 10)
                                            + (u32::from(low) - 0xDC00);
                                        out.push(char::from_u32(combined).unwrap_or('\u{FFFD}'));
                                        run_start = self.pos;
                                        continue;
                                    }
                                    self.pos = saved;
                                }
                                out.push('\u{FFFD}');
                            } else if (0xDC00..=0xDFFF).contains(&code) {
                                out.push('\u{FFFD}');
                            } else {
                                out.push(char::from_u32(u32::from(code)).unwrap_or('\u{FFFD}'));
                            }
                        }
                        _ => return None,
                    }
                    run_start = self.pos;
                }
                0x00..=0x1F => return None,
                _ => self.pos += 1,
            }
        }
        None
    }

    pub(crate) fn skip_number(&mut self) -> Option<()> {
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        match self.bytes.get(self.pos)? {
            b'0' => self.pos += 1,
            b'1'..=b'9' => {
                self.pos += 1;
                while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return None,
        }
        if self.bytes.get(self.pos) == Some(&b'.') {
            self.pos += 1;
            if !matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.bytes.get(self.pos), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.bytes.get(self.pos), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Some(())
    }
}
