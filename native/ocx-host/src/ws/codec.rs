//! Pure-Rust `#![forbid(unsafe_code)]` RFC 6455 frame codec.

use std::fmt;
use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use bytes::BytesMut;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub use crate::ws::handshake::{
    MAX_HTTP_HANDSHAKE_BYTES, ParsedHttpHead, build_client_upgrade_request,
    build_server_upgrade_response, compute_accept_key, constant_time_eq, generate_ws_key,
    header_contains_token, is_valid_header_name, is_valid_header_value, is_valid_ws_key,
    read_http_head, validate_server_upgrade_response,
};

const MAX_CONTROL_PAYLOAD_BYTES: usize = 125;
const DEFAULT_CHUNK_CAP_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_MESSAGE_CAP_BYTES: usize = 50 * 1024 * 1024;
const DEFAULT_WRITE_BUFFER_CAP_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Server,
    Client,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opcode {
    Continuation = 0x0,
    Text = 0x1,
    Binary = 0x2,
    Close = 0x8,
    Ping = 0x9,
    Pong = 0xA,
}

impl Opcode {
    fn from_u8(raw: u8) -> Option<Self> {
        match raw {
            0x0 => Some(Self::Continuation),
            0x1 => Some(Self::Text),
            0x2 => Some(Self::Binary),
            0x8 => Some(Self::Close),
            0x9 => Some(Self::Ping),
            0xA => Some(Self::Pong),
            _ => None,
        }
    }

