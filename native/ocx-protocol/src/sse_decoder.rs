//! Pure sans-IO streaming SSE decoder matching `src/lib/sse-decoder.ts`.
//!
//! Handles arbitrary byte chunk boundaries (including 1-byte splits), WHATWG
//! streaming UTF-8 decoding with leading BOM stripping, CR/LF/CRLF line
//! endings (including split CRLF and consecutive `\r\r`), colonless fields,
//! empty `event:` resets, multi-line `data:` joins, optional comments, EOF
//! flush without trailing newline/blank line, and bounded event size limits.

use std::fmt;

use crate::utf8_stream::Utf8StreamDecoder;

/// Matches `TRANSLATOR_MAX_SSE_EVENT_BYTES` in `src/lib/translator-budget.ts`.
pub const DEFAULT_MAX_SSE_EVENT_BYTES: usize = 32 * 1024 * 1024;

const DECODE_SLICE_BYTES: usize = 64 * 1024;
const MIN_LINE_LIMIT_BYTES: usize = 64 * 1024;

/// Decoded `text/event-stream` event payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
}

/// Decoded `text/event-stream` record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseRecord {
    Event(SseEvent),
    Comment(String),
}

/// Configuration for [`SseDecoder`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SseDecoderOptions {
    pub include_comments: bool,
    pub max_event_bytes: usize,
}

impl Default for SseDecoderOptions {
    fn default() -> Self {
        Self {
            include_comments: false,
            max_event_bytes: DEFAULT_MAX_SSE_EVENT_BYTES,
        }
    }
}

/// Structured error returned when an SSE stream violates size limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseDecodeError {
    EventTooLarge { max_bytes: usize, actual_bytes: usize },
    LineTooLarge { max_bytes: usize, actual_bytes: usize },
}

impl fmt::Display for SseDecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EventTooLarge {
                max_bytes,
                actual_bytes,
            } => write!(
                f,
                "SSE event exceeded max_event_bytes ({actual_bytes} > {max_bytes})"
            ),
            Self::LineTooLarge {
                max_bytes,
                actual_bytes,
            } => write!(
                f,
                "SSE line exceeded max_line_bytes ({actual_bytes} > {max_bytes})"
            ),
        }
    }
}

impl std::error::Error for SseDecodeError {}

/// Stateful streaming `text/event-stream` decoder.
#[derive(Debug, Clone)]
pub struct SseDecoder {
    options: SseDecoderOptions,
    max_line_bytes: usize,
    utf8: Utf8StreamDecoder,
    line_buffer: String,
    skip_lf: bool,
    event: Option<String>,
    data_lines: Vec<String>,
    data_lines_bytes: usize,
    finished: bool,
    failed: Option<SseDecodeError>,
}

impl Default for SseDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl SseDecoder {
    pub fn new() -> Self {
        Self::with_options(SseDecoderOptions::default())
    }

    pub fn with_options(options: SseDecoderOptions) -> Self {
        let max_line_bytes = options
            .max_event_bytes
            .saturating_add(6)
            .max(MIN_LINE_LIMIT_BYTES);
        Self {
            options,
            max_line_bytes,
            utf8: Utf8StreamDecoder::new(),
            line_buffer: String::new(),
            skip_lf: false,
            event: None,
            data_lines: Vec::new(),
            data_lines_bytes: 0,
            finished: false,
            failed: None,
        }
    }

    pub fn options(&self) -> SseDecoderOptions {
        self.options
    }

    /// Feed a raw byte chunk and return all records completed by this chunk.
    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<SseRecord>, SseDecodeError> {
        let mut out = Vec::new();
        self.feed_into(chunk, &mut out)?;
        Ok(out)
    }

    /// Feed a raw byte chunk, appending completed records into `out`.
    pub fn feed_into(
        &mut self,
        chunk: &[u8],
        out: &mut Vec<SseRecord>,
    ) -> Result<(), SseDecodeError> {
        if let Some(err) = &self.failed {
            return Err(err.clone());
        }
        if self.finished || chunk.is_empty() {
            return Ok(());
        }
        let mut decoded = String::new();
        for slice in chunk.chunks(DECODE_SLICE_BYTES) {
            decoded.clear();
            self.utf8.decode_chunk(slice, &mut decoded);
            if let Err(err) = self.consume_decoded(&decoded, out) {
                return Err(self.fail(err));
            }
        }
        Ok(())
    }

    /// Signal EOF, flush any trailing UTF-8 / unterminated line / pending event.
    pub fn finish(&mut self) -> Result<Vec<SseRecord>, SseDecodeError> {
        let mut out = Vec::new();
        self.finish_into(&mut out)?;
        Ok(out)
    }

