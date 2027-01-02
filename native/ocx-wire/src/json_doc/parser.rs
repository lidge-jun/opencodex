use crate::json_doc::js_number::scan_and_parse_number;
use crate::json_doc::js_string::{
    JsString, combine_surrogates, is_high_surrogate, is_low_surrogate,
};
use crate::json_doc::{JsonError, JsonObject, JsonValue, ParseLimits};

enum Container {
    Array(Vec<JsonValue>),
    Object {
        object: JsonObject,
        pending_key: Option<JsString>,
    },
}

#[derive(Clone, Copy)]
enum Expect {
    Value,
    ObjectKey,
    ObjectColon,
    AfterValue,
}

pub(crate) fn parse_value(input: &str, limits: ParseLimits) -> Result<JsonValue, JsonError> {
    let mut parser = Parser {
        input,
        bytes: input.as_bytes(),
        pos: 0,
        limits,
        nodes: 0,
    };
    parser.run()
}

struct Parser<'a> {
    input: &'a str,
    bytes: &'a [u8],
    pos: usize,
    limits: ParseLimits,
    nodes: usize,
}

impl<'a> Parser<'a> {
    fn run(&mut self) -> Result<JsonValue, JsonError> {
        let mut stack: Vec<Container> = Vec::new();
        let mut expect = Expect::Value;
        let mut root: Option<JsonValue> = None;

        loop {
            self.skip_ws();
            match expect {
                Expect::Value => {
                    let Some(&b) = self.bytes.get(self.pos) else {
                        return Err(JsonError::UnexpectedEof { offset: self.pos });
                    };
                    match b {
                        b'[' => {
                            self.enter_container(&stack)?;
                            self.pos += 1;
                            self.skip_ws();
                            if self.bytes.get(self.pos) == Some(&b']') {
                                self.pos += 1;
                                self.attach_value(
                                    JsonValue::Array(Vec::new()),
                                    &mut stack,
                                    &mut root,
                                )?;
                                expect = Expect::AfterValue;
                            } else {
                                stack.push(Container::Array(Vec::new()));
                                expect = Expect::Value;
                            }
                        }
                        b'{' => {
                            self.enter_container(&stack)?;
                            self.pos += 1;
                            self.skip_ws();
                            if self.bytes.get(self.pos) == Some(&b'}') {
                                self.pos += 1;
                                self.attach_value(
                                    JsonValue::Object(JsonObject::new()),
                                    &mut stack,
                                    &mut root,
                                )?;
                                expect = Expect::AfterValue;
                            } else {
                                stack.push(Container::Object {
                                    object: JsonObject::new(),
                                    pending_key: None,
                                });
                                expect = Expect::ObjectKey;
                            }
                        }
                        _ => {
                            self.count_node()?;
                            let val = self.parse_primitive(b)?;
                            self.attach_value(val, &mut stack, &mut root)?;
                            expect = Expect::AfterValue;
                        }
                    }
                }
                Expect::ObjectKey => {
                    let Some(&b) = self.bytes.get(self.pos) else {
                        return Err(JsonError::UnexpectedEof { offset: self.pos });
                    };
                    if b != b'"' {
                        return Err(JsonError::ExpectedKey { offset: self.pos });
                    }
                    let key = self.parse_string()?;
                    match stack.last_mut() {
                        Some(Container::Object { pending_key, .. }) => {
                            *pending_key = Some(key);
                        }
                        _ => {
                            return Err(JsonError::UnexpectedToken { offset: self.pos });
                        }
                    }
                    expect = Expect::ObjectColon;
                }
                Expect::ObjectColon => match self.bytes.get(self.pos) {
                    Some(&b':') => {
                        self.pos += 1;
                        expect = Expect::Value;
                    }
                    Some(_) => return Err(JsonError::ExpectedColon { offset: self.pos }),
                    None => return Err(JsonError::UnexpectedEof { offset: self.pos }),
                },
                Expect::AfterValue => {
                    if stack.is_empty() {
                        if self.pos < self.bytes.len() {
                            return Err(JsonError::TrailingCharacters { offset: self.pos });
                        }
                        return root.ok_or(JsonError::UnexpectedEof { offset: self.pos });
                    }
                    let Some(&b) = self.bytes.get(self.pos) else {
                        return Err(JsonError::UnexpectedEof { offset: self.pos });
                    };
                    match (stack.last(), b) {
                        (Some(Container::Array(_)), b',') => {
                            self.pos += 1;
                            expect = Expect::Value;
                        }
                        (Some(Container::Array(_)), b']') => {
                            self.pos += 1;
                            let Some(Container::Array(items)) = stack.pop() else {
                                return Err(JsonError::UnexpectedToken { offset: self.pos });
                            };
                            self.attach_value(JsonValue::Array(items), &mut stack, &mut root)?;
                            expect = Expect::AfterValue;
                        }
                        (Some(Container::Object { .. }), b',') => {
                            self.pos += 1;
                            expect = Expect::ObjectKey;
                        }
                        (Some(Container::Object { .. }), b'}') => {
                            self.pos += 1;
                            let Some(Container::Object { object, .. }) = stack.pop() else {
                                return Err(JsonError::UnexpectedToken { offset: self.pos });
                            };
                            self.attach_value(JsonValue::Object(object), &mut stack, &mut root)?;
                            expect = Expect::AfterValue;
                        }
                        _ => return Err(JsonError::UnexpectedToken { offset: self.pos }),
                    }
                }
            }
        }
    }

