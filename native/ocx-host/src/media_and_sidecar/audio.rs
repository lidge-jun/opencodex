//! Audio transcription validation and audio-specific auth rules (P14-46).
//!
//! Mirrors `src/server/audio-client.ts`, `src/server/audio-upstream.ts`,
//! `src/server/audio-transcriptions.ts`, `src/lib/audio-format.ts`,
//! and `src/lib/transcription-models.ts`.

use std::fmt::Write as _;

use sha2::{Digest, Sha256};

use crate::attestation::base64url_encode;
use crate::media_and_sidecar::videos::base64url_decode_canonical;
use crate::secret::constant_time_eq_bytes;

pub use super::audio_dictation::{
    DICTATION_FINALIZATION_MAX_MS, DICTATION_FRAME_MAX_BYTES, DICTATION_SESSION_MAX_MS,
    DictationFrameValidator,
};

pub const AUDIO_WEBSOCKET_PROTOCOL: &str = "opencodex-audio";
pub const KEY_PROTOCOL_PREFIX: &str = "opencodex-key.";
pub const AUDIO_PROTOCOL_HEADER_MAX_BYTES: usize = 8192;

pub const AUDIO_FILE_MAX_BYTES: usize = 25_000_000;
pub const AUDIO_BODY_MAX_BYTES: usize = 32 * 1024 * 1024;
pub const AUDIO_FIELD_MAX_BYTES: usize = 16 * 1024;
pub const AUDIO_RESPONSE_MAX_BYTES: usize = 2 * 1024 * 1024;
pub const AUDIO_TIMEOUT_MS: u64 = 120_000;
pub const LIST_MAX_ITEMS: usize = 100;
pub const AUDIO_SIGNATURE_BYTES: usize = 12;

pub const TRANSCRIPTION_MODEL: &str = "gpt-4o-transcribe";
pub const LIST_TRANSCRIPTION_MODEL: &str = "gpt-transcribe";
pub const GEMINI_TRANSCRIPTION_MODEL: &str = "gemini-transcribe-1";

const TRANSCRIPTION_MODELS: &[&str] = &[
    TRANSCRIPTION_MODEL,
    "gpt-4o-mini-transcribe",
    "whisper-1",
    LIST_TRANSCRIPTION_MODEL,
    GEMINI_TRANSCRIPTION_MODEL,
];
const LIST_FIELD_MODELS: &[&str] = &[LIST_TRANSCRIPTION_MODEL, GEMINI_TRANSCRIPTION_MODEL];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfiguredApiKey {
    pub id: String,
    pub secret: String,
    pub disabled: bool,
    pub expires_at_ms: Option<i64>,
    pub pending_rotation_secret: Option<String>,
    pub pending_rotation_expires_at_ms: Option<i64>,
}

impl ConfiguredApiKey {
    pub fn matches_secret(&self, candidate: &str, now_ms: i64) -> bool {
        if self.disabled {
            return false;
        }
        if let Some(exp) = self.expires_at_ms
            && now_ms >= exp
        {
            return false;
        }
        if constant_time_eq_bytes(self.secret.as_bytes(), candidate.as_bytes()) {
            return true;
        }
        if let Some(rot) = &self.pending_rotation_secret
            && self
                .pending_rotation_expires_at_ms
                .is_none_or(|exp| now_ms < exp)
        {
            return constant_time_eq_bytes(rot.as_bytes(), candidate.as_bytes());
        }
        false
    }
}

