//! Images & Artifacts single-buffer bounded streaming, magic sniffing,
//! artifact ID validation, and pool admission checks (P14-45).
//!
//! Mirrors `src/images/artifacts.ts`, `src/lib/bounded-body.ts`, and `src/server/images.ts`.

use std::path::{Path, PathBuf};

use crate::secret::constant_time_eq_bytes;

pub use super::ssrf::{
    DestinationAssessment, DestinationKind, DnsResolver, ParsedUrl, PinnedAddress,
    ResolvedPublicDestination, assess_url_destination, classify_ip, classify_ipv4, classify_ipv6,
    parse_url_basic, pick_pinned_address, resolve_public_addresses, validate_public_https_download,
};

pub const MAX_DECODED_BYTES_PER_IMAGE: usize = 50 * 1024 * 1024;
pub const MAX_DECODED_BYTES_PER_RESPONSE: usize = 100 * 1024 * 1024;
pub const MAX_DOWNLOAD_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_ENCODED_BYTES_PER_IMAGE: usize = (MAX_DECODED_BYTES_PER_IMAGE * 4).div_ceil(3);
pub const IMAGES_RESPONSE_MAX_BYTES: usize = 100 * 1024 * 1024;
pub const MAX_VIDEO_DOWNLOAD_BYTES: usize = 200 * 1024 * 1024;
pub const MAX_VIDEO_BYTES_PER_TURN: usize = MAX_VIDEO_DOWNLOAD_BYTES * 3;
pub const ARTIFACT_HTTP_PREFIX: &str = "/v1/opencodex/artifacts";
pub const STRICT_IMAGE_MODEL_HEADER: &str = "x-opencodex-strict-image-model";
pub const STRICT_IMAGE_MODEL_RESPONSE_HEADER: &str = "x-opencodex-image-model";

/// Single-buffer bounded byte collector: grows ONE `Vec<u8>` up to `max_bytes` and never
/// duplicates the full payload across a chunk list + flattened copy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundedBytesResult {
    pub bytes: Vec<u8>,
    pub oversized: bool,
    pub chunks_pulled: usize,
}

pub fn read_bounded_chunks<I, C>(
    declared_content_length: Option<u64>,
    max_bytes: usize,
    chunks: I,
) -> BoundedBytesResult
where
    I: IntoIterator<Item = C>,
    C: AsRef<[u8]>,
{
    if let Some(declared) = declared_content_length
        && declared > max_bytes as u64
    {
        return BoundedBytesResult {
            bytes: Vec::new(),
            oversized: true,
            chunks_pulled: 0,
        };
    }
    let initial_cap = declared_content_length
        .and_then(|d| usize::try_from(d).ok())
        .map(|d| d.min(max_bytes).min(64 * 1024))
        .unwrap_or_else(|| max_bytes.min(64 * 1024));
    let mut retained = Vec::with_capacity(initial_cap);
    let mut pulled = 0usize;
    for chunk in chunks {
        pulled += 1;
        let slice = chunk.as_ref();
        if slice.is_empty() {
            continue;
        }
        if slice.len() > max_bytes.saturating_sub(retained.len()) {
            retained.clear();
            retained.shrink_to_fit();
            return BoundedBytesResult {
                bytes: Vec::new(),
                oversized: true,
                chunks_pulled: pulled,
            };
        }
        let needed = retained.len() + slice.len();
        if needed > retained.capacity() {
            let target = (retained.capacity().saturating_mul(2))
                .max(needed)
                .min(max_bytes);
            retained.reserve_exact(target - retained.len());
        }
        retained.extend_from_slice(slice);
    }
    BoundedBytesResult {
        bytes: retained,
        oversized: false,
        chunks_pulled: pulled,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageExtension {
    Png,
    Jpg,
    Webp,
    Gif,
}

impl ImageExtension {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpg => "jpg",
            Self::Webp => "webp",
            Self::Gif => "gif",
        }
    }

    pub fn content_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Gif => "image/gif",
        }
    }
}

pub fn sniff_image_extension(bytes: &[u8]) -> Option<ImageExtension> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(ImageExtension::Png);
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some(ImageExtension::Jpg);
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageExtension::Webp);
    }
    if bytes.len() >= 4 && &bytes[..4] == b"GIF8" {
        return Some(ImageExtension::Gif);
    }
    None
}

pub fn sniff_video_extension(bytes: &[u8]) -> Result<&'static str, &'static str> {
    if bytes.len() < 12 {
        return Err("video data too short for magic byte sniffing");
    }
    if &bytes[4..8] == b"ftyp" {
        return Ok("mp4");
    }
    if &bytes[..4] == b"\x1a\x45\xdf\xa3" {
        return Ok("webm");
    }
    Err("unrecognized video format — magic bytes do not match MP4 or WebM")
}

