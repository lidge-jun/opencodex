//! Byte-bounded SSE block framer matching `src/server/sse-frame-buffer.ts`.
//!
//! Also re-exports [`TerminalBoundary`], [`TerminalKind`], and [`BoundaryClose`]
//! from `crate::terminal_boundary`.

use std::fmt;

use crate::terminal_boundary::is_responses_terminal_block;
pub use crate::terminal_boundary::{BoundaryClose, TerminalBoundary, TerminalKind};

/// Matches `MAX_CLIENT_SSE_FRAME_BYTES` in `src/server/sse-frame-buffer.ts`.
pub const DEFAULT_MAX_SSE_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// Matches `maxSseFramesPerFeed` in `src/server/sse-frame-buffer.ts`.
pub fn max_sse_frames_per_feed(max_frame_bytes: usize) -> usize {
    max_frame_bytes.div_ceil(1024).max(1)
}

/// One framed SSE block along with its original delimiter bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub block: Vec<u8>,
    pub delimiter: &'static [u8],
    /// Late LF extending a previously dispatched CR delimiter; not a new event.
    pub continuation: bool,
}

/// Errors produced by [`SseFrameBuffer`] and [`TerminalBoundary`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseFrameError {
    InvalidLimit,
    FrameTooLarge { max_bytes: usize },
    FrameCountLimit { max_frames: usize },
}

impl fmt::Display for SseFrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidLimit => write!(f, "SSE frame buffer limit must be positive"),
            Self::FrameTooLarge { max_bytes } => {
                write!(f, "upstream SSE frame exceeded {max_bytes} bytes")
            }
            Self::FrameCountLimit { max_frames } => {
                write!(f, "upstream SSE chunk exceeded {max_frames} frame limit")
            }
        }
    }
}

impl std::error::Error for SseFrameError {}

/// Classify the bytes at `index` as an SSE blank-line delimiter.
///
/// Returns `Some(len)` when `index` starts a complete delimiter (`len > 0`) or
/// is not a delimiter (`Some(0)`), and `None` when more bytes are required.
pub fn sse_delimiter_length_at(
    index: usize,
    length: usize,
    byte_at: impl Fn(usize) -> u8,
) -> Option<usize> {
    let first = byte_at(index);
    if first != b'\n' && first != b'\r' {
        return Some(0);
    }
    let mut next = index + 1;
    if next >= length {
        return None;
    }
    if first == b'\r' && byte_at(next) == b'\n' {
        next += 1;
    }
    if next >= length {
        return None;
    }
    let second = byte_at(next);
    if second != b'\n' && second != b'\r' {
        return Some(0);
    }
    next += 1;
    if second == b'\r' && next < length && byte_at(next) == b'\n' {
        next += 1;
    }
    Some(next - index)
}

fn intern_delimiter(index: usize, len: usize, byte_at: impl Fn(usize) -> u8) -> &'static [u8] {
    let mut buf = [0u8; 4];
    for (offset, slot) in buf.iter_mut().take(len).enumerate() {
        *slot = byte_at(index + offset);
    }
    match &buf[..len] {
        b"\n" => b"\n",
        b"\n\n" => b"\n\n",
        b"\n\r" => b"\n\r",
        b"\n\r\n" => b"\n\r\n",
        b"\r\r" => b"\r\r",
        b"\r\r\n" => b"\r\r\n",
        b"\r\n\n" => b"\r\n\n",
        b"\r\n\r" => b"\r\n\r",
        b"\r\n\r\n" => b"\r\n\r\n",
        _ => b"\n\n",
    }
}

/// Byte-bounded SSE block framer matching `BoundedSseFrameBuffer`.
#[derive(Debug, Clone)]
pub struct SseFrameBuffer {
    max_frame_bytes: usize,
    max_frames_per_feed: usize,
    delimiter_tail: Vec<u8>,
    candidate: Vec<u8>,
    disposed: bool,
    pending_line_feed: bool,
}

impl Default for SseFrameBuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl SseFrameBuffer {
    pub fn new() -> Self {
        Self {
            max_frame_bytes: DEFAULT_MAX_SSE_FRAME_BYTES,
            max_frames_per_feed: max_sse_frames_per_feed(DEFAULT_MAX_SSE_FRAME_BYTES),
            delimiter_tail: Vec::new(),
            candidate: Vec::new(),
            disposed: false,
            pending_line_feed: false,
        }
    }