#[derive(Debug, Clone, Default)]
pub struct AudioAuthConfig {
    pub api_keys: Vec<ConfiguredApiKey>,
    pub env_token: Option<String>,
    pub platform_openai_key: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioCredentialSource {
    Dedicated,
    Bearer,
    XApiKey,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AudioAdmissionKind {
    Configured { key_id: String },
    Environment,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioAdmission {
    pub kind: AudioAdmissionKind,
    pub source: AudioCredentialSource,
    pub credential: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioClient {
    pub admission: AudioAdmission,
    pub owner: String,
    pub echoed_protocol: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AudioRequestHeaders {
    pub upgrade: Option<String>,
    pub sec_websocket_protocol: Option<String>,
    pub x_opencodex_api_key: Option<String>,
    pub authorization: Option<String>,
    pub x_api_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioError {
    pub status: u16,
    pub error_type: &'static str,
    pub message: String,
}

fn parse_bearer_token(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed.split_once(|c: char| c.is_ascii_whitespace())?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() || token.bytes().any(|b| b.is_ascii_whitespace() || b == b',') {
        return None;
    }
    Some(token)
}

fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn match_admission_secret(
    candidate: &str,
    source: AudioCredentialSource,
    cfg: &AudioAuthConfig,
    now_ms: i64,
) -> Option<AudioAdmission> {
    for key in &cfg.api_keys {
        if key.matches_secret(candidate, now_ms) {
            return Some(AudioAdmission {
                kind: AudioAdmissionKind::Configured {
                    key_id: key.id.clone(),
                },
                source,
                credential: candidate.to_string(),
            });
        }
    }
    if let Some(env_tok) = &cfg.env_token
        && !env_tok.is_empty()
        && constant_time_eq_bytes(env_tok.as_bytes(), candidate.as_bytes())
    {
        return Some(AudioAdmission {
            kind: AudioAdmissionKind::Environment,
            source,
            credential: candidate.to_string(),
        });
    }
    None
}

/// Audio-only admission matching `resolveAudioAdmission`: NEVER admits unauthenticated loopback,
/// and enforces strict header precedence without fallthrough when a higher header is invalid.
pub fn resolve_audio_admission(
    headers: &AudioRequestHeaders,
    cfg: &AudioAuthConfig,
    now_ms: i64,
) -> Option<AudioAdmission> {
    if let Some(raw) = &headers.x_opencodex_api_key {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return match_admission_secret(trimmed, AudioCredentialSource::Dedicated, cfg, now_ms);
        }
    }
    if let Some(raw) = &headers.authorization {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let token = parse_bearer_token(trimmed)?;
            return match_admission_secret(token, AudioCredentialSource::Bearer, cfg, now_ms);
        }
    }
    if let Some(raw) = &headers.x_api_key {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return match_admission_secret(trimmed, AudioCredentialSource::XApiKey, cfg, now_ms);
        }
    }
    None
}

/// Matches `resolveAudioClient` in `src/server/audio-client.ts`, including WebSocket
/// `opencodex-audio` + `opencodex-key.<base64url>` subprotocol carrier decoding.
pub fn resolve_audio_client(
    headers: &AudioRequestHeaders,
    cfg: &AudioAuthConfig,
    required: bool,
    explicit_openai_caller_auth: bool,
    now_ms: i64,
) -> Result<Option<AudioClient>, AudioError> {
    let mut effective = headers.clone();
    let mut echoed_protocol: Option<String> = None;
    let mut carrier = false;

    if effective
        .upgrade
        .as_deref()
        .is_some_and(|u| u.eq_ignore_ascii_case("websocket"))
    {
        let raw = effective.sec_websocket_protocol.as_deref().unwrap_or("");
        if raw.len() > AUDIO_PROTOCOL_HEADER_MAX_BYTES {
            return Err(AudioError {
                status: 400,
                error_type: "invalid_request_error",
                message: "Audio protocol header too large".into(),
            });
        }
        let tokens: Vec<&str> = raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let keys: Vec<&str> = tokens
            .iter()
            .copied()
            .filter(|v| v.starts_with(KEY_PROTOCOL_PREFIX))
            .collect();
        let markers: Vec<&str> = tokens
            .iter()
            .copied()
            .filter(|v| *v == AUDIO_WEBSOCKET_PROTOCOL)
            .collect();
        carrier = !keys.is_empty() || !markers.is_empty();
        if carrier {
            if keys.len() != 1 || markers.len() != 1 || tokens.len() != 2 {
                return Err(AudioError {
                    status: 400,
                    error_type: "invalid_request_error",
                    message: "Expected one audio protocol and one encoded client key".into(),
                });
            }
            let encoded = &keys[0][KEY_PROTOCOL_PREFIX.len()..];
            let decoded_bytes = base64url_decode_canonical(encoded).ok_or_else(|| AudioError {
                status: 400,
                error_type: "invalid_request_error",
                message: "Invalid audio client key encoding".into(),
            })?;
            let decoded_key = String::from_utf8(decoded_bytes).map_err(|_| AudioError {
                status: 400,
                error_type: "invalid_request_error",
                message: "Invalid audio client key encoding".into(),
            })?;
            if decoded_key.trim().is_empty() || base64url_encode(decoded_key.as_bytes()) != encoded
            {
                return Err(AudioError {
                    status: 400,
                    error_type: "invalid_request_error",
                    message: "Invalid audio client key encoding".into(),
                });
            }
            echoed_protocol = Some(AUDIO_WEBSOCKET_PROTOCOL.to_string());
            let has_explicit_header = effective.authorization.is_some()
                || effective.x_opencodex_api_key.is_some()
                || effective.x_api_key.is_some();
            if !has_explicit_header {
                effective.x_opencodex_api_key = Some(decoded_key);
            }
        }
    }

    let Some(admission) = resolve_audio_admission(&effective, cfg, now_ms) else {
        let bearer = effective
            .authorization
            .as_deref()
            .and_then(parse_bearer_token);
        let known_platform_bearer = bearer.is_some_and(|b| {
            cfg.platform_openai_key.as_deref().is_some_and(|pk| {
                !pk.is_empty() && constant_time_eq_bytes(b.as_bytes(), pk.as_bytes())
            })
        });
        let explicit = effective.x_opencodex_api_key.is_some()
            || effective.x_api_key.is_some()
            || (effective.authorization.is_some()
                && !known_platform_bearer
                && !explicit_openai_caller_auth);
        if required || carrier || explicit {
            return Err(AudioError {
                status: 401,
                error_type: "authentication_error",
                message: "opencodex API key required".into(),
            });
        }
        return Ok(None);
    };

    let owner = match &admission.kind {
        AudioAdmissionKind::Configured { key_id } => {
            serde_json::to_string(&("configured", key_id.as_str())).unwrap_or_default()
        }
        AudioAdmissionKind::Environment => {
            let digest = sha256_hex(admission.credential.trim());
            serde_json::to_string(&("environment", digest.as_str())).unwrap_or_default()
        }
    };

    Ok(Some(AudioClient {
        admission,
        owner,
        echoed_protocol,
    }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SniffedAudioFormat {
    pub extension: &'static str,
    pub mime_type: &'static str,
}

pub fn is_photo_file(head: &[u8]) -> bool {
    if head.len() < 12 || &head[4..8] != b"ftyp" {
        return false;
    }
    matches!(
        &head[8..12],
        b"heic"
            | b"heix"
            | b"heim"
            | b"heis"
            | b"hevc"
            | b"hevx"
            | b"hevm"
            | b"hevs"
            | b"mif1"
            | b"mif2"
            | b"miaf"
            | b"msf1"
            | b"avif"
            | b"avio"
            | b"avis"
            | b"crx "
    )
}

pub fn sniff_audio_format(head: &[u8]) -> Option<SniffedAudioFormat> {
    if head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WAVE" {
        return Some(SniffedAudioFormat {
            extension: ".wav",
            mime_type: "audio/wav",
        });
    }
    if head.len() >= 4 && &head[..4] == b"OggS" {
        return Some(SniffedAudioFormat {
            extension: ".ogg",
            mime_type: "audio/ogg",
        });
    }
    if head.len() >= 4 && &head[..4] == b"fLaC" {
        return Some(SniffedAudioFormat {
            extension: ".flac",
            mime_type: "audio/flac",
        });
    }
    if head.len() >= 12 && &head[4..8] == b"ftyp" && !is_photo_file(head) {
        return Some(SniffedAudioFormat {
            extension: ".m4a",
            mime_type: "audio/mp4",
        });
    }
    if head.len() >= 4 && &head[..4] == b"\x1a\x45\xdf\xa3" {
        return Some(SniffedAudioFormat {
            extension: ".webm",
            mime_type: "audio/webm",
        });
    }
    if (head.len() >= 3 && &head[..3] == b"ID3")
        || (head.len() >= 2
            && head[0] == 0xff
            && (head[1] & 0xe0) == 0xe0
            && ((head[1] >> 1) & 3) != 0)
    {
        return Some(SniffedAudioFormat {
            extension: ".mp3",
            mime_type: "audio/mpeg",
        });
    }
    None
}

fn is_valid_language_code(code: &str) -> bool {
    let mut parts = code.split('-');
    let Some(primary) = parts.next() else {
        return false;
    };
    if !(2..=3).contains(&primary.len()) || !primary.bytes().all(|b| b.is_ascii_lowercase()) {
        return false;
    }
    match (parts.next(), parts.next()) {
        (None, _) => true,
        (Some(sub), None) => {
            (2..=8).contains(&sub.len()) && sub.bytes().all(|b| b.is_ascii_alphanumeric())
        }
        (Some(_), Some(_)) => false,
    }
}

#[derive(Debug, Clone)]
pub struct TranscriptionValidationInput<'a> {
    pub file_bytes_head: &'a [u8],
    pub file_size: usize,
    pub model: &'a str,
    pub response_format: &'a str,
    pub prompt: Option<&'a str>,
    pub language: Option<&'a str>,
    pub keywords: &'a [String],
    pub languages: &'a [String],
}

pub fn validate_transcription_input(
    input: &TranscriptionValidationInput<'_>,
) -> Result<(), AudioError> {
    if input.file_size == 0 {
        return Err(AudioError {
            status: 400,
            error_type: "invalid_request_error",
            message: "A nonempty audio file is required".into(),
        });
    }
    if input.file_size > AUDIO_FILE_MAX_BYTES {
        return Err(AudioError {
            status: 413,
            error_type: "invalid_request_error",
            message: "Audio file exceeds 25,000,000 bytes".into(),
        });
    }
    if is_photo_file(input.file_bytes_head) {
        return Err(AudioError {
            status: 400,
            error_type: "invalid_request_error",
            message: "The file is a photo, not audio".into(),
        });
    }
    if !TRANSCRIPTION_MODELS.contains(&input.model) {
        return Err(AudioError {
            status: 400,
            error_type: "invalid_request_error",
            message: "Unsupported transcription model".into(),
        });
    }
    if input.response_format != "json" && input.response_format != "text" {
        return Err(AudioError {
            status: 400,
            error_type: "invalid_request_error",
            message: "response_format must be json or text".into(),
        });
    }
    if let Some(prompt) = input.prompt
        && prompt.len() > AUDIO_FIELD_MAX_BYTES
    {
        return Err(AudioError {
            status: 413,
            error_type: "invalid_request_error",
            message: "Audio text fields must be strings no larger than 16 KiB".into(),
        });
    }
    if input
        .language
        .is_some_and(|l| l.len() > AUDIO_FIELD_MAX_BYTES)
        || input
            .keywords
            .iter()
            .any(|k| k.len() > AUDIO_FIELD_MAX_BYTES)
        || input
            .languages
            .iter()
            .any(|l| l.len() > AUDIO_FIELD_MAX_BYTES)
    {
        return Err(AudioError {
            status: 413,
            error_type: "invalid_request_error",
            message: "Audio text fields must be strings no larger than 16 KiB".into(),
        });
    }
    if let Some(lang) = input.language
        && !is_valid_language_code(lang)
    {
        return Err(AudioError {
            status: 400,
            error_type: "invalid_request_error",
            message: "Invalid transcription language".into(),
        });
    }
    if input.keywords.len() > LIST_MAX_ITEMS || input.languages.len() > LIST_MAX_ITEMS {
        return Err(AudioError {
            status: 400,
            error_type: "invalid_request_error",
            message: format!(
                "keywords[] and languages[] accept at most {LIST_MAX_ITEMS} entries each"
            ),
        });
    }
    if !LIST_FIELD_MODELS.contains(&input.model) {
        if !input.keywords.is_empty() || !input.languages.is_empty() {
            return Err(AudioError {
                status: 400,
                error_type: "invalid_request_error",
                message: format!(
                    "keywords[] and languages[] require {LIST_TRANSCRIPTION_MODEL} or {GEMINI_TRANSCRIPTION_MODEL}"
                ),
            });
        }
    } else if input.model == LIST_TRANSCRIPTION_MODEL {
        if input.language.is_some() {
            return Err(AudioError {
                status: 400,
                error_type: "invalid_request_error",
                message: format!(
                    "{LIST_TRANSCRIPTION_MODEL} takes languages[] instead of language"
                ),
            });
        }
    } else {
        if input.prompt.is_some() {
            return Err(AudioError {
                status: 400,
                error_type: "invalid_request_error",
                message: format!("{} takes keywords[] instead of prompt", input.model),
            });
        }
        if input.language.is_some() && !input.languages.is_empty() {
            return Err(AudioError {
                status: 400,
                error_type: "invalid_request_error",
                message: format!("{} takes language or languages[], not both", input.model),
            });
        }
    }
    if input
        .keywords
        .iter()
        .any(|k| k.trim().is_empty() || k.bytes().any(|b| matches!(b, b'<' | b'>' | b'\r' | b'\n')))
    {
        return Err(AudioError {
            status: 400,
            error_type: "invalid_request_error",
            message: "Invalid transcription keyword".into(),
        });
    }
    if input.languages.iter().any(|l| !is_valid_language_code(l)) {
        return Err(AudioError {
            status: 400,
            error_type: "invalid_request_error",
            message: "Invalid transcription language".into(),
        });
    }
    Ok(())
}
