//! Pure request-compression policy decisions for NanoGPT large-body gzip and canonical ChatGPT Responses.
//! Mirrors `src/server/responses/request-compression.ts` and `src/lib/canonical-codex-url.ts`.

pub const MIN_COMPRESSIBLE_BODY_BYTES: usize = 1024;
pub const NANOGPT_AUTO_COMPRESSION_MIN_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_COMPRESSIBLE_BODY_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpstreamRequestCompression {
    Off,
    Gzip,
    Zstd,
}

impl UpstreamRequestCompression {
    pub fn parse(value: Option<&str>) -> Self {
        match value {
            Some("gzip") => Self::Gzip,
            Some("zstd") => Self::Zstd,
            _ => Self::Off,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompressionCodec {
    Gzip,
    Zstd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompressionDecision {
    None,
    Sync(CompressionCodec),
    Background(CompressionCodec),
}

/// True only for NanoGPT's canonical Chat and Responses endpoints:
/// `^https://(?:api\.)?nano-gpt\.com/api/v1/(?:chat/completions|responses)$`.
pub fn is_nanogpt_chat_responses_url(url: &str) -> bool {
    matches!(
        url,
        "https://nano-gpt.com/api/v1/chat/completions"
            | "https://nano-gpt.com/api/v1/responses"
            | "https://api.nano-gpt.com/api/v1/chat/completions"
            | "https://api.nano-gpt.com/api/v1/responses"
    )
}

/// True only for canonical ChatGPT Codex Responses / compact endpoints:
/// `^https://chatgpt\.com/backend-api/codex/responses(?:/compact)?$`.
pub fn is_canonical_codex_responses_url(url: &str) -> bool {
    matches!(
        url,
        "https://chatgpt.com/backend-api/codex/responses"
            | "https://chatgpt.com/backend-api/codex/responses/compact"
    )
}

/// Pure policy decision for outbound HTTP request body compression.
/// - NanoGPT Chat/Responses: automatic gzip (`Background(Gzip)`) for `4 MiB..=16 MiB` (unless
///   `content-encoding` is already set); outside that window returns `None`.
/// - Canonical ChatGPT Codex Responses:
///   - `> 16 MiB` up to `128 MiB`: `Background(codec)` where `None` config defaults to `Zstd`,
///     explicit `Off` disables compression.
///   - `1024..=16 MiB`: `Sync(codec)` when explicitly configured `Gzip` or `Zstd`.
///   - `< 1024` or `> 128 MiB` or already encoded: `None`.
/// - Any other destination: always `None`.
pub fn decide_request_compression(
    target_url: &str,
    body_utf8_bytes: usize,
    has_content_encoding: bool,
    configured: Option<UpstreamRequestCompression>,
) -> CompressionDecision {
    if has_content_encoding {
        return CompressionDecision::None;
    }
    if is_nanogpt_chat_responses_url(target_url) {
        return if (NANOGPT_AUTO_COMPRESSION_MIN_BYTES..=MAX_COMPRESSIBLE_BODY_BYTES)
            .contains(&body_utf8_bytes)
        {
            CompressionDecision::Background(CompressionCodec::Gzip)
        } else {
            CompressionDecision::None
        };
    }
    if !is_canonical_codex_responses_url(target_url) {
        return CompressionDecision::None;
    }
    if body_utf8_bytes > MAX_COMPRESSIBLE_BODY_BYTES {
        if body_utf8_bytes > MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES {
            return CompressionDecision::None;
        }
        return match configured {
            Some(UpstreamRequestCompression::Gzip) => {
                CompressionDecision::Background(CompressionCodec::Gzip)
            }
            Some(UpstreamRequestCompression::Zstd) | None => {
                CompressionDecision::Background(CompressionCodec::Zstd)
            }
            Some(UpstreamRequestCompression::Off) => CompressionDecision::None,
        };
    }
    if body_utf8_bytes < MIN_COMPRESSIBLE_BODY_BYTES {
        return CompressionDecision::None;
    }
    match configured.unwrap_or(UpstreamRequestCompression::Off) {
        UpstreamRequestCompression::Gzip => CompressionDecision::Sync(CompressionCodec::Gzip),
        UpstreamRequestCompression::Zstd => CompressionDecision::Sync(CompressionCodec::Zstd),
        UpstreamRequestCompression::Off => CompressionDecision::None,
    }
}
