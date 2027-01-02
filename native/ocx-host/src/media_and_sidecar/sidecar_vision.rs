//! Vision sidecar image URL validation, recursion fence, and replay-gate isolation (P14-58).
//!
//! Mirrors `src/vision/routed-describe.ts`, `src/vision/image-rewrite.ts`,
//! and `src/vision/timeout-bounds.ts`.

use tokio_util::sync::CancellationToken;

use crate::media_and_sidecar::sidecar_search::{
    BoxFuture, SidecarBackendAvailability, SidecarBackendKind, TurnReplayGate,
    TurnReplaySealReason, run_outside_turn_replay,
};

pub const VISION_DESCRIBE_TERMINAL_HEADER: &str = "x-opencodex-vision-describe";
pub const DEFAULT_VISION_TIMEOUT_MS: u64 = 45_000;
pub const MIN_VISION_TIMEOUT_MS: u64 = 1;
pub const MAX_VISION_TIMEOUT_MS: u64 = 2_147_483_647;
pub const MAX_VISION_IMAGE_BYTES: usize = 20 * 1024 * 1024;
pub const IMAGE_OMITTED_TEXT: &str = "[image omitted: this model is text-only and the vision sidecar is unavailable (no ChatGPT login)]";

/// Validates a vision sidecar image URL (`data:image/{png,jpeg,jpg,webp,gif}` <= 20 MiB or `https://`).
pub fn validate_vision_image_url(url: &str) -> Result<(), String> {
    if let Some(rest) = url.strip_prefix("data:") {
        let Some((meta, data)) = rest.split_once(',') else {
            return Err("malformed data URL".into());
        };
        let (mime_raw, is_b64) = match meta.strip_suffix(";base64") {
            Some(m) => (m, true),
            None => (meta, false),
        };
        let mime = mime_raw.to_ascii_lowercase();
        if !matches!(
            mime.as_str(),
            "image/png" | "image/jpeg" | "image/jpg" | "image/webp" | "image/gif"
        ) {
            return Err(format!("unsupported image type \"{mime}\""));
        }
        if is_b64 {
            let approx_bytes = (data.len() * 3) / 4;
            if approx_bytes > MAX_VISION_IMAGE_BYTES {
                return Err(format!(
                    "image too large (~{}MB)",
                    approx_bytes / (1024 * 1024)
                ));
            }
        }
        return Ok(());
    }
    if url.starts_with("https://") {
        return Ok(());
    }
    Err("unsupported image URL scheme (expected data: or https:)".into())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VisionDescribeOutcome {
    pub text: String,
    pub error: Option<String>,
    pub sidecar_veto: Option<TurnReplaySealReason>,
}

pub trait VisionDescribeTransport: Send + Sync {
    fn describe_image<'a>(
        &'a self,
        image_url: String,
        context_text: String,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<VisionDescribeOutcome, String>>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VisionSidecarOutcome {
    Rewritten(Vec<String>),
    StrippedByRecursionFence(Vec<String>),
    Blocked {
        backend: SidecarBackendKind,
        reason: String,
    },
    Cancelled,
}

/// Runs the vision sidecar over a list of image URLs:
/// - Enforces recursion fence (`x-opencodex-vision-describe: 1` strips images without re-invoking).
/// - Explicitly reports `Blocked` when an OAuth-account-dependent vision backend is selected.
/// - Executes outside `primary_replay_gate` (never seals the primary turn).
#[allow(clippy::too_many_arguments)]
pub async fn run_vision_sidecar(
    image_urls: &[String],
    context_text: &str,
    recursion_fence_present: bool,
    backend: SidecarBackendKind,
    oauth_account_ready: bool,
    _primary_replay_gate: &TurnReplayGate,
    transport: &dyn VisionDescribeTransport,
    cancel: CancellationToken,
) -> VisionSidecarOutcome {
    if recursion_fence_present {
        return VisionSidecarOutcome::StrippedByRecursionFence(vec![
            IMAGE_OMITTED_TEXT.to_string();
            image_urls.len()
        ]);
    }
    if let SidecarBackendAvailability::Blocked { backend, reason } =
        backend.availability(oauth_account_ready)
    {
        return VisionSidecarOutcome::Blocked { backend, reason };
    }
    let mut descriptions = Vec::with_capacity(image_urls.len());
    for url in image_urls {
        if cancel.is_cancelled() {
            return VisionSidecarOutcome::Cancelled;
        }
        if let Err(err) = validate_vision_image_url(url) {
            descriptions.push(format!("[image skipped: {err}]"));
            continue;
        }
        let res = run_outside_turn_replay(|isolated_gate| {
            let c = cancel.clone();
            let u = url.clone();
            let ctx = context_text.to_string();
            async move {
                let out = tokio::select! {
                    biased;
                    _ = c.cancelled() => return None,
                    r = transport.describe_image(u, ctx, c.clone()) => r,
                };
                if let Ok(ref desc) = out
                    && let Some(v) = desc.sidecar_veto
                {
                    isolated_gate.seal(v);
                }
                Some(out)
            }
        })
        .await;
        let Some(res) = res else {
            return VisionSidecarOutcome::Cancelled;
        };
        match res {
            Ok(desc) if desc.error.is_none() && !desc.text.trim().is_empty() => {
                descriptions.push(desc.text);
            }
            _ => descriptions.push(IMAGE_OMITTED_TEXT.to_string()),
        }
    }
    VisionSidecarOutcome::Rewritten(descriptions)
}