pub fn decode_standard_base64_strict(input: &str) -> Result<Vec<u8>, &'static str> {
    let normalized: String = input.chars().filter(|c| !c.is_whitespace()).collect();
    if normalized.is_empty() || !normalized.len().is_multiple_of(4) {
        return Err("inline image data is not valid base64");
    }
    let bytes = normalized.as_bytes();
    let pad = if bytes.ends_with(b"==") {
        2
    } else if bytes.ends_with(b"=") {
        1
    } else {
        0
    };
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3 - pad);
    for (idx, chunk) in bytes.chunks_exact(4).enumerate() {
        let is_last = (idx + 1) * 4 == bytes.len();
        let mut vals = [0u8; 4];
        let mut chunk_pad = 0usize;
        for (j, &b) in chunk.iter().enumerate() {
            if b == b'=' {
                if !is_last || j < 2 || (j == 2 && chunk[3] != b'=') {
                    return Err("inline image data is not valid base64");
                }
                chunk_pad += 1;
                vals[j] = 0;
            } else {
                vals[j] = match b {
                    b'A'..=b'Z' => b - b'A',
                    b'a'..=b'z' => b - b'a' + 26,
                    b'0'..=b'9' => b - b'0' + 52,
                    b'+' => 62,
                    b'/' => 63,
                    _ => return Err("inline image data is not valid base64"),
                };
            }
        }
        if chunk_pad == 1 && (vals[2] & 0x03) != 0 {
            return Err("inline image data is not valid base64");
        }
        if chunk_pad == 2 && (vals[1] & 0x0f) != 0 {
            return Err("inline image data is not valid base64");
        }
        out.push((vals[0] << 2) | (vals[1] >> 4));
        if chunk_pad < 2 {
            out.push((vals[1] << 4) | (vals[2] >> 2));
        }
        if chunk_pad == 0 {
            out.push((vals[2] << 6) | vals[3]);
        }
    }
    Ok(out)
}

pub fn decode_validated_image_base64(
    base64_data: &str,
) -> Result<(Vec<u8>, ImageExtension), String> {
    let normalized_len = base64_data
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .count();
    if normalized_len > MAX_ENCODED_BYTES_PER_IMAGE {
        return Err(format!(
            "inline image exceeds {MAX_DECODED_BYTES_PER_IMAGE} byte per-image cap"
        ));
    }
    let decoded = decode_standard_base64_strict(base64_data).map_err(str::to_string)?;
    if decoded.is_empty() {
        return Err("inline image data is empty after base64 decode".to_string());
    }
    if decoded.len() > MAX_DECODED_BYTES_PER_IMAGE {
        return Err(format!(
            "inline image exceeds {MAX_DECODED_BYTES_PER_IMAGE} byte per-image cap"
        ));
    }
    let ext = sniff_image_extension(&decoded).ok_or_else(|| {
        "unrecognized image format — magic bytes do not match PNG, JPEG, WebP, or GIF".to_string()
    })?;
    Ok((decoded, ext))
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ImageBudget {
    pub spent: usize,
}

impl ImageBudget {
    pub fn charge(&mut self, bytes: usize) -> Result<(), String> {
        if self.spent.saturating_add(bytes) > MAX_DECODED_BYTES_PER_RESPONSE {
            return Err(format!(
                "image response exceeds {MAX_DECODED_BYTES_PER_RESPONSE} byte per-response cap"
            ));
        }
        self.spent += bytes;
        Ok(())
    }
}

pub fn is_valid_artifact_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 206 {
        return false;
    }
    let Some((stem, ext)) = id.rsplit_once('.') else {
        return false;
    };
    if stem.is_empty() || stem.len() > 201 {
        return false;
    }
    let ext_lower = ext.to_ascii_lowercase();
    if !matches!(ext_lower.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif") {
        return false;
    }
    let bytes = stem.as_bytes();
    bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && !stem.contains("..")
}