    pub fn try_new(max_frame_bytes: usize) -> Result<Self, SseFrameError> {
        if max_frame_bytes == 0 {
            return Err(SseFrameError::InvalidLimit);
        }
        Self::try_with_limits(max_frame_bytes, max_sse_frames_per_feed(max_frame_bytes))
    }

    pub fn try_with_limits(
        max_frame_bytes: usize,
        max_frames_per_feed: usize,
    ) -> Result<Self, SseFrameError> {
        if max_frame_bytes == 0 || max_frames_per_feed == 0 {
            return Err(SseFrameError::InvalidLimit);
        }
        Ok(Self {
            max_frame_bytes,
            max_frames_per_feed,
            delimiter_tail: Vec::new(),
            candidate: Vec::new(),
            disposed: false,
            pending_line_feed: false,
        })
    }

    pub fn max_frame_bytes(&self) -> usize {
        self.max_frame_bytes
    }

    pub fn max_frames_per_feed(&self) -> usize {
        self.max_frames_per_feed
    }

    /// Bytes currently retained for an unfinished frame, including any delimiter prefix.
    pub fn pending_bytes(&self) -> usize {
        self.candidate.len() + self.delimiter_tail.len()
    }

    pub fn is_disposed(&self) -> bool {
        self.disposed
    }

    pub fn dispose(&mut self) {
        if self.disposed {
            return;
        }
        self.clear();
        self.disposed = true;
    }

    /// Feed a raw byte chunk and extract every complete SSE block.
    ///
    /// Matches `BoundedSseFrameBuffer::feed`: if a committed Responses terminal
    /// frame was already completed earlier in the same chunk, trailing overflow
    /// in that chunk is discarded instead of retroactively failing the turn.
    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<SseFrame>, SseFrameError> {
        self.feed_with_terminal_pred(chunk, |frames| {
            frames
                .iter()
                .any(|frame| is_responses_terminal_block(&frame.block))
        })
    }

    /// Feed a raw byte chunk using a caller-supplied ordered terminal predicate
    /// for same-chunk overflow suppression (used by [`TerminalBoundary`] so its
    /// `typed_bare_seen` state governs overflow recovery).
    pub(crate) fn feed_with_terminal_pred(
        &mut self,
        chunk: &[u8],
        has_terminal: impl Fn(&[SseFrame]) -> bool,
    ) -> Result<Vec<SseFrame>, SseFrameError> {
        if self.disposed || chunk.is_empty() {
            return Ok(Vec::new());
        }

        let mut frames = Vec::new();
        let mut completed_frames = 0usize;
        let previous_tail = std::mem::take(&mut self.delimiter_tail);
        let tail_len = previous_tail.len();
        let total_len = tail_len + chunk.len();
        let byte_at = |idx: usize| -> u8 {
            if idx < tail_len {
                previous_tail[idx]
            } else {
                chunk[idx - tail_len]
            }
        };

        let mut index = 0usize;
        if self.pending_line_feed && byte_at(0) == b'\n' {
            frames.push(SseFrame {
                block: Vec::new(),
                delimiter: b"\n",
                continuation: true,
            });
            index = 1;
        }
        self.pending_line_feed = false;
        let mut retained_through = index;

        while index < total_len {
            let Some(delimiter_len) = sse_delimiter_length_at(index, total_len, byte_at) else {
                break;
            };
            if delimiter_len > 0 {
                if completed_frames >= self.max_frames_per_feed {
                    return self.finish_or_fail_after_terminal(
                        frames,
                        SseFrameError::FrameCountLimit {
                            max_frames: self.max_frames_per_feed,
                        },
                        &has_terminal,
                    );
                }
                if let Err(err) = self.retain_range(retained_through, index, &previous_tail, chunk)
                {
                    return self.finish_or_fail_after_terminal(frames, err, &has_terminal);
                }
                let block = self.take_candidate();
                let delimiter = intern_delimiter(index, delimiter_len, byte_at);
                frames.push(SseFrame {
                    block,
                    delimiter,
                    continuation: false,
                });
                completed_frames += 1;
                index += delimiter_len;
                self.pending_line_feed = index == total_len && byte_at(index - 1) == b'\r';
                retained_through = index;
                continue;
            }
            index += 1;
        }

        if let Err(err) = self.retain_range(retained_through, index, &previous_tail, chunk) {
            return self.finish_or_fail_after_terminal(frames, err, &has_terminal);
        }
        if index < total_len {
            self.delimiter_tail.reserve(total_len - index);
            for pos in index..total_len {
                self.delimiter_tail.push(byte_at(pos));
            }
        }
        Ok(frames)
    }