    fn enter_container(&mut self, stack: &[Container]) -> Result<(), JsonError> {
        let next_depth = stack.len() + 1;
        if next_depth > self.limits.max_depth {
            return Err(JsonError::DepthLimitExceeded {
                max_depth: self.limits.max_depth,
                offset: self.pos,
            });
        }
        self.count_node()
    }

    fn count_node(&mut self) -> Result<(), JsonError> {
        self.nodes += 1;
        if self.nodes > self.limits.max_nodes {
            return Err(JsonError::NodeLimitExceeded {
                max_nodes: self.limits.max_nodes,
                offset: self.pos,
            });
        }
        Ok(())
    }

    fn attach_value(
        &self,
        value: JsonValue,
        stack: &mut [Container],
        root: &mut Option<JsonValue>,
    ) -> Result<(), JsonError> {
        match stack.last_mut() {
            None => {
                *root = Some(value);
                Ok(())
            }
            Some(Container::Array(items)) => {
                items.push(value);
                Ok(())
            }
            Some(Container::Object {
                object,
                pending_key,
            }) => {
                let key = pending_key
                    .take()
                    .ok_or(JsonError::ExpectedKey { offset: self.pos })?;
                object.set(key, value);
                Ok(())
            }
        }
    }

    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_primitive(&mut self, first: u8) -> Result<JsonValue, JsonError> {
        match first {
            b'"' => Ok(JsonValue::String(self.parse_string()?)),
            b'n' => {
                self.consume_literal(b"null")?;
                Ok(JsonValue::Null)
            }
            b't' => {
                self.consume_literal(b"true")?;
                Ok(JsonValue::Bool(true))
            }
            b'f' => {
                self.consume_literal(b"false")?;
                Ok(JsonValue::Bool(false))
            }
            b'-' | b'0'..=b'9' => {
                let (num, next_pos) = scan_and_parse_number(self.input, self.pos)?;
                self.pos = next_pos;
                Ok(JsonValue::Number(num))
            }
            _ => Err(JsonError::UnexpectedToken { offset: self.pos }),
        }
    }

    fn consume_literal(&mut self, expected: &[u8]) -> Result<(), JsonError> {
        let end = self.pos + expected.len();
        if self.bytes.get(self.pos..end) == Some(expected) {
            self.pos = end;
            Ok(())
        } else if end > self.bytes.len() && expected.starts_with(&self.bytes[self.pos..]) {
            Err(JsonError::UnexpectedEof {
                offset: self.bytes.len(),
            })
        } else {
            Err(JsonError::UnexpectedToken { offset: self.pos })
        }
    }