    /// Signal EOF, appending any final records into `out`.
    pub fn finish_into(&mut self, out: &mut Vec<SseRecord>) -> Result<(), SseDecodeError> {
        if let Some(err) = &self.failed {
            return Err(err.clone());
        }
        if self.finished {
            return Ok(());
        }
        self.finished = true;

        let mut decoded = String::new();
        self.utf8.finish(&mut decoded);
        if !decoded.is_empty()
            && let Err(err) = self.consume_decoded(&decoded, out)
        {
            return Err(self.fail(err));
        }
        if !self.line_buffer.is_empty()
            && let Err(err) = self.accept_line(out)
        {
            return Err(self.fail(err));
        }
        if let Err(err) = self.dispatch(out) {
            return Err(self.fail(err));
        }
        Ok(())
    }

    fn fail(&mut self, err: SseDecodeError) -> SseDecodeError {
        self.line_buffer.clear();
        self.event = None;
        self.data_lines.clear();
        self.data_lines_bytes = 0;
        self.utf8.reset();
        self.failed = Some(err.clone());
        err
    }

    fn consume_decoded(
        &mut self,
        decoded: &str,
        out: &mut Vec<SseRecord>,
    ) -> Result<(), SseDecodeError> {
        let bytes = decoded.as_bytes();
        let mut offset = 0;
        while offset < bytes.len() {
            if self.skip_lf {
                self.skip_lf = false;
                if bytes[offset] == b'\n' {
                    offset += 1;
                    continue;
                }
            }
            let rel = bytes[offset..]
                .iter()
                .position(|&b| b == b'\r' || b == b'\n');
            match rel {
                None => {
                    self.append_line(&decoded[offset..])?;
                    return Ok(());
                }
                Some(delta) => {
                    let nl = offset + delta;
                    self.append_line(&decoded[offset..nl])?;
                    self.skip_lf = bytes[nl] == b'\r';
                    self.accept_line(out)?;
                    offset = nl + 1;
                }
            }
        }
        Ok(())
    }

    fn append_line(&mut self, fragment: &str) -> Result<(), SseDecodeError> {
        if fragment.is_empty() {
            return Ok(());
        }
        let next_raw_bytes = self.line_buffer.len().saturating_add(fragment.len());
        let mut prefix_buf = [0u8; 6];
        let mut prefix_len = 0usize;
        for &b in self
            .line_buffer
            .as_bytes()
            .iter()
            .chain(fragment.as_bytes().iter())
            .take(6)
        {
            prefix_buf[prefix_len] = b;
            prefix_len += 1;
        }
        if prefix_len >= 5 && &prefix_buf[..5] == b"data:" {
            let header_len = if prefix_len >= 6 && prefix_buf[5] == b' ' {
                6
            } else {
                5
            };
            let accounted = next_raw_bytes.saturating_sub(header_len);
            let logical_event_bytes = self
                .data_lines_bytes
                .saturating_add(self.data_lines.len())
                .saturating_add(accounted);
            if logical_event_bytes > self.options.max_event_bytes {
                return Err(SseDecodeError::EventTooLarge {
                    max_bytes: self.options.max_event_bytes,
                    actual_bytes: logical_event_bytes,
                });
            }
        } else if next_raw_bytes > self.max_line_bytes {
            return Err(SseDecodeError::LineTooLarge {
                max_bytes: self.max_line_bytes,
                actual_bytes: next_raw_bytes,
            });
        }
        self.line_buffer.push_str(fragment);
        Ok(())
    }

    fn accept_line(&mut self, out: &mut Vec<SseRecord>) -> Result<(), SseDecodeError> {
        let line = std::mem::take(&mut self.line_buffer);
        if line.is_empty() {
            return self.dispatch(out);
        }
        if let Some(rest) = line.strip_prefix(':') {
            if self.options.include_comments {
                let comment = rest.strip_prefix(' ').unwrap_or(rest);
                out.push(SseRecord::Comment(comment.to_owned()));
            }
            return Ok(());
        }
        let (field, value) = match line.split_once(':') {
            Some((name, raw_val)) => (name, raw_val.strip_prefix(' ').unwrap_or(raw_val)),
            None => (line.as_str(), ""),
        };
        match field {
            "event" => {
                // TS omits `event` when empty (`...(event ? { event } : {})`), so
                // an empty `event:` / `event` clears any previously set event name.
                self.event = if value.is_empty() {
                    None
                } else {
                    Some(value.to_owned())
                };
            }
            "data" => {
                let next_event_bytes = self
                    .data_lines_bytes
                    .saturating_add(value.len())
                    .saturating_add(self.data_lines.len());
                if next_event_bytes > self.options.max_event_bytes {
                    return Err(SseDecodeError::EventTooLarge {
                        max_bytes: self.options.max_event_bytes,
                        actual_bytes: next_event_bytes,
                    });
                }
                self.data_lines_bytes = self.data_lines_bytes.saturating_add(value.len());
                self.data_lines.push(value.to_owned());
            }
            _ => {}
        }
        Ok(())
    }