    pub fn is_control(self) -> bool {
        matches!(self, Self::Close | Self::Ping | Self::Pong)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloseFrame {
    pub code: u16,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsMessage {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close(Option<CloseFrame>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameLimits {
    pub max_frame_bytes: usize,
    pub max_message_bytes: usize,
    pub max_outbound_frame_bytes: usize,
    pub max_write_buffer_bytes: usize,
}

impl Default for FrameLimits {
    fn default() -> Self {
        Self {
            max_frame_bytes: DEFAULT_MESSAGE_CAP_BYTES,
            max_message_bytes: DEFAULT_MESSAGE_CAP_BYTES,
            max_outbound_frame_bytes: DEFAULT_WRITE_BUFFER_CAP_BYTES,
            max_write_buffer_bytes: DEFAULT_WRITE_BUFFER_CAP_BYTES,
        }
    }
}

impl FrameLimits {
    pub fn upstream_default() -> Self {
        Self {
            max_frame_bytes: DEFAULT_CHUNK_CAP_BYTES,
            max_message_bytes: DEFAULT_WRITE_BUFFER_CAP_BYTES,
            max_outbound_frame_bytes: DEFAULT_CHUNK_CAP_BYTES,
            max_write_buffer_bytes: DEFAULT_WRITE_BUFFER_CAP_BYTES,
        }
    }
}

#[derive(Debug)]
pub enum WsCodecError {
    Io(io::Error),
    UnexpectedEof,
    Protocol(&'static str),
    InvalidUtf8,
    FrameTooLarge { len: usize, max: usize },
    MessageTooLarge { len: usize, max: usize },
    WriteBufferExceeded { attempted: usize, max: usize },
    HandshakeRejected { status: u16, reason: String },
    InvalidHandshake(&'static str),
    EntropyFailure,
}

impl fmt::Display for WsCodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "websocket I/O error: {err}"),
            Self::UnexpectedEof => write!(f, "websocket unexpected EOF"),
            Self::Protocol(msg) => write!(f, "websocket protocol error: {msg}"),
            Self::InvalidUtf8 => write!(f, "websocket invalid UTF-8 payload"),
            Self::FrameTooLarge { len, max } => {
                write!(f, "websocket frame size {len} exceeds limit {max}")
            }
            Self::MessageTooLarge { len, max } => {
                write!(f, "websocket message size {len} exceeds limit {max}")
            }
            Self::WriteBufferExceeded { attempted, max } => {
                write!(
                    f,
                    "websocket write buffer size {attempted} exceeds limit {max}"
                )
            }
            Self::HandshakeRejected { status, reason } => {
                write!(f, "websocket upgrade rejected with HTTP {status}: {reason}")
            }
            Self::InvalidHandshake(msg) => write!(f, "invalid websocket handshake: {msg}"),
            Self::EntropyFailure => write!(f, "OS CSPRNG failure"),
        }
    }
}

impl std::error::Error for WsCodecError {}

impl From<io::Error> for WsCodecError {
    fn from(err: io::Error) -> Self {
        if err.kind() == io::ErrorKind::UnexpectedEof {
            Self::UnexpectedEof
        } else {
            Self::Io(err)
        }
    }
}

struct InProgressFrame {
    fin: bool,
    opcode: Opcode,
    mask: Option<[u8; 4]>,
    payload_len: usize,
    payload: Vec<u8>,
}

/// Framed RFC 6455 stream with explicit frame, message, and write-buffer caps.
pub struct WsStream<S> {
    io: S,
    role: Role,
    limits: FrameLimits,
    read_buf: BytesMut,
    write_buf: BytesMut,
    in_progress: Option<InProgressFrame>,
    frag_opcode: Option<Opcode>,
    frag_buf: Vec<u8>,
    bytes_written: Arc<AtomicU64>,
    close_sent: bool,
    close_received: bool,
}

impl<S> WsStream<S> {
    pub fn new(io: S, role: Role, limits: FrameLimits, leftover: Vec<u8>) -> Self {
        let mut read_buf = BytesMut::with_capacity(leftover.len().max(4096));
        read_buf.extend_from_slice(&leftover);
        Self {
            io,
            role,
            limits,
            read_buf,
            write_buf: BytesMut::new(),
            in_progress: None,
            frag_opcode: None,
            frag_buf: Vec::new(),
            bytes_written: Arc::new(AtomicU64::new(0)),
            close_sent: false,
            close_received: false,
        }
    }

    pub fn limits(&self) -> FrameLimits {
        self.limits
    }

    pub fn buffered_write_bytes(&self) -> usize {
        self.write_buf.len()
    }

    pub fn total_bytes_written(&self) -> u64 {
        self.bytes_written.load(Ordering::Acquire)
    }

    pub fn close_sent(&self) -> bool {
        self.close_sent
    }

    pub fn close_received(&self) -> bool {
        self.close_received
    }

    pub fn queue_frame(&mut self, opcode: Opcode, payload: &[u8]) -> Result<(), WsCodecError> {
        if opcode.is_control() && payload.len() > MAX_CONTROL_PAYLOAD_BYTES {
            return Err(WsCodecError::FrameTooLarge {
                len: payload.len(),
                max: MAX_CONTROL_PAYLOAD_BYTES,
            });
        }
        if payload.len() > self.limits.max_outbound_frame_bytes {
            return Err(WsCodecError::FrameTooLarge {
                len: payload.len(),
                max: self.limits.max_outbound_frame_bytes,
            });
        }
        let mask = match self.role {
            Role::Client => {
                let mut m = [0u8; 4];
                getrandom::fill(&mut m).map_err(|_| WsCodecError::EntropyFailure)?;
                Some(m)
            }
            Role::Server => None,
        };
        let encoded_len = encoded_frame_len(payload.len(), mask.is_some());
        let attempted = self.write_buf.len().saturating_add(encoded_len);
        if attempted > self.limits.max_write_buffer_bytes {
            return Err(WsCodecError::WriteBufferExceeded {
                attempted,
                max: self.limits.max_write_buffer_bytes,
            });
        }
        encode_frame_into(&mut self.write_buf, true, opcode, payload, mask);
        if opcode == Opcode::Close {
            self.close_sent = true;
        }
        Ok(())
    }

    pub fn queue_text(&mut self, text: &str) -> Result<(), WsCodecError> {
        self.queue_frame(Opcode::Text, text.as_bytes())
    }

    pub fn queue_ping(&mut self, payload: &[u8]) -> Result<(), WsCodecError> {
        self.queue_frame(Opcode::Ping, payload)
    }

    pub fn queue_pong(&mut self, payload: &[u8]) -> Result<(), WsCodecError> {
        self.queue_frame(Opcode::Pong, payload)
    }

    pub fn queue_close(&mut self, code: u16, reason: &str) -> Result<(), WsCodecError> {
        let mut payload = Vec::with_capacity(2 + reason.len());
        payload.extend_from_slice(&code.to_be_bytes());
        let truncated = truncate_utf8(reason, MAX_CONTROL_PAYLOAD_BYTES - 2);
        payload.extend_from_slice(truncated.as_bytes());
        self.queue_frame(Opcode::Close, &payload)
    }
}

impl<S: AsyncWrite + Unpin> WsStream<S> {
    pub async fn flush_writes(&mut self) -> Result<usize, WsCodecError> {
        let mut total = 0usize;
        while !self.write_buf.is_empty() {
            let n = self.io.write(&self.write_buf).await?;
            if n == 0 {
                return Err(WsCodecError::UnexpectedEof);
            }
            let _ = self.write_buf.split_to(n);
            self.bytes_written.fetch_add(n as u64, Ordering::AcqRel);
            total = total.saturating_add(n);
        }
        self.io.flush().await?;
        Ok(total)
    }

    pub async fn send_text(&mut self, text: &str) -> Result<usize, WsCodecError> {
        self.queue_text(text)?;
        self.flush_writes().await
    }

    pub async fn send_binary(&mut self, payload: &[u8]) -> Result<usize, WsCodecError> {
        self.queue_frame(Opcode::Binary, payload)?;
        self.flush_writes().await
    }

    pub async fn send_ping(&mut self, payload: &[u8]) -> Result<usize, WsCodecError> {
        self.queue_ping(payload)?;
        self.flush_writes().await
    }

    pub async fn send_pong(&mut self, payload: &[u8]) -> Result<usize, WsCodecError> {
        self.queue_pong(payload)?;
        self.flush_writes().await
    }

    pub async fn send_close(&mut self, code: u16, reason: &str) -> Result<usize, WsCodecError> {
        self.queue_close(code, reason)?;
        self.flush_writes().await
    }
}

struct RawFrame {
    fin: bool,
    opcode: Opcode,
    payload: Vec<u8>,
}

impl<S: AsyncRead + Unpin> WsStream<S> {
    /// Reads one complete RFC 6455 message, reassembling fragments and passing
    /// through interleaved control frames.
    pub async fn read_message(&mut self) -> Result<Option<WsMessage>, WsCodecError> {
        loop {
            let Some(frame) = self.read_raw_frame().await? else {
                return Ok(None);
            };
            if frame.opcode.is_control() {
                return match frame.opcode {
                    Opcode::Ping => Ok(Some(WsMessage::Ping(frame.payload))),
                    Opcode::Pong => Ok(Some(WsMessage::Pong(frame.payload))),
                    Opcode::Close => {
                        self.close_received = true;
                        Ok(Some(WsMessage::Close(parse_close_payload(&frame.payload)?)))
                    }
                    _ => Err(WsCodecError::Protocol("unexpected control opcode")),
                };
            }
            match frame.opcode {
                Opcode::Text | Opcode::Binary => {
                    if self.frag_opcode.is_some() {
                        return Err(WsCodecError::Protocol(
                            "new data frame while fragmented message is active",
                        ));
                    }
                    if frame.fin {
                        return finish_data_message(frame.opcode, frame.payload).map(Some);
                    }
                    if frame.payload.len() > self.limits.max_message_bytes {
                        return Err(WsCodecError::MessageTooLarge {
                            len: frame.payload.len(),
                            max: self.limits.max_message_bytes,
                        });
                    }
                    self.frag_opcode = Some(frame.opcode);
                    self.frag_buf = frame.payload;
                }
                Opcode::Continuation => {
                    let Some(opcode) = self.frag_opcode else {
                        return Err(WsCodecError::Protocol(
                            "continuation frame without active fragmented message",
                        ));
                    };
                    let next_len = self.frag_buf.len().saturating_add(frame.payload.len());
                    if next_len > self.limits.max_message_bytes {
                        self.frag_opcode = None;
                        self.frag_buf.clear();
                        return Err(WsCodecError::MessageTooLarge {
                            len: next_len,
                            max: self.limits.max_message_bytes,
                        });
                    }
                    self.frag_buf.extend_from_slice(&frame.payload);
                    if frame.fin {
                        self.frag_opcode = None;
                        let data = std::mem::take(&mut self.frag_buf);
                        return finish_data_message(opcode, data).map(Some);
                    }
                }
                _ => return Err(WsCodecError::Protocol("invalid data opcode")),
            }
        }
    }

    async fn read_raw_frame(&mut self) -> Result<Option<RawFrame>, WsCodecError> {
        // Cancel-safe: header and partial payload remain stored on `self` across `.await`.
        if self.in_progress.is_none() {
            if !self.ensure_bytes(2, true).await? {
                return Ok(None);
            }
            let b0 = self.read_buf[0];
            let b1 = self.read_buf[1];
            let fin = (b0 & 0x80) != 0;
            if (b0 & 0x70) != 0 {
                return Err(WsCodecError::Protocol(
                    "non-zero RSV bits without extension",
                ));
            }
            let opcode = Opcode::from_u8(b0 & 0x0f)
                .ok_or(WsCodecError::Protocol("unknown websocket opcode"))?;
            let masked = (b1 & 0x80) != 0;
            match self.role {
                Role::Server if !masked => {
                    return Err(WsCodecError::Protocol("client frame must be masked"));
                }
                Role::Client if masked => {
                    return Err(WsCodecError::Protocol("server frame must not be masked"));
                }
                _ => {}
            }
            if opcode.is_control() && !fin {
                return Err(WsCodecError::Protocol(
                    "control frame must not be fragmented",
                ));
            }

            let len_code = b1 & 0x7f;
            let ext_len_bytes = match len_code {
                0..=125 => 0,
                126 => 2,
                127 => 8,
                _ => unreachable!(),
            };
            let header_len = 2 + ext_len_bytes + if masked { 4 } else { 0 };
            self.ensure_bytes(header_len, false).await?;

            let payload_len_u64: u64 = match len_code {
                0..=125 => u64::from(len_code),
                126 => u64::from(u16::from_be_bytes([self.read_buf[2], self.read_buf[3]])),
                127 => {
                    let raw = u64::from_be_bytes([
                        self.read_buf[2],
                        self.read_buf[3],
                        self.read_buf[4],
                        self.read_buf[5],
                        self.read_buf[6],
                        self.read_buf[7],
                        self.read_buf[8],
                        self.read_buf[9],
                    ]);
                    if (raw & (1u64 << 63)) != 0 {
                        return Err(WsCodecError::Protocol(
                            "64-bit payload length must have MSB zero",
                        ));
                    }
                    raw
                }
                _ => unreachable!(),
            };

            let payload_len =
                usize::try_from(payload_len_u64).map_err(|_| WsCodecError::FrameTooLarge {
                    len: usize::MAX,
                    max: self.limits.max_frame_bytes,
                })?;
            if opcode.is_control() && payload_len > MAX_CONTROL_PAYLOAD_BYTES {
                return Err(WsCodecError::Protocol(
                    "control frame payload exceeds 125 bytes",
                ));
            }
            if payload_len > self.limits.max_frame_bytes {
                return Err(WsCodecError::FrameTooLarge {
                    len: payload_len,
                    max: self.limits.max_frame_bytes,
                });
            }
            let mask = if masked {
                let offset = 2 + ext_len_bytes;
                Some([
                    self.read_buf[offset],
                    self.read_buf[offset + 1],
                    self.read_buf[offset + 2],
                    self.read_buf[offset + 3],
                ])
            } else {
                None
            };
            let _ = self.read_buf.split_to(header_len);

            let mut payload = Vec::with_capacity(payload_len.min(64 * 1024));
            let from_buf = self.read_buf.len().min(payload_len);
            if from_buf > 0 {
                payload.extend_from_slice(&self.read_buf.split_to(from_buf));
            }
            self.in_progress = Some(InProgressFrame {
                fin,
                opcode,
                mask,
                payload_len,
                payload,
            });
        }

        let mut tmp = [0u8; 8192];
        loop {
            let remaining = {
                let frame = self.in_progress.as_ref().expect("in_progress set");
                frame.payload_len - frame.payload.len()
            };
            if remaining == 0 {
                break;
            }
            let to_read = remaining.min(tmp.len());
            let n = self.io.read(&mut tmp[..to_read]).await?;
            if n == 0 {
                return Err(WsCodecError::UnexpectedEof);
            }
            let frame = self.in_progress.as_mut().expect("in_progress set");
            frame.payload.extend_from_slice(&tmp[..n]);
        }

        let mut frame = self.in_progress.take().expect("in_progress set");
        if let Some(m) = frame.mask {
            for (i, byte) in frame.payload.iter_mut().enumerate() {
                *byte ^= m[i & 3];
            }
        }
        Ok(Some(RawFrame {
            fin: frame.fin,
            opcode: frame.opcode,
            payload: frame.payload,
        }))
    }

    async fn ensure_bytes(
        &mut self,
        needed: usize,
        allow_clean_eof: bool,
    ) -> Result<bool, WsCodecError> {
        let mut tmp = [0u8; 4096];
        while self.read_buf.len() < needed {
            let n = self.io.read(&mut tmp).await?;
            if n == 0 {
                if allow_clean_eof && self.read_buf.is_empty() {
                    return Ok(false);
                }
                return Err(WsCodecError::UnexpectedEof);
            }
            self.read_buf.extend_from_slice(&tmp[..n]);
        }
        Ok(true)
    }
}

fn finish_data_message(opcode: Opcode, payload: Vec<u8>) -> Result<WsMessage, WsCodecError> {
    match opcode {
        Opcode::Text => {
            let text = String::from_utf8(payload).map_err(|_| WsCodecError::InvalidUtf8)?;
            Ok(WsMessage::Text(text))
        }
        Opcode::Binary => Ok(WsMessage::Binary(payload)),
        _ => Err(WsCodecError::Protocol("unexpected non-data opcode")),
    }
}

fn parse_close_payload(payload: &[u8]) -> Result<Option<CloseFrame>, WsCodecError> {
    if payload.is_empty() {
        return Ok(None);
    }
    if payload.len() == 1 {
        return Err(WsCodecError::Protocol("close payload length cannot be 1"));
    }
    let code = u16::from_be_bytes([payload[0], payload[1]]);
    if !matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999) {
        return Err(WsCodecError::Protocol("invalid RFC 6455 close status code"));
    }
    let reason = std::str::from_utf8(&payload[2..])
        .map_err(|_| WsCodecError::InvalidUtf8)?
        .to_owned();
    Ok(Some(CloseFrame { code, reason }))
}

fn encoded_frame_len(payload_len: usize, masked: bool) -> usize {
    let ext = if payload_len < 126 {
        0
    } else if payload_len <= u16::MAX as usize {
        2
    } else {
        8
    };
    2 + ext + if masked { 4 } else { 0 } + payload_len
}

fn encode_frame_into(
    dst: &mut BytesMut,
    fin: bool,
    opcode: Opcode,
    payload: &[u8],
    mask: Option<[u8; 4]>,
) {
    let b0 = (if fin { 0x80 } else { 0 }) | (opcode as u8);
    let mask_bit = if mask.is_some() { 0x80 } else { 0 };
    dst.reserve(encoded_frame_len(payload.len(), mask.is_some()));
    dst.extend_from_slice(&[b0]);
    if payload.len() < 126 {
        dst.extend_from_slice(&[mask_bit | (payload.len() as u8)]);
    } else if payload.len() <= u16::MAX as usize {
        dst.extend_from_slice(&[mask_bit | 126]);
        dst.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        dst.extend_from_slice(&[mask_bit | 127]);
        dst.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    if let Some(m) = mask {
        dst.extend_from_slice(&m);
        for (i, &b) in payload.iter().enumerate() {
            dst.extend_from_slice(&[b ^ m[i & 3]]);
        }
    } else {
        dst.extend_from_slice(payload);
    }
}

fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}
