//! WHATWG Encoding Standard (§8.1.1) streaming UTF-8 decoder with `ignoreBOM: false`.
//!
//! Matches JavaScript `new TextDecoder()` across arbitrary chunk boundaries,
//! including 1-byte splits, leading UTF-8 BOM stripping, non-BMP scalar values,
//! and maximal-subpart `U+FFFD` replacement for invalid or truncated sequences.

const REPLACEMENT_CHAR: char = '\u{FFFD}';
const UTF8_BOM_BYTES: [u8; 3] = [0xEF, 0xBB, 0xBF];

#[derive(Debug, Clone)]
pub(crate) struct Utf8StreamDecoder {
    code_point: u32,
    bytes_seen: u8,
    bytes_needed: u8,
    lower_boundary: u8,
    upper_boundary: u8,
    bom_checked: bool,
}

impl Default for Utf8StreamDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Utf8StreamDecoder {
    pub(crate) fn new() -> Self {
        Self {
            code_point: 0,
            bytes_seen: 0,
            bytes_needed: 0,
            lower_boundary: 0x80,
            upper_boundary: 0xBF,
            bom_checked: false,
        }
    }

    pub(crate) fn reset(&mut self) {
        *self = Self::new();
    }

    pub(crate) fn decode_chunk(&mut self, mut input: &[u8], out: &mut String) {
        if input.is_empty() {
            return;
        }
        // Fast path for leading BOM when whole 3-byte prefix is present.
        if !self.bom_checked && self.bytes_needed == 0 {
            if input.starts_with(&UTF8_BOM_BYTES) {
                self.bom_checked = true;
                input = &input[3..];
                if input.is_empty() {
                    return;
                }
            } else if input[0] < 0x80 {
                self.bom_checked = true;
            }
        }

        let mut i = 0;
        while i < input.len() {
            if self.bytes_needed == 0 && self.bom_checked {
                match std::str::from_utf8(&input[i..]) {
                    Ok(valid) => {
                        out.push_str(valid);
                        return;
                    }
                    Err(err) => {
                        let valid_len = err.valid_up_to();
                        if valid_len > 0 {
                            if let Ok(valid) = std::str::from_utf8(&input[i..i + valid_len]) {
                                out.push_str(valid);
                            }
                            i += valid_len;
                        }
                    }
                }
            }
            self.push_byte(input[i], out);
            i += 1;
        }
    }

    pub(crate) fn finish(&mut self, out: &mut String) {
        if self.bytes_needed != 0 {
            self.code_point = 0;
            self.bytes_seen = 0;
            self.bytes_needed = 0;
            self.lower_boundary = 0x80;
            self.upper_boundary = 0xBF;
            self.emit_char(REPLACEMENT_CHAR, out);
        }
    }

    fn emit_char(&mut self, ch: char, out: &mut String) {
        if !self.bom_checked {
            self.bom_checked = true;
            if ch == '\u{FEFF}' {
                return;
            }
        }
        out.push(ch);
    }

    fn push_byte(&mut self, byte: u8, out: &mut String) {
        if self.bytes_needed == 0 {
            self.start_sequence(byte, out);
            return;
        }
        if byte < self.lower_boundary || byte > self.upper_boundary {
            self.code_point = 0;
            self.bytes_needed = 0;
            self.bytes_seen = 0;
            self.lower_boundary = 0x80;
            self.upper_boundary = 0xBF;
            self.emit_char(REPLACEMENT_CHAR, out);
            // WHATWG §8.1.1: prepend byte back into the stream and re-handle in initial state.
            self.start_sequence(byte, out);
            return;
        }
        self.lower_boundary = 0x80;
        self.upper_boundary = 0xBF;
        self.code_point = (self.code_point << 6) | u32::from(byte & 0x3F);
        self.bytes_seen += 1;
        if self.bytes_seen == self.bytes_needed {
            let cp = self.code_point;
            self.code_point = 0;
            self.bytes_needed = 0;
            self.bytes_seen = 0;
            let ch = char::from_u32(cp).unwrap_or(REPLACEMENT_CHAR);
            self.emit_char(ch, out);
        }
    }

    fn start_sequence(&mut self, byte: u8, out: &mut String) {
        match byte {
            0x00..=0x7F => self.emit_char(char::from(byte), out),
            0xC2..=0xDF => {
                self.bytes_needed = 1;
                self.code_point = u32::from(byte & 0x1F);
            }
            0xE0..=0xEF => {
                if byte == 0xE0 {
                    self.lower_boundary = 0xA0;
                } else if byte == 0xED {
                    self.upper_boundary = 0x9F;
                }
                self.bytes_needed = 2;
                self.code_point = u32::from(byte & 0x0F);
            }
            0xF0..=0xF4 => {
                if byte == 0xF0 {
                    self.lower_boundary = 0x90;
                } else if byte == 0xF4 {
                    self.upper_boundary = 0x8F;
                }
                self.bytes_needed = 3;
                self.code_point = u32::from(byte & 0x07);
            }
            _ => self.emit_char(REPLACEMENT_CHAR, out),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Utf8StreamDecoder;

    fn decode_chunks(chunks: &[&[u8]]) -> String {
        let mut dec = Utf8StreamDecoder::new();
        let mut out = String::new();
        for chunk in chunks {
            dec.decode_chunk(chunk, &mut out);
        }
        dec.finish(&mut out);
        out
    }

    #[test]
    fn strips_only_leading_bom_even_across_empty_and_single_byte_chunks() {
        assert_eq!(decode_chunks(&[&[], &[0xEF], &[0xBB], &[0xBF], b"a"]), "a");
        assert_eq!(
            decode_chunks(&[&[0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF]]),
            "\u{FEFF}"
        );
        assert_eq!(
            decode_chunks(&[&[0xFF, 0xEF, 0xBB, 0xBF]]),
            "\u{FFFD}\u{FEFF}"
        );
    }

    #[test]
    fn matches_whatwg_invalid_and_non_bmp_sequences() {
        assert_eq!(decode_chunks(&[&[0xC2]]), "\u{FFFD}");
        assert_eq!(decode_chunks(&[&[0xE0, 0xA0]]), "\u{FFFD}");
        assert_eq!(decode_chunks(&[&[0xE0, 0x80, 0x61]]), "\u{FFFD}\u{FFFD}a");
        assert_eq!(
            decode_chunks(&[&[0xED, 0xA0, 0x80]]),
            "\u{FFFD}\u{FFFD}\u{FFFD}"
        );
        assert_eq!(decode_chunks(&[&[0xC0, 0xAF]]), "\u{FFFD}\u{FFFD}");
        assert_eq!(
            decode_chunks(&[&[0xF4, 0x90, 0x80, 0x80]]),
            "\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}"
        );
        assert_eq!(decode_chunks(&[&[0xF0], &[0x90], &[0x90], &[0x80]]), "𐐀");
        assert_eq!(
            decode_chunks(
                &"한글𐐀🚀"
                    .as_bytes()
                    .iter()
                    .map(std::slice::from_ref)
                    .collect::<Vec<_>>()
            ),
            "한글𐐀🚀"
        );
    }
}