    /// Return any remaining unterminated block bytes at EOF and dispose the buffer.
    pub fn finish(&mut self) -> Result<Vec<u8>, SseFrameError> {
        if self.disposed {
            return Ok(Vec::new());
        }
        let tail = std::mem::take(&mut self.delimiter_tail);
        let result = self.retain(&tail).map(|()| self.take_candidate());
        self.clear();
        self.disposed = true;
        result
    }

    fn clear(&mut self) {
        self.delimiter_tail.clear();
        self.delimiter_tail.shrink_to_fit();
        self.candidate.clear();
        self.candidate.shrink_to_fit();
        self.pending_line_feed = false;
    }

    fn retain(&mut self, slice: &[u8]) -> Result<(), SseFrameError> {
        if slice.is_empty() {
            return Ok(());
        }
        let next_bytes = self.candidate.len().saturating_add(slice.len());
        if next_bytes > self.max_frame_bytes {
            self.clear();
            self.disposed = true;
            return Err(SseFrameError::FrameTooLarge {
                max_bytes: self.max_frame_bytes,
            });
        }
        self.candidate.extend_from_slice(slice);
        Ok(())
    }

    fn retain_range(
        &mut self,
        start: usize,
        end: usize,
        previous_tail: &[u8],
        chunk: &[u8],
    ) -> Result<(), SseFrameError> {
        if end <= start {
            return Ok(());
        }
        let tail_len = previous_tail.len();
        if start < tail_len {
            self.retain(&previous_tail[start..end.min(tail_len)])?;
        }
        if end > tail_len {
            let chunk_start = start.saturating_sub(tail_len);
            self.retain(&chunk[chunk_start..end - tail_len])?;
        }
        Ok(())
    }

    fn take_candidate(&mut self) -> Vec<u8> {
        if self.candidate.is_empty() {
            return Vec::new();
        }
        std::mem::take(&mut self.candidate)
    }

    fn finish_or_fail_after_terminal(
        &mut self,
        frames: Vec<SseFrame>,
        err: SseFrameError,
        has_terminal: &impl Fn(&[SseFrame]) -> bool,
    ) -> Result<Vec<SseFrame>, SseFrameError> {
        self.clear();
        self.disposed = true;
        if has_terminal(&frames) {
            Ok(frames)
        } else {
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{SseFrameBuffer, SseFrameError};

    #[test]
    fn accepts_exact_cap_split_delimiters_and_continuation_lf() {
        let mut buf = SseFrameBuffer::try_new(8).expect("valid limit");
        assert!(buf.feed(b"1234").unwrap().is_empty());
        assert!(buf.feed(b"5678\r").unwrap().is_empty());
        let frames = buf.feed(b"\r").unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].block, b"12345678");
        assert_eq!(frames[0].delimiter, b"\r\r");
        assert!(!frames[0].continuation);

        // Late LF extending trailing CR is emitted as a continuation frame.
        let cont = buf.feed(b"\nnext").unwrap();
        assert_eq!(cont.len(), 1);
        assert!(cont[0].continuation);
        assert_eq!(cont[0].delimiter, b"\n");
        assert_eq!(buf.finish().unwrap(), b"next");
    }

    #[test]
    fn enforces_byte_and_frame_count_caps_with_terminal_exception() {
        assert_eq!(
            SseFrameBuffer::try_new(0).err(),
            Some(SseFrameError::InvalidLimit)
        );

        let mut over = SseFrameBuffer::try_new(8).unwrap();
        assert_eq!(
            over.feed(b"123456789"),
            Err(SseFrameError::FrameTooLarge { max_bytes: 8 })
        );
        assert!(over.finish().unwrap().is_empty());

        let mut amp = SseFrameBuffer::try_new(4096).unwrap();
        assert_eq!(
            amp.feed(b"\n\n\n\n\n\n\n\n\n\n"),
            Err(SseFrameError::FrameCountLimit { max_frames: 4 })
        );

        let mut with_terminal = SseFrameBuffer::try_new(64).unwrap();
        let mut chunk = br#"data: {"type":"response.completed"}"#.to_vec();
        chunk.extend_from_slice(b"\n\n");
        chunk.extend_from_slice(&[b'x'; 65]);
        let frames = with_terminal.feed(&chunk).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].block, br#"data: {"type":"response.completed"}"#);
        assert!(with_terminal.is_disposed());
    }
}
