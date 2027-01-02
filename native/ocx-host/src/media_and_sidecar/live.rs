//! Realtime Live Voice call bindings, key-revocation WS close code 4401,
//! and strict 32-pending-message / 1 MiB pending-byte queue caps (P14-47).
//!
//! Mirrors `src/server/live-call-bindings.ts`, `src/server/audio-live.ts`,
//! `src/server/audio-live-sessions.ts`, `src/server/index/live-sideband.ts`,
//! and `src/server/index/live-sideband-admission.ts`.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fmt::Write as _;

use serde_json::Value;

use crate::media_and_sidecar::audio::ConfiguredApiKey;
use crate::media_and_sidecar::images_artifacts::parse_url_basic;
use crate::secret::constant_time_eq_bytes;

pub const EXTERNAL_CALL_PREFIX: &str = "rtc_ocx_";
pub const LIVE_CALL_TTL_MS: i64 = 30 * 60_000;
pub const MAX_CALL_BINDINGS: usize = 1024;

pub const MAX_WS_FRAME_BYTES: usize = 50 * 1024 * 1024;
pub const LIVE_SIDEBAND_PENDING_MAX: usize = 32;
pub const LIVE_SIDEBAND_PENDING_BYTES_MAX: usize = 1024 * 1024;
pub const LIVE_SIDEBAND_UPSTREAM_OPEN_TIMEOUT_MS: u64 = 10_000;
pub const LIVE_SIDEBAND_ADMISSION_SWEEP_MS: u64 = 30_000;