pub fn resolve_safe_artifact_path(artifacts_dir: &Path, id: &str) -> Option<PathBuf> {
    if !is_valid_artifact_id(id) {
        return None;
    }
    Some(artifacts_dir.join(id))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForwardAccountMode {
    Pool,
    Direct,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyScopeRule {
    pub allowed_providers: Option<Vec<String>>,
    pub allowed_models: Option<Vec<String>>,
}

impl KeyScopeRule {
    pub fn allows(&self, provider: &str, model: Option<&str>) -> bool {
        if let Some(providers) = &self.allowed_providers
            && !providers.iter().any(|p| p == provider)
        {
            return false;
        }
        if let Some(models) = &self.allowed_models {
            let Some(m) = model else {
                return false;
            };
            if !models.iter().any(|allowed| allowed == m) {
                return false;
            }
        }
        true
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImagePoolAdmissionInput {
    pub requested_model: Option<String>,
    pub strict_model_header: Option<String>,
    pub caller_bearer: Option<String>,
    pub proxy_admission_secrets: Vec<String>,
    pub key_scope: Option<KeyScopeRule>,
    pub forward_provider_name: Option<String>,
    pub forward_mode: Option<ForwardAccountMode>,
    pub keyed_provider_name: Option<String>,
    pub cca_enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageAdmissionDecision {
    UseForwardPool {
        provider: String,
    },
    UseForwardDirect {
        provider: String,
    },
    UseKeyed {
        provider: String,
    },
    UseCca,
    Refuse {
        status: u16,
        error_type: &'static str,
        message: String,
    },
}

/// Evaluates Images route admission matching `src/server/images.ts` & `server-images-pool-admission.test.ts`.
pub fn evaluate_images_admission(input: &ImagePoolAdmissionInput) -> ImageAdmissionDecision {
    if let Some(raw_strict) = &input.strict_model_header {
        if raw_strict.trim() != "1" {
            return ImageAdmissionDecision::Refuse {
                status: 400,
                error_type: "invalid_request_error",
                message: format!("Invalid {STRICT_IMAGE_MODEL_HEADER} header."),
            };
        }
        if input
            .requested_model
            .as_deref()
            .is_none_or(|m| m.trim().is_empty())
        {
            return ImageAdmissionDecision::Refuse {
                status: 400,
                error_type: "invalid_request_error",
                message: "Strict image model enforcement requires an explicit model ID.".into(),
            };
        }
    }

    let caller_is_proxy_secret = input.caller_bearer.as_deref().is_some_and(|b| {
        input
            .proxy_admission_secrets
            .iter()
            .any(|s| constant_time_eq_bytes(b.as_bytes(), s.as_bytes()))
    });

    let mut scope_denied = false;
    if let (Some(provider), Some(mode)) = (&input.forward_provider_name, input.forward_mode) {
        let direct_blocked = mode == ForwardAccountMode::Direct && caller_is_proxy_secret;
        if !direct_blocked {
            let scoped_ok = input
                .key_scope
                .as_ref()
                .is_none_or(|s| s.allows(provider, input.requested_model.as_deref()));
            if scoped_ok {
                return match mode {
                    ForwardAccountMode::Pool => ImageAdmissionDecision::UseForwardPool {
                        provider: provider.clone(),
                    },
                    ForwardAccountMode::Direct => ImageAdmissionDecision::UseForwardDirect {
                        provider: provider.clone(),
                    },
                };
            }
            scope_denied = true;
        }
    }

    if let Some(keyed) = &input.keyed_provider_name {
        let scoped_ok = input
            .key_scope
            .as_ref()
            .is_none_or(|s| s.allows(keyed, input.requested_model.as_deref()));
        if scoped_ok {
            return ImageAdmissionDecision::UseKeyed {
                provider: keyed.clone(),
            };
        }
        scope_denied = true;
    }

    if input.cca_enabled {
        if input.strict_model_header.is_some()
            && input.requested_model.as_deref() != Some("gemini-3.1-flash-image")
        {
            return ImageAdmissionDecision::Refuse {
                status: 400,
                error_type: "invalid_request_error",
                message: format!(
                    "Strict image model enforcement refused substitution: requested \"{}\" but route uses \"gemini-3.1-flash-image\".",
                    input.requested_model.as_deref().unwrap_or("")
                ),
            };
        }
        let scoped_ok = input
            .key_scope
            .as_ref()
            .is_none_or(|s| s.allows("google-antigravity", Some("gemini-3.1-flash-image")));
        if scoped_ok {
            return ImageAdmissionDecision::UseCca;
        }
        scope_denied = true;
    }

    if scope_denied {
        return ImageAdmissionDecision::Refuse {
            status: 403,
            error_type: "model_not_allowed_for_key",
            message: "API key is not allowed to use the selected image provider or model".into(),
        };
    }

    ImageAdmissionDecision::Refuse {
        status: 400,
        error_type: "invalid_request_error",
        message:
            "Built-in image generation needs an OpenAI upstream or Google Antigravity provider"
                .into(),
    }
}

/// Pre-send guard for Pool/Forward upstream bearer credentials (refuses control chars,
/// commas/whitespace, and any secret matching a proxy admission token).
pub fn validate_images_upstream_bearer(
    token: &str,
    proxy_admission_secrets: &[String],
) -> Result<(), &'static str> {
    if token.is_empty()
        || !token
            .bytes()
            .all(|b| (0x21..=0x7e).contains(&b) && b != b',')
    {
        return Err("image generation request failed forward credential validation");
    }
    if proxy_admission_secrets
        .iter()
        .any(|s| constant_time_eq_bytes(token.as_bytes(), s.as_bytes()))
    {
        return Err("image generation request failed forward credential validation");
    }
    Ok(())
}