    fn dispatch(&mut self, out: &mut Vec<SseRecord>) -> Result<(), SseDecodeError> {
        if self.data_lines.is_empty() {
            self.event = None;
            return Ok(());
        }
        let payload_bytes = self
            .data_lines_bytes
            .saturating_add(self.data_lines.len().saturating_sub(1));
        if payload_bytes > self.options.max_event_bytes {
            return Err(SseDecodeError::EventTooLarge {
                max_bytes: self.options.max_event_bytes,
                actual_bytes: payload_bytes,
            });
        }
        let data = if self.data_lines.len() == 1 {
            self.data_lines.pop().unwrap_or_default()
        } else {
            let mut joined = String::with_capacity(payload_bytes);
            for (idx, line) in self.data_lines.drain(..).enumerate() {
                if idx > 0 {
                    joined.push('\n');
                }
                joined.push_str(&line);
            }
            joined
        };
        let event = self.event.take();
        self.data_lines.clear();
        self.data_lines_bytes = 0;
        out.push(SseRecord::Event(SseEvent { event, data }));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{SseDecodeError, SseDecoder, SseDecoderOptions, SseEvent, SseRecord};

    fn decode_1byte(input: &[u8], include_comments: bool) -> Result<Vec<SseRecord>, SseDecodeError> {
        let mut dec = SseDecoder::with_options(SseDecoderOptions {
            include_comments,
            ..SseDecoderOptions::default()
        });
        let mut out = Vec::new();
        for b in input {
            dec.feed_into(std::slice::from_ref(b), &mut out)?;
        }
        dec.finish_into(&mut out)?;
        Ok(out)
    }

    #[test]
    fn handles_one_byte_splits_utf8_bom_and_line_endings() {
        let mut raw = vec![0xEF, 0xBB, 0xBF];
        raw.extend_from_slice("event: delta\r\ndata: 한글𐐀🚀\rdata:  second\r\r".as_bytes());
        raw.extend_from_slice(b"event: reset_me\nevent:\ndata:{\"a\":1}\n\n");
        raw.extend_from_slice(b"data\n\n");
        raw.extend_from_slice(b"event: final\ndata: eof_no_newline");

        let records = decode_1byte(&raw, false).expect("valid stream");
        assert_eq!(
            records,
            vec![
                SseRecord::Event(SseEvent {
                    event: Some("delta".into()),
                    data: "한글𐐀🚀\n second".into(),
                }),
                SseRecord::Event(SseEvent {
                    event: None,
                    data: "{\"a\":1}".into(),
                }),
                SseRecord::Event(SseEvent {
                    event: None,
                    data: String::new(),
                }),
                SseRecord::Event(SseEvent {
                    event: Some("final".into()),
                    data: "eof_no_newline".into(),
                }),
            ]
        );
    }

    #[test]
    fn preserves_pending_state_across_comments_and_replaces_invalid_utf8() {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"event: keep\n: ping\n:  spaced\n:\ttab\n");
        raw.extend_from_slice(b"data: ");
        raw.extend_from_slice(&[0xE0, 0x80, 0x61, 0xFF]);
        raw.extend_from_slice(b"\n: tail_eof");

        let records = decode_1byte(&raw, true).expect("comments enabled");
        assert_eq!(
            records,
            vec![
                SseRecord::Comment("ping".into()),
                SseRecord::Comment(" spaced".into()),
                SseRecord::Comment("\ttab".into()),
                SseRecord::Comment("tail_eof".into()),
                SseRecord::Event(SseEvent {
                    event: Some("keep".into()),
                    data: "\u{FFFD}\u{FFFD}a\u{FFFD}".into(),
                }),
            ]
        );
    }

    #[test]
    fn enforces_custom_max_event_bytes_boundary() {
        let opts = SseDecoderOptions {
            include_comments: false,
            max_event_bytes: 16,
        };
        let mut ok_dec = SseDecoder::with_options(opts);
        let ok = ok_dec
            .feed(b"event: long_event_name_over_16_bytes\ndata: 1234567890123456\n\n")
            .expect("exact 16 data bytes allowed");
        assert_eq!(ok.len(), 1);

        let mut fail_single = SseDecoder::with_options(opts);
        assert_eq!(
            fail_single.feed(b"data: 12345678901234567"),
            Err(SseDecodeError::EventTooLarge {
                max_bytes: 16,
                actual_bytes: 17,
            })
        );
        // Fail-closed after error.
        assert!(fail_single.finish().is_err());

        let mut fail_multi = SseDecoder::with_options(opts);
        assert_eq!(
            fail_multi.feed(b"data: 12345678\ndata: 12345678\n\n"),
            Err(SseDecodeError::EventTooLarge {
                max_bytes: 16,
                actual_bytes: 17,
            })
        );
    }
}
