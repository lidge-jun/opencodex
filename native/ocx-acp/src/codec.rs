//! Incremental NDJSON-RPC line decoder with UTF-8 BOM defense and hard memory ceilings.

use serde_json::Value;

use crate::protocol::{MAX_ACP_LINE_BYTES, MAX_ACP_TOTAL_BYTES};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodeError {
    LineLimitExceeded,
    TotalLimitExceeded,
    MalformedFrame,
}

/// Incremental NDJSON-RPC line decoder with UTF-8 BOM defense and hard memory ceilings.
#[derive(Debug, Default)]
pub struct NdjsonLineDecoder {
    buf: Vec<u8>,
    total_bytes: usize,
    saw_frame: bool,
}

impl NdjsonLineDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_initial_tail(tail: Vec<u8>, saw_frame: bool) -> Self {
        Self {
            buf: tail,
            total_bytes: 0,
            saw_frame,
        }
    }

    pub fn into_tail(self) -> Vec<u8> {
        self.buf
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) -> Result<Vec<Value>, DecodeError> {
        self.total_bytes = self.total_bytes.saturating_add(chunk.len());
        if self.total_bytes > MAX_ACP_TOTAL_BYTES {
            return Err(DecodeError::TotalLimitExceeded);
        }
        let mut frames = Vec::new();
        let mut start = 0;
        while start < chunk.len() {
            if let Some(rel) = chunk[start..].iter().position(|&b| b == b'\n') {
                let end = start + rel;
                let seg = &chunk[start..end];
                if self.buf.len().saturating_add(seg.len()) > MAX_ACP_LINE_BYTES {
                    return Err(DecodeError::LineLimitExceeded);
                }
                self.buf.extend_from_slice(seg);
                let line_bytes = std::mem::take(&mut self.buf);
                if let Some(frame) = self.decode_line(&line_bytes)? {
                    frames.push(frame);
                }
                start = end + 1;
            } else {
                let seg = &chunk[start..];
                if self.buf.len().saturating_add(seg.len()) > MAX_ACP_LINE_BYTES {
                    return Err(DecodeError::LineLimitExceeded);
                }
                self.buf.extend_from_slice(seg);
                break;
            }
        }
        Ok(frames)
    }

    pub fn finish(&mut self) -> Result<Option<Value>, DecodeError> {
        if self.buf.is_empty() {
            return Ok(None);
        }
        let line_bytes = std::mem::take(&mut self.buf);
        self.decode_line(&line_bytes)
    }

    fn decode_line(&mut self, raw: &[u8]) -> Result<Option<Value>, DecodeError> {
        if raw.len() > MAX_ACP_LINE_BYTES {
            return Err(DecodeError::LineLimitExceeded);
        }
        // Defensively strip UTF-8 BOM (0xEF 0xBB 0xBF) from line starts.
        let stripped = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(raw);
        let text = std::str::from_utf8(stripped).map_err(|_| DecodeError::MalformedFrame)?;
        let trimmed = text.trim_start_matches('\u{FEFF}').trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        match serde_json::from_str::<Value>(trimmed) {
            Ok(val) => {
                self.saw_frame = true;
                Ok(Some(val))
            }
            Err(_) => {
                if self.saw_frame || trimmed.starts_with('{') {
                    Err(DecodeError::MalformedFrame)
                } else {
                    // Banner line before the first JSON-RPC frame is tolerated.
                    Ok(None)
                }
            }
        }
    }
}