    fn parse_string(&mut self) -> Result<JsString, JsonError> {
        self.pos += 1;
        let mut utf8 = String::new();
        let mut wtf16: Option<Vec<u16>> = None;
        let mut chunk_start = self.pos;

        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.flush_chunk(chunk_start, self.pos, &mut utf8, &mut wtf16);
                self.pos += 1;
                return Ok(match wtf16 {
                    Some(units) => JsString::from_wtf16_non_utf8(units),
                    None => JsString::from_utf8(utf8),
                });
            }
            if b < 0x20 {
                return Err(JsonError::ControlCharInString { offset: self.pos });
            }
            if b == b'\\' {
                self.flush_chunk(chunk_start, self.pos, &mut utf8, &mut wtf16);
                self.parse_escape(&mut utf8, &mut wtf16)?;
                chunk_start = self.pos;
                continue;
            }
            self.pos += 1;
        }
        Err(JsonError::UnterminatedString { offset: self.pos })
    }

    fn flush_chunk(
        &self,
        start: usize,
        end: usize,
        utf8: &mut String,
        wtf16: &mut Option<Vec<u16>>,
    ) {
        if start >= end {
            return;
        }
        let slice = &self.input[start..end];
        match wtf16 {
            Some(units) => units.extend(slice.encode_utf16()),
            None => utf8.push_str(slice),
        }
    }

    fn parse_escape(
        &mut self,
        utf8: &mut String,
        wtf16: &mut Option<Vec<u16>>,
    ) -> Result<(), JsonError> {
        let esc_offset = self.pos;
        self.pos += 1;
        let Some(&esc) = self.bytes.get(self.pos) else {
            return Err(JsonError::UnterminatedString { offset: self.pos });
        };
        match esc {
            b'"' => {
                self.pos += 1;
                push_char('"', utf8, wtf16);
            }
            b'\\' => {
                self.pos += 1;
                push_char('\\', utf8, wtf16);
            }
            b'/' => {
                self.pos += 1;
                push_char('/', utf8, wtf16);
            }
            b'b' => {
                self.pos += 1;
                push_char('\u{0008}', utf8, wtf16);
            }
            b'f' => {
                self.pos += 1;
                push_char('\u{000C}', utf8, wtf16);
            }
            b'n' => {
                self.pos += 1;
                push_char('\n', utf8, wtf16);
            }
            b'r' => {
                self.pos += 1;
                push_char('\r', utf8, wtf16);
            }
            b't' => {
                self.pos += 1;
                push_char('\t', utf8, wtf16);
            }
            b'u' => {
                self.pos += 1;
                let unit = self.parse_hex4(esc_offset)?;
                if is_high_surrogate(unit) {
                    if let Some(low) = self.try_consume_low_surrogate_escape() {
                        match wtf16 {
                            Some(units) => {
                                units.push(unit);
                                units.push(low);
                            }
                            None => utf8.push(combine_surrogates(unit, low)),
                        }
                    } else {
                        push_lone_surrogate(unit, utf8, wtf16);
                    }
                } else if is_low_surrogate(unit) {
                    push_lone_surrogate(unit, utf8, wtf16);
                } else if let Some(ch) = char::from_u32(u32::from(unit)) {
                    push_char(ch, utf8, wtf16);
                } else {
                    return Err(JsonError::InvalidEscape { offset: esc_offset });
                }
            }
            _ => return Err(JsonError::InvalidEscape { offset: esc_offset }),
        }
        Ok(())
    }

    fn parse_hex4(&mut self, esc_offset: usize) -> Result<u16, JsonError> {
        let Some(slice) = self.bytes.get(self.pos..self.pos + 4) else {
            return Err(JsonError::InvalidEscape { offset: esc_offset });
        };
        let mut value: u16 = 0;
        for &b in slice {
            let digit = match b {
                b'0'..=b'9' => b - b'0',
                b'a'..=b'f' => b - b'a' + 10,
                b'A'..=b'F' => b - b'A' + 10,
                _ => return Err(JsonError::InvalidEscape { offset: esc_offset }),
            };
            value = (value << 4) | u16::from(digit);
        }
        self.pos += 4;
        Ok(value)
    }

    fn try_consume_low_surrogate_escape(&mut self) -> Option<u16> {
        let slice = self.bytes.get(self.pos..self.pos + 6)?;
        if slice[0] != b'\\' || slice[1] != b'u' {
            return None;
        }
        let mut value: u16 = 0;
        for &b in &slice[2..6] {
            let digit = match b {
                b'0'..=b'9' => b - b'0',
                b'a'..=b'f' => b - b'a' + 10,
                b'A'..=b'F' => b - b'A' + 10,
                _ => return None,
            };
            value = (value << 4) | u16::from(digit);
        }
        if is_low_surrogate(value) {
            self.pos += 6;
            Some(value)
        } else {
            None
        }
    }
}

fn push_char(ch: char, utf8: &mut String, wtf16: &mut Option<Vec<u16>>) {
    match wtf16 {
        Some(units) => {
            let mut buf = [0u16; 2];
            units.extend_from_slice(ch.encode_utf16(&mut buf));
        }
        None => utf8.push(ch),
    }
}

fn push_lone_surrogate(unit: u16, utf8: &mut String, wtf16: &mut Option<Vec<u16>>) {
    let units = wtf16.get_or_insert_with(|| {
        let promoted: Vec<u16> = utf8.encode_utf16().collect();
        utf8.clear();
        promoted
    });
    units.push(unit);
}
