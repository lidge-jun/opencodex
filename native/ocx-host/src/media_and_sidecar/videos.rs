//! OpenAI Videos routes, create target resolution, public job allowlist sanitization,
//! and content relay validation (P14-61).
//!
//! Mirrors `src/server/videos.ts` and `src/lib/video-routes.ts`.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

pub use super::video_handle::{
    MAX_HANDLE_LENGTH, MAX_HANDLE_MODEL_BYTES, MAX_HANDLE_PROVIDER_BYTES, VIDEO_HANDLE_KEY_FILE,
    VIDEO_HANDLE_PREFIX, VideoAdmissionKind, VideoHandleClaims, base64url_decode_canonical,
    is_usable_upstream_video_id, load_or_create_video_handle_key, open_video_handle,
    seal_video_handle, seal_video_handle_with_nonce, video_handle_claims_error,
    video_handle_principal,
};

pub const VIDEO_CONTENT_MAX_BYTES: u64 = 200 * 1024 * 1024;
pub const MAX_INPUT_REFERENCE_BYTES: usize = 15 * 1024 * 1024;

const PUBLIC_STATUSES: &[&str] = &[
    "queued",
    "in_progress",
    "completed",
    "failed",
    "cancelled",
    "expired",
];
const PUBLIC_ERROR_CODES: &[&str] = &[
    "invalid_argument",
    "invalid_request",
    "permission_denied",
    "failed_precondition",
    "moderation_blocked",
    "content_policy_violation",
    "rate_limit_exceeded",
    "service_unavailable",
    "internal_error",
    "server_error",
    "timeout",
];
const ALLOWED_VARIANTS: &[&str] = &["video", "thumbnail", "spritesheet"];
const ALLOWED_CONTENT_TYPES: &[&str] = &[
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "image/png",
    "image/jpeg",
    "image/webp",
];
const ALLOWED_INPUT_REF_TYPES: &[&str] = &["image/png", "image/jpeg", "image/webp"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoRoute {
    Create,
    Retrieve { handle: String },
    Content { handle: String },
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

/// Matches `matchVideoRoute` in `src/lib/video-routes.ts`.
pub fn match_video_route(method: &str, pathname: &str) -> Option<VideoRoute> {
    if pathname == "/v1/videos" {
        return (method == "POST").then_some(VideoRoute::Create);
    }
    if method != "GET" {
        return None;
    }
    let rest = pathname.strip_prefix("/v1/videos/")?;
    if rest.is_empty() {
        return None;
    }
    let (raw_handle, is_content) = match rest.strip_suffix("/content") {
        Some(prefix) => (prefix, true),
        None => (rest, false),
    };
    if raw_handle.is_empty() || raw_handle.contains('/') {
        return None;
    }
    let handle = percent_decode_segment(raw_handle)?;
    Some(if is_content {
        VideoRoute::Content { handle }
    } else {
        VideoRoute::Retrieve { handle }
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoProviderRow {
    pub enabled: bool,
    pub paused: bool,
    pub video_api: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedVideoTarget {
    pub provider_name: String,
    pub model_id: Option<String>,
}

/// Resolves `<provider>/<model>` or bare model via `default_video_provider`, matching `resolveCreateTarget`.
pub fn resolve_video_create_target(
    providers: &BTreeMap<String, VideoProviderRow>,
    default_video_provider: Option<&str>,
    requested_model: Option<&str>,
) -> Result<ResolvedVideoTarget, (u16, &'static str, String)> {
    let (provider_name, model_id) = if let Some(model) = requested_model
        && let Some((prefix, rest)) = model.split_once('/')
    {
        if prefix.is_empty() || !providers.contains_key(prefix) {
            let preview: String = model.chars().take(80).collect();
            return Err((
                400,
                "invalid_request_error",
                format!(
                    "model \"{preview}\" names no configured provider; write <provider>/<model>"
                ),
            ));
        }
        let bare = (!rest.is_empty()).then(|| rest.to_string());
        (prefix.to_string(), bare)
    } else if let Some(default_p) = default_video_provider
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        (default_p.to_string(), requested_model.map(str::to_string))
    } else {
        return Err((
            400,
            "invalid_request_error",
            "no video provider: name one in model as <provider>/<model>, or set images.videoProvider"
                .into(),
        ));
    };

    let row = providers.get(&provider_name).ok_or_else(|| {
        (
            400,
            "invalid_request_error",
            format!("video provider \"{provider_name}\" is not configured"),
        )
    })?;
    if !row.enabled {
        return Err((
            400,
            "invalid_request_error",
            format!("video provider \"{provider_name}\" is disabled"),
        ));
    }
    if row.paused {
        return Err((
            403,
            "permission_error",
            format!("video provider \"{provider_name}\" is paused"),
        ));
    }
    if row.video_api.as_deref() != Some("openai") {
        return Err((
            400,
            "invalid_request_error",
            format!(
                "video provider \"{provider_name}\" does not serve the OpenAI Videos API; set \"videoApi\": \"openai\" on it"
            ),
        ));
    }
    if let Some(err) = video_handle_claims_error(&provider_name, model_id.as_deref()) {
        return Err((400, "invalid_request_error", err));
    }
    Ok(ResolvedVideoTarget {
        provider_name,
        model_id,
    })
}

pub fn validate_video_content_variant(variant: Option<&str>) -> Result<(), &'static str> {
    if let Some(v) = variant
        && !ALLOWED_VARIANTS.contains(&v)
    {
        return Err("variant must be video, thumbnail or spritesheet");
    }
    Ok(())
}

pub fn sanitize_video_content_type(upstream_content_type: Option<&str>) -> &'static str {
    let media = upstream_content_type
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    ALLOWED_CONTENT_TYPES
        .iter()
        .copied()
        .find(|allowed| *allowed == media)
        .unwrap_or("application/octet-stream")
}

pub fn validate_input_reference(content_type: &str, size_bytes: usize) -> Result<(), &'static str> {
    let media = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !ALLOWED_INPUT_REF_TYPES.contains(&media.as_str()) {
        return Err("input_reference must be a PNG, JPEG or WebP image");
    }
    if size_bytes > MAX_INPUT_REFERENCE_BYTES {
        return Err("input_reference image is too large");
    }
    Ok(())
}

fn is_safe_seconds(s: &str) -> bool {
    (1..=4).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_safe_size(s: &str) -> bool {
    let Some((w, h)) = s.split_once('x') else {
        return false;
    };
    (2..=5).contains(&w.len())
        && (2..=5).contains(&h.len())
        && w.bytes().all(|b| b.is_ascii_digit())
        && h.bytes().all(|b| b.is_ascii_digit())
}

const SAFE_XAI_QUALITIES: &[&str] = &["low", "medium", "high", "auto"];
const SAFE_XAI_FIELDS: &[&str] = &[
    "image",
    "last_frame",
    "keyframes",
    "reference_images",
    "reference_audios",
    "quality",
    "aspect_ratio",
    "resolution",
    "duration",
];
const SAFE_XAI_RESOLUTIONS: &[&str] = &["480p", "720p", "1080p"];

fn is_short_decimal(s: &str) -> bool {
    let mut parts = s.split('.');
    let Some(whole) = parts.next() else {
        return false;
    };
    if !(1..=3).contains(&whole.len()) || !whole.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    match (parts.next(), parts.next()) {
        (None, _) => true,
        (Some(frac), None) => {
            (1..=3).contains(&frac.len()) && frac.bytes().all(|b| b.is_ascii_digit())
        }
        (Some(_), Some(_)) => false,
    }
}

/// Rebuilds ONLY the 5 allowlisted validation sentences from `src/images/xai-upstream-error.ts`.
pub fn safe_xai_error_detail(message: &str) -> Option<String> {
    let text = message.trim();
    if let Some(rest) = text
        .strip_prefix("This model only supports the following quality value(s): ")
        .and_then(|s| s.strip_suffix('.'))
    {
        let tokens: Vec<&str> = rest.split(", ").collect();
        if (1..=4).contains(&tokens.len()) && tokens.iter().all(|t| SAFE_XAI_QUALITIES.contains(t))
        {
            let mut dedup = std::collections::HashSet::new();
            if tokens.iter().all(|t| dedup.insert(*t)) {
                let canonical: Vec<&str> = SAFE_XAI_QUALITIES
                    .iter()
                    .copied()
                    .filter(|q| tokens.contains(q))
                    .collect();
                return Some(format!(
                    "This model only supports the following quality value(s): {}.",
                    canonical.join(", ")
                ));
            }
        }
        return None;
    }
    if let Some(field) = text
        .strip_prefix('`')
        .and_then(|s| s.strip_suffix("` is not supported for this model."))
        && SAFE_XAI_FIELDS.contains(&field)
    {
        return Some(format!("`{field}` is not supported for this model."));
    }
    if let Some(res) = text.strip_suffix(" video resolution is not available for this model.")
        && SAFE_XAI_RESOLUTIONS.contains(&res)
    {
        return Some(format!(
            "{res} video resolution is not available for this model."
        ));
    }
    if let Some(rest) = text
        .strip_prefix("Too many keyframes: ")
        .and_then(|s| s.strip_suffix('.'))
        && let Some((got, max)) = rest.split_once(". Maximum allowed is ")
        && (1..=2).contains(&got.len())
        && got.bytes().all(|b| b.is_ascii_digit())
        && (1..=2).contains(&max.len())
        && max.bytes().all(|b| b.is_ascii_digit())
    {
        return Some(format!(
            "Too many keyframes: {got}. Maximum allowed is {max}."
        ));
    }
    if let Some(rest) = text
        .strip_prefix("`keyframes` timestamp ")
        .and_then(|s| s.strip_suffix("s)."))
        && let Some((ts, clip)) = rest.split_once("s must be strictly inside the clip (0 < t < ")
        && is_short_decimal(ts)
        && is_short_decimal(clip)
    {
        return Some(format!(
            "`keyframes` timestamp {ts}s must be strictly inside the clip (0 < t < {clip}s)."
        ));
    }
    None
}

/// Allowlist-only public job serializer matching `publicVideoJob` in `src/server/videos.ts`.
pub fn sanitize_public_video_job(
    upstream_job: &Map<String, Value>,
    handle: &str,
    model: Option<&str>,
) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), Value::String(handle.to_string()));
    out.insert("object".into(), Value::String("video".to_string()));
    if let Some(m) = model {
        out.insert("model".into(), Value::String(m.to_string()));
    }
    for field in ["created_at", "completed_at", "expires_at"] {
        if let Some(v) = upstream_job.get(field) {
            if v.is_null() {
                out.insert(field.into(), Value::Null);
            } else if let Some(n) = v.as_u64()
                && n < (1u64 << 53)
            {
                out.insert(field.into(), Value::from(n));
            }
        }
    }
    if let Some(p) = upstream_job.get("progress").and_then(Value::as_f64)
        && p.is_finite()
    {
        let clamped = p.round().clamp(0.0, 100.0) as u64;
        out.insert("progress".into(), Value::from(clamped));
    }
    if let Some(status) = upstream_job.get("status").and_then(Value::as_str)
        && PUBLIC_STATUSES.contains(&status)
    {
        out.insert("status".into(), Value::String(status.to_string()));
    }
    match upstream_job.get("seconds") {
        Some(Value::String(s)) if is_safe_seconds(s) => {
            out.insert("seconds".into(), Value::String(s.clone()));
        }
        Some(Value::Number(n)) => {
            if let Some(u) = n.as_u64()
                && u < 10_000
            {
                out.insert("seconds".into(), Value::String(u.to_string()));
            }
        }
        _ => {}
    }
    if let Some(size) = upstream_job.get("size").and_then(Value::as_str)
        && is_safe_size(size)
    {
        out.insert("size".into(), Value::String(size.to_string()));
    }
    if let Some(err) = upstream_job.get("error") {
        if err.is_null() {
            out.insert("error".into(), Value::Null);
        } else if let Some(obj) = err.as_object() {
            let mut err_out = Map::new();
            if let Some(code) = obj.get("code").and_then(Value::as_str)
                && PUBLIC_ERROR_CODES.contains(&code)
            {
                err_out.insert("code".into(), Value::String(code.to_string()));
            }
            let safe_msg = obj
                .get("message")
                .and_then(Value::as_str)
                .and_then(safe_xai_error_detail)
                .unwrap_or_else(|| "video generation failed".to_string());
            err_out.insert("message".into(), json!(safe_msg));
            out.insert("error".into(), Value::Object(err_out));
        }
    }
    Value::Object(out)
}
