//! Streaming dictation WebSocket frame validator state machine (P14-46).
//!
//! Mirrors `createDictationFrameValidator` in `src/server/audio-dictation.ts`.

use serde_json::Value;

use crate::media_and_sidecar::images_artifacts::decode_standard_base64_strict;

pub const DICTATION_SESSION_MAX_MS: u64 = 600_000;
pub const DICTATION_FINALIZATION_MAX_MS: u64 = 60_000;
pub const DICTATION_FRAME_MAX_BYTES: usize = 64 * 1024;

fn is_bounded_str(val: &Value, max: usize) -> bool {
    val.as_str().is_some_and(|s| {
        !s.trim().is_empty() && s.len() <= max && !s.bytes().any(|b| b <= 0x1f || b == 0x7f)
    })
}

fn is_int_in_range(val: &Value, min: i64, max: i64) -> bool {
    val.as_i64().is_some_and(|n| (min..=max).contains(&n))
}

#[derive(Debug, Default)]
pub struct DictationFrameValidator {
    started: bool,
    closed: bool,
}

impl DictationFrameValidator {
    pub fn validate_text_frame(&mut self, frame: &str) -> bool {
        if self.closed || frame.len() > DICTATION_FRAME_MAX_BYTES {
            return false;
        }
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(frame) else {
            return false;
        };
        let Some(event_type) = map.get("type").and_then(Value::as_str) else {
            return false;
        };
        if event_type == "session.start" && !self.started {
            if !validate_session_start(&map) {
                return false;
            }
            self.started = true;
            return true;
        }
        if !self.started {
            return false;
        }
        match event_type {
            "audio.flush" => map.len() == 1,
            "session.close" => {
                if map.len() != 1 {
                    return false;
                }
                self.closed = true;
                true
            }
            "audio.append" => {
                if map.len() != 2 {
                    return false;
                }
                let Some(audio) = map.get("audio").and_then(Value::as_str) else {
                    return false;
                };
                if audio.is_empty() || audio.chars().any(char::is_whitespace) {
                    return false;
                }
                let Ok(decoded) = decode_standard_base64_strict(audio) else {
                    return false;
                };
                !decoded.is_empty() && decoded.len().is_multiple_of(2)
            }
            _ => false,
        }
    }
}

fn validate_session_start(map: &serde_json::Map<String, Value>) -> bool {
    const TOP_KEYS: &[&str] = &[
        "type",
        "config",
        "dictation_session_id",
        "attempt_id",
        "client_capabilities",
    ];
    if map.keys().any(|k| !TOP_KEYS.contains(&k.as_str())) {
        return false;
    }
    for key in ["dictation_session_id", "attempt_id"] {
        if let Some(v) = map.get(key)
            && !is_bounded_str(v, 128)
        {
            return false;
        }
    }
    if let Some(caps) = map.get("client_capabilities") {
        let Some(arr) = caps.as_array() else {
            return false;
        };
        if arr.len() > 1
            || arr
                .iter()
                .any(|v| v.as_str() != Some("server_stop_requested"))
        {
            return false;
        }
    }
    let Some(Value::Object(cfg)) = map.get("config") else {
        return false;
    };
    const CFG_KEYS: &[&str] = &[
        "input_audio_format",
        "sample_rate_hz",
        "num_channels",
        "max_buffer_size_bytes",
        "max_utterance_duration_ms",
        "session_ttl_ms",
        "provider_mode",
        "transcript_delivery_mode",
        "session_asset_mode",
        "language",
        "vad",
    ];
    if cfg.keys().any(|k| !CFG_KEYS.contains(&k.as_str())) {
        return false;
    }
    if let Some(v) = cfg.get("session_asset_mode")
        && v.as_str() != Some("none")
    {
        return false;
    }
    if let Some(v) = cfg.get("language")
        && !is_bounded_str(v, 64)
    {
        return false;
    }
    if cfg.get("input_audio_format").and_then(Value::as_str) != Some("pcm16")
        || cfg.get("num_channels").and_then(Value::as_i64) != Some(1)
        || !cfg
            .get("sample_rate_hz")
            .is_some_and(|v| is_int_in_range(v, 8000, 192000))
        || !cfg
            .get("max_buffer_size_bytes")
            .is_some_and(|v| is_int_in_range(v, 1, 4 * 1024 * 1024))
        || !cfg
            .get("max_utterance_duration_ms")
            .is_some_and(|v| is_int_in_range(v, 1, 30_000))
        || !cfg
            .get("session_ttl_ms")
            .is_some_and(|v| is_int_in_range(v, 1, DICTATION_SESSION_MAX_MS as i64))
        || !matches!(
            cfg.get("provider_mode").and_then(Value::as_str),
            Some("buffered" | "streaming_sse")
        )
        || !matches!(
            cfg.get("transcript_delivery_mode").and_then(Value::as_str),
            Some("final_only" | "segment" | "delta")
        )
    {
        return false;
    }
    let Some(Value::Object(vad)) = cfg.get("vad") else {
        return false;
    };
    const VAD_KEYS: &[&str] = &[
        "type",
        "threshold",
        "prefix_padding_ms",
        "silence_duration_ms",
    ];
    if vad.keys().any(|k| !VAD_KEYS.contains(&k.as_str()))
        || vad.get("type").and_then(Value::as_str) != Some("server_vad")
    {
        return false;
    }
    if let Some(t) = vad.get("threshold")
        && !t
            .as_f64()
            .is_some_and(|f| f.is_finite() && (0.0..=1.0).contains(&f))
    {
        return false;
    }
    if let Some(p) = vad.get("prefix_padding_ms")
        && !is_int_in_range(p, 0, 1000)
    {
        return false;
    }
    if let Some(s) = vad.get("silence_duration_ms")
        && !is_int_in_range(s, 0, 5000)
    {
        return false;
    }
    true
}