pub const LIVE_SIDEBAND_REVOKED_CLOSE_CODE: u16 = 4401;
pub const LIVE_SIDEBAND_REVOKED_CLOSE_REASON: &str = "api key revoked";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveJoinStyle {
    FramelessPath,
    RealtimeQuery,
    LiveSession,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveCallBinding {
    pub owner: String,
    pub upstream_call_id: String,
    pub join_style: LiveJoinStyle,
    pub provider_name: String,
    pub model: Option<String>,
    pub account_id: Option<String>,
    pub chatgpt_account_id: Option<String>,
    pub keyed_credential_digest: Option<String>,
    pub caller_owned: bool,
    pub sideband_base_url: Option<String>,
}

struct BindingEntry {
    binding: LiveCallBinding,
    expires_at_ms: i64,
}

/// Caller-visible opaque alias registry (`rtc_ocx_<32-hex>`), bounded to 1024 entries
/// and 30-minute TTL with strict per-owner isolation.
#[derive(Default)]
pub struct LiveCallBindings {
    entries: HashMap<String, BindingEntry>,
}

impl LiveCallBindings {
    pub fn new() -> Self {
        Self::default()
    }

    fn prune(&mut self, now_ms: i64) {
        self.entries.retain(|_, v| v.expires_at_ms > now_ms);
    }

    pub fn has_capacity(&mut self, now_ms: i64) -> bool {
        self.prune(now_ms);
        self.entries.len() < MAX_CALL_BINDINGS
    }

    pub fn len(&mut self, now_ms: i64) -> usize {
        self.prune(now_ms);
        self.entries.len()
    }

    pub fn is_empty(&mut self, now_ms: i64) -> bool {
        self.len(now_ms) == 0
    }

    pub fn create(&mut self, binding: LiveCallBinding, now_ms: i64) -> Option<String> {
        if !self.has_capacity(now_ms) {
            return None;
        }
        let mut raw = [0u8; 16];
        getrandom::fill(&mut raw).ok()?;
        let mut id = String::with_capacity(EXTERNAL_CALL_PREFIX.len() + 32);
        id.push_str(EXTERNAL_CALL_PREFIX);
        for b in raw {
            let _ = write!(&mut id, "{b:02x}");
        }
        self.entries.insert(
            id.clone(),
            BindingEntry {
                binding,
                expires_at_ms: now_ms.saturating_add(LIVE_CALL_TTL_MS),
            },
        );
        Some(id)
    }

    pub fn get(&mut self, id: &str, owner: &str, now_ms: i64) -> Option<LiveCallBinding> {
        self.prune(now_ms);
        let entry = self.entries.get(id)?;
        if entry.binding.owner == owner {
            Some(entry.binding.clone())
        } else {
            None
        }
    }

    /// Resolves a binding for a specific route style: GPT-Live session aliases ONLY open
    /// on the `LiveSession` attach route, and vice versa.
    pub fn get_for_route(
        &mut self,
        id: &str,
        owner: &str,
        requested_style: LiveJoinStyle,
        now_ms: i64,
    ) -> Option<LiveCallBinding> {
        let binding = self.get(id, owner, now_ms)?;
        let req_is_session = requested_style == LiveJoinStyle::LiveSession;
        let bind_is_session = binding.join_style == LiveJoinStyle::LiveSession;
        if req_is_session != bind_is_session {
            return None;
        }
        Some(binding)
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

fn is_uuid_shape(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    for (i, b) in s.bytes().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_rtc_id_shape(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("rtc_") else {
        return false;
    };
    !rest.is_empty()
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn percent_decode_segment(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Parses an upstream `Location` header into a safe call ID (`rtc_*` or UUID, <= 128 chars).
pub fn upstream_live_call_id(location: Option<&str>) -> Option<String> {
    let loc = location?.trim();
    if loc.is_empty() || loc.len() > 4096 {
        return None;
    }
    let path = if loc.contains("://") {
        let parsed = parse_url_basic(loc)?;
        if (parsed.scheme != "http" && parsed.scheme != "https") || parsed.has_credentials {
            return None;
        }
        let after_scheme = loc.split_once("://")?.1;
        let path_start = after_scheme.find('/')?;
        let path_and_query = &after_scheme[path_start..];
        path_and_query
            .split(['?', '#'])
            .next()
            .unwrap_or(path_and_query)
    } else if let Some(rest) = loc.strip_prefix("//") {
        // Scheme-relative URL: reject credentials, parse host/path.
        let synthetic = format!("https://{rest}");
        let parsed = parse_url_basic(&synthetic)?;
        if parsed.has_credentials {
            return None;
        }
        let path_start = rest.find('/')?;
        let path_and_query = &rest[path_start..];
        path_and_query
            .split(['?', '#'])
            .next()
            .unwrap_or(path_and_query)
    } else {
        // Relative path: reject non-http(s) scheme prefixes like `javascript:` or `data:`.
        let before_slash = loc.split(['/', '?', '#']).next().unwrap_or(loc);
        if before_slash.contains(':') {
            return None;
        }
        loc.split(['?', '#']).next().unwrap_or(loc)
    };
    let raw_segment = path.trim_end_matches('/').rsplit('/').next()?;
    let segment = percent_decode_segment(raw_segment)?;
    if segment.is_empty() || segment.len() > 128 {
        return None;
    }
    if is_rtc_id_shape(&segment) || is_uuid_shape(&segment) {
        Some(segment)
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LivePendingFrame {
    Text(String),
    Binary(Vec<u8>),
}

impl LivePendingFrame {
    pub fn byte_len(&self) -> usize {
        match self {
            Self::Text(s) => s.len(),
            Self::Binary(b) => b.len(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LivePendingEnqueueResult {
    Queued,
    FrameTooLarge,
    TooManyFrames,
    TooManyBytes,
}

/// Bounded pre-open pending queue enforcing BOTH the 32-message cap AND the 1 MiB byte cap
/// (plus the 50 MiB single-frame ceiling).
#[derive(Debug, Default)]
pub struct LiveSidebandPendingQueue {
    frames: VecDeque<LivePendingFrame>,
    pending_bytes: usize,
}

impl LiveSidebandPendingQueue {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn enqueue(&mut self, frame: LivePendingFrame) -> LivePendingEnqueueResult {
        let frame_bytes = frame.byte_len();
        if frame_bytes > MAX_WS_FRAME_BYTES {
            return LivePendingEnqueueResult::FrameTooLarge;
        }
        if self.frames.len() >= LIVE_SIDEBAND_PENDING_MAX {
            return LivePendingEnqueueResult::TooManyFrames;
        }
        if frame_bytes > LIVE_SIDEBAND_PENDING_BYTES_MAX.saturating_sub(self.pending_bytes) {
            return LivePendingEnqueueResult::TooManyBytes;
        }
        self.pending_bytes += frame_bytes;
        self.frames.push_back(frame);
        LivePendingEnqueueResult::Queued
    }

    pub fn drain_all(&mut self) -> Vec<LivePendingFrame> {
        self.pending_bytes = 0;
        self.frames.drain(..).collect()
    }

    pub fn len(&self) -> usize {
        self.frames.len()
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    pub fn pending_bytes(&self) -> usize {
        self.pending_bytes
    }
}

/// RFC 6455 close code + 123-byte UTF-8 reason sanitizer matching `clientCloseForUpstream`.
pub fn client_close_for_upstream(code: u16, reason: &str) -> (u16, String) {
    let sendable = (1000..=1003).contains(&code)
        || (1007..=1011).contains(&code)
        || (3000..=4999).contains(&code);
    let mut out = String::new();
    let mut bytes = 0usize;
    for ch in reason.chars() {
        let len = ch.len_utf8();
        if bytes + len > 123 {
            break;
        }
        out.push(ch);
        bytes += len;
    }
    (if sendable { code } else { 1000 }, out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackedSidebandSession {
    pub session_id: u64,
    pub key_id: String,
    pub presented_secret: String,
    pub closed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidebandCloseDirective {
    pub session_id: u64,
    pub code: u16,
    pub reason: &'static str,
}

/// Tracks key-admitted live sideband sockets and enforces close code `4401` (`"api key revoked"`)
/// whenever a configured key is disabled, expired, deleted, or rotated away.
#[derive(Default)]
pub struct LiveSidebandAdmissionWatch {
    sessions: BTreeMap<u64, TrackedSidebandSession>,
}

impl LiveSidebandAdmissionWatch {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn track(
        &mut self,
        session_id: u64,
        key_id: impl Into<String>,
        presented_secret: impl Into<String>,
    ) {
        self.sessions.insert(
            session_id,
            TrackedSidebandSession {
                session_id,
                key_id: key_id.into(),
                presented_secret: presented_secret.into(),
                closed: false,
            },
        );
    }

    pub fn untrack(&mut self, session_id: u64) {
        self.sessions.remove(&session_id);
    }

    pub fn tracked_count(&self) -> usize {
        self.sessions.len()
    }

    fn key_still_admits(
        session: &TrackedSidebandSession,
        configured_keys: &[ConfiguredApiKey],
        now_ms: i64,
    ) -> bool {
        let Some(key) = configured_keys.iter().find(|k| k.id == session.key_id) else {
            return false;
        };
        if key.disabled {
            return false;
        }
        if let Some(exp) = key.expires_at_ms
            && now_ms >= exp
        {
            return false;
        }
        if constant_time_eq_bytes(key.secret.as_bytes(), session.presented_secret.as_bytes()) {
            return true;
        }
        if let Some(rot) = &key.pending_rotation_secret
            && key
                .pending_rotation_expires_at_ms
                .is_none_or(|exp| now_ms < exp)
        {
            return constant_time_eq_bytes(rot.as_bytes(), session.presented_secret.as_bytes());
        }
        false
    }

    /// Re-checks one socket before forwarding a client frame; emits close `4401` on revocation.
    pub fn check_session(
        &mut self,
        session_id: u64,
        configured_keys: &[ConfiguredApiKey],
        now_ms: i64,
    ) -> Result<(), SidebandCloseDirective> {
        let Some(session) = self.sessions.get_mut(&session_id) else {
            return Ok(());
        };
        if session.closed {
            return Err(SidebandCloseDirective {
                session_id,
                code: LIVE_SIDEBAND_REVOKED_CLOSE_CODE,
                reason: LIVE_SIDEBAND_REVOKED_CLOSE_REASON,
            });
        }
        if Self::key_still_admits(session, configured_keys, now_ms) {
            return Ok(());
        }
        session.closed = true;
        Err(SidebandCloseDirective {
            session_id,
            code: LIVE_SIDEBAND_REVOKED_CLOSE_CODE,
            reason: LIVE_SIDEBAND_REVOKED_CLOSE_REASON,
        })
    }

    /// Periodic 30 s sweep across all tracked sessions; returns close `4401` directives for revoked ones.
    pub fn sweep(
        &mut self,
        configured_keys: &[ConfiguredApiKey],
        now_ms: i64,
    ) -> Vec<SidebandCloseDirective> {
        let mut closures = Vec::new();
        for session in self.sessions.values_mut() {
            if session.closed {
                continue;
            }
            if !Self::key_still_admits(session, configured_keys, now_ms) {
                session.closed = true;
                closures.push(SidebandCloseDirective {
                    session_id: session.session_id,
                    code: LIVE_SIDEBAND_REVOKED_CLOSE_CODE,
                    reason: LIVE_SIDEBAND_REVOKED_CLOSE_REASON,
                });
            }
        }
        closures
    }
}

/// Validates a `POST /v1/live/sessions` JSON payload (rejects SIP, requires WebRTC + SDP + model).
pub fn validate_live_session_create_payload(
    payload: &Value,
) -> Result<String, (u16, &'static str, &'static str)> {
    let Some(obj) = payload.as_object() else {
        return Err((
            400,
            "invalid_request_error",
            "GPT-Live session creation requires session and transport objects",
        ));
    };
    let Some(session) = obj.get("session").and_then(Value::as_object) else {
        return Err((
            400,
            "invalid_request_error",
            "GPT-Live session creation requires session and transport objects",
        ));
    };
    let Some(transport) = obj.get("transport").and_then(Value::as_object) else {
        return Err((
            400,
            "invalid_request_error",
            "GPT-Live session creation requires session and transport objects",
        ));
    };
    let Some(model) = session.get("model").and_then(Value::as_str) else {
        return Err((
            400,
            "invalid_request_error",
            "GPT-Live session.model is required",
        ));
    };
    if model.trim().is_empty() {
        return Err((
            400,
            "invalid_request_error",
            "GPT-Live session.model is required",
        ));
    }
    match transport.get("type").and_then(Value::as_str) {
        Some("sip") => Err((
            400,
            "invalid_request_error",
            "SIP transport is not supported by OpenCodex",
        )),
        Some("webrtc") => {
            if transport
                .get("sdp")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
            {
                Ok(model.to_string())
            } else {
                Err((
                    400,
                    "invalid_request_error",
                    "GPT-Live session creation requires a WebRTC transport with an SDP offer",
                ))
            }
        }
        _ => Err((
            400,
            "invalid_request_error",
            "GPT-Live session creation requires a WebRTC transport with an SDP offer",
        )),
    }
}
