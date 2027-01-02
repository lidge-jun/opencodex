//! Multi-turn media (image/video) sidecar loop orchestrator (P14-58).
//!
//! Enforces:
//! - ZERO retries (0 retransmits) on uncertain/failed/timed-out image or video submissions.
//! - Auxiliary sidecar calls NEVER seal the primary turn's `TurnReplayGate`.
//! - OAuth-account-dependent backends explicitly report `Blocked` (ready for Phase 15).
//! - Clean abort via `CancellationToken` with zero leaked tasks.
//!
//! Mirrors `src/images/loop.ts`, `src/images/fulfill.ts`, and `src/images/fulfill-video.ts`.

use std::time::Duration;

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::media_and_sidecar::sidecar_search::{
    BoxFuture, PrimaryModelTransport, PrimaryTurnEvent, PrimaryTurnRequest,
    SidecarBackendAvailability, SidecarBackendKind, SidecarMessage, ToolCallSpec, TurnReplayGate,
    TurnReplaySealReason, run_outside_turn_replay,
};

pub use super::sidecar_vision::{
    DEFAULT_VISION_TIMEOUT_MS, IMAGE_OMITTED_TEXT, MAX_VISION_IMAGE_BYTES, MAX_VISION_TIMEOUT_MS,
    MIN_VISION_TIMEOUT_MS, VISION_DESCRIBE_TERMINAL_HEADER, VisionDescribeOutcome,
    VisionDescribeTransport, VisionSidecarOutcome, run_vision_sidecar, validate_vision_image_url,
};

pub const IMAGE_GEN_TOOL_NAME: &str = "image_gen";
pub const VIDEO_GEN_TOOL_NAME: &str = "video_gen";
pub const DEFAULT_MAX_ROUNDS: usize = 3;
pub const MAX_ROUNDS_HARD_LIMIT: usize = 10;
pub const MAX_IMAGE_CALLS_PER_TURN: usize = 10;
pub const MAX_VIDEO_CALLS_PER_TURN: usize = 3;

pub fn clamp_image_max_rounds(raw: Option<i64>) -> usize {
    match raw {
        Some(v) if v <= 0 => 0,
        Some(v) => (v as usize).min(MAX_ROUNDS_HARD_LIMIT),
        None => DEFAULT_MAX_ROUNDS,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MediaGenerationError {
    /// Timed out after dispatch: outcome upstream is UNCERTAIN — MUST NEVER retry!
    Timeout(String),
    /// Network/socket reset after dispatch: outcome upstream is UNCERTAIN — MUST NEVER retry!
    TransportUncertain(String),
    /// Ambiguous upstream status/body: outcome is UNCERTAIN — MUST NEVER retry!
    AmbiguousStatus(u16, String),
    /// Explicit HTTP error (4xx/5xx): paid media submission still MUST NOT retry!
    HttpStatus(u16, String),
    /// Local validation refusal (0 dispatches made).
    Validation(String),
}

impl MediaGenerationError {
    pub fn message(&self) -> String {
        match self {
            Self::Timeout(m) | Self::TransportUncertain(m) | Self::Validation(m) => m.clone(),
            Self::AmbiguousStatus(code, m) | Self::HttpStatus(code, m) => {
                format!("HTTP {code}: {m}")
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageGenRequest {
    pub prompt: String,
    pub model: String,
    pub n: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageGenResponse {
    pub artifact_paths: Vec<String>,
    pub sidecar_veto: Option<TurnReplaySealReason>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoSubmitRequest {
    pub prompt: String,
    pub model: String,
    pub duration_seconds: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoSubmitResponse {
    pub request_id: String,
    pub sidecar_veto: Option<TurnReplaySealReason>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoPollState {
    Processing,
    Done { artifact_path: String },
    Failed(String),
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoPollError {
    Permanent(u16, String),
    Transient(String),
}

pub trait MediaGenerationTransport: Send + Sync {
    fn generate_image<'a>(
        &'a self,
        request: ImageGenRequest,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<ImageGenResponse, MediaGenerationError>>;

    fn submit_video<'a>(
        &'a self,
        request: VideoSubmitRequest,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<VideoSubmitResponse, MediaGenerationError>>;

    fn poll_video<'a>(
        &'a self,
        request_id: String,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<VideoPollState, VideoPollError>>;
}

#[derive(Debug, Clone)]
pub struct MediaSidecarLoopConfig {
    pub image_backend: Option<SidecarBackendKind>,
    pub video_backend: Option<SidecarBackendKind>,
    pub oauth_account_ready: bool,
    pub image_model: String,
    pub video_model: String,
    pub max_rounds: usize,
    pub video_poll_interval: Duration,
    pub video_max_polls: usize,
}

impl Default for MediaSidecarLoopConfig {
    fn default() -> Self {
        Self {
            image_backend: Some(SidecarBackendKind::XaiApiKey),
            video_backend: Some(SidecarBackendKind::OpenAiVideosApiKey),
            oauth_account_ready: false,
            image_model: "grok-imagine-image-2.0".into(),
            video_model: "grok-imagine-video-1.5".into(),
            max_rounds: DEFAULT_MAX_ROUNDS,
            video_poll_interval: Duration::from_millis(5),
            video_max_polls: 20,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MediaLoopOutcome {
    Completed {
        events: Vec<PrimaryTurnEvent>,
        heartbeats: usize,
        paid_image_calls: usize,
        paid_video_calls: usize,
        iterations: usize,
    },
    Blocked {
        backend: SidecarBackendKind,
        reason: String,
    },
    ReplayRefused {
        reason: TurnReplaySealReason,
    },
    Cancelled,
    Failed {
        status: u16,
        message: String,
    },
}

fn is_media_tool(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "image_gen" | "image_generation" | "video_gen" | "video_generation"
    )
}

fn is_video_tool(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "video_gen" | "video_generation"
    )
}

fn parse_image_args(raw: &str, model: &str) -> Result<ImageGenRequest, String> {
    let val: Value = serde_json::from_str(if raw.is_empty() { "{}" } else { raw })
        .map_err(|_| "invalid arguments JSON".to_string())?;
    let obj = val
        .as_object()
        .ok_or_else(|| "invalid arguments JSON".to_string())?;
    let prompt = obj
        .get("prompt")
        .or_else(|| obj.get("input"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if prompt.is_empty() {
        return Err("missing prompt".to_string());
    }
    let n = obj
        .get("n")
        .and_then(Value::as_u64)
        .map(|v| v.clamp(1, 4) as u8)
        .unwrap_or(1);
    Ok(ImageGenRequest {
        prompt: prompt.to_string(),
        model: model.to_string(),
        n,
    })
}

fn parse_video_args(raw: &str, model: &str) -> Result<VideoSubmitRequest, String> {
    let val: Value = serde_json::from_str(if raw.is_empty() { "{}" } else { raw })
        .map_err(|_| "invalid arguments JSON".to_string())?;
    let obj = val
        .as_object()
        .ok_or_else(|| "invalid arguments JSON".to_string())?;
    let prompt = obj
        .get("prompt")
        .or_else(|| obj.get("input"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if prompt.is_empty() {
        return Err("missing prompt".to_string());
    }
    let duration_seconds = if let Some(raw_dur) = obj.get("duration") {
        let secs = raw_dur.as_u64().or_else(|| {
            raw_dur.as_str().and_then(|s| {
                ((1..=2).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
                    .then(|| s.parse::<u64>().ok())
                    .flatten()
            })
        });
        match secs {
            Some(s) if (1..=15).contains(&s) => Some(s as u8),
            _ => {
                return Err("duration must be a whole number of seconds from 1 to 15".to_string());
            }
        }
    } else {
        None
    };
    Ok(VideoSubmitRequest {
        prompt: prompt.to_string(),
        model: model.to_string(),
        duration_seconds,
    })
}

/// Multi-turn media sidecar loop (image_gen + video_gen):
/// - ZERO retries on image generation or video submission (paid non-idempotent work).
/// - Idempotent video polling retries transient failures with heartbeats.
/// - Runs sidecar calls outside `primary_replay_gate` so sidecar vetoes NEVER seal the primary turn.
pub async fn run_media_sidecar_loop(
    initial_messages: Vec<SidecarMessage>,
    config: &MediaSidecarLoopConfig,
    primary_replay_gate: &TurnReplayGate,
    primary_transport: &dyn PrimaryModelTransport,
    media_transport: &dyn MediaGenerationTransport,
    cancel: CancellationToken,
) -> MediaLoopOutcome {
    for backend in [config.image_backend, config.video_backend]
        .into_iter()
        .flatten()
    {
        if let SidecarBackendAvailability::Blocked { backend, reason } =
            backend.availability(config.oauth_account_ready)
        {
            return MediaLoopOutcome::Blocked { backend, reason };
        }
    }

    let max_rounds = config.max_rounds.min(MAX_ROUNDS_HARD_LIMIT);
    let hard_cap = max_rounds + 1;
    let mut messages = initial_messages;
    let mut paid_image_calls = 0usize;
    let mut paid_video_calls = 0usize;
    let mut heartbeats = 0usize;

    for iter in 0..hard_cap {
        if cancel.is_cancelled() {
            return MediaLoopOutcome::Cancelled;
        }
        if let Some(reason) = primary_replay_gate.refusal() {
            return MediaLoopOutcome::ReplayRefused { reason };
        }
        let force_final = iter >= max_rounds;
        let req = PrimaryTurnRequest {
            messages: messages.clone(),
            include_search_tool: !force_final,
            tool_choice_none: false,
        };
        let events = tokio::select! {
            biased;
            _ = cancel.cancelled() => return MediaLoopOutcome::Cancelled,
            res = primary_transport.dispatch_turn(req, cancel.clone()) => match res {
                Ok(ev) => ev,
                Err((status, message)) => {
                    if cancel.is_cancelled() {
                        return MediaLoopOutcome::Cancelled;
                    }
                    return MediaLoopOutcome::Failed { status, message };
                }
            }
        };

        let mut media_calls: Vec<ToolCallSpec> = Vec::new();
        let mut passthrough: Vec<PrimaryTurnEvent> = Vec::new();
        let mut has_real_tool = false;
        let mut has_malformed = false;
        for ev in events {
            match ev {
                PrimaryTurnEvent::ToolCall(c) if is_media_tool(&c.name) => media_calls.push(c),
                PrimaryTurnEvent::ToolCall(c) => {
                    has_real_tool = true;
                    passthrough.push(PrimaryTurnEvent::ToolCall(c));
                }
                PrimaryTurnEvent::MalformedToolCall { id, name } => {
                    has_malformed = true;
                    passthrough.push(PrimaryTurnEvent::MalformedToolCall { id, name });
                }
                PrimaryTurnEvent::Error { status, message } => {
                    return MediaLoopOutcome::Failed { status, message };
                }
                other => passthrough.push(other),
            }
        }

        let should_execute =
            !media_calls.is_empty() && !has_real_tool && !has_malformed && !force_final;
        if !should_execute {
            return MediaLoopOutcome::Completed {
                events: passthrough,
                heartbeats,
                paid_image_calls,
                paid_video_calls,
                iterations: iter + 1,
            };
        }

        messages.push(SidecarMessage::AssistantToolCalls {
            text: String::new(),
            calls: media_calls.clone(),
        });

        for call in media_calls {
            if cancel.is_cancelled() {
                return MediaLoopOutcome::Cancelled;
            }
            heartbeats += 1;
            let result_json = if is_video_tool(&call.name) {
                match execute_video_call(
                    &call,
                    config,
                    media_transport,
                    &mut paid_video_calls,
                    &mut heartbeats,
                    cancel.clone(),
                )
                .await
                {
                    None => return MediaLoopOutcome::Cancelled,
                    Some(v) => v,
                }
            } else {
                match execute_image_call(
                    &call,
                    config,
                    media_transport,
                    &mut paid_image_calls,
                    cancel.clone(),
                )
                .await
                {
                    None => return MediaLoopOutcome::Cancelled,
                    Some(v) => v,
                }
            };

            let is_error = result_json.get("ok").and_then(Value::as_bool) != Some(true);
            messages.push(SidecarMessage::ToolResult {
                tool_call_id: call.id,
                tool_name: call.name,
                content: result_json.to_string(),
                is_error,
            });
        }
    }

    MediaLoopOutcome::Failed {
        status: 502,
        message: "media sidecar loop exceeded its iteration cap".into(),
    }
}

async fn execute_image_call(
    call: &ToolCallSpec,
    config: &MediaSidecarLoopConfig,
    media_transport: &dyn MediaGenerationTransport,
    paid_image_calls: &mut usize,
    cancel: CancellationToken,
) -> Option<Value> {
    if config.image_backend.is_none() {
        return Some(json!({ "ok": false, "error": "image bridge not configured" }));
    }
    if *paid_image_calls >= MAX_IMAGE_CALLS_PER_TURN {
        return Some(json!({
            "ok": false,
            "error": format!("image call budget exhausted (max {MAX_IMAGE_CALLS_PER_TURN} per turn)")
        }));
    }
    let gen_req = match parse_image_args(&call.arguments, &config.image_model) {
        Ok(r) => r,
        Err(e) => return Some(json!({ "ok": false, "error": e })),
    };
    *paid_image_calls += 1;
    // SINGLE-SHOT generation (0 retries on uncertain/failed outcomes), outside primary replay gate.
    let generated = run_outside_turn_replay(|isolated_gate| {
        let c = cancel.clone();
        async move {
            let res = tokio::select! {
                biased;
                _ = c.cancelled() => return None,
                out = media_transport.generate_image(gen_req, c.clone()) => out,
            };
            if let Ok(ref ok) = res
                && let Some(v) = ok.sidecar_veto
            {
                isolated_gate.seal(v);
            }
            Some(res)
        }
    })
    .await?;
    Some(match generated {
        Ok(img) if !img.artifact_paths.is_empty() => json!({
            "ok": true,
            "model": config.image_model,
            "path": img.artifact_paths[0],
            "files": img.artifact_paths,
            "count": img.artifact_paths.len(),
        }),
        Ok(_) => json!({
            "ok": false,
            "model": config.image_model,
            "error": "image generation returned no usable images",
        }),
        Err(err) => json!({
            "ok": false,
            "model": config.image_model,
            "error": err.message(),
        }),
    })
}

async fn execute_video_call(
    call: &ToolCallSpec,
    config: &MediaSidecarLoopConfig,
    media_transport: &dyn MediaGenerationTransport,
    paid_video_calls: &mut usize,
    heartbeats: &mut usize,
    cancel: CancellationToken,
) -> Option<Value> {
    if config.video_backend.is_none() {
        return Some(json!({ "ok": false, "error": "video bridge not configured" }));
    }
    if *paid_video_calls >= MAX_VIDEO_CALLS_PER_TURN {
        return Some(json!({
            "ok": false,
            "error": format!("video call budget exhausted (max {MAX_VIDEO_CALLS_PER_TURN} per turn)")
        }));
    }
    let submit_req = match parse_video_args(&call.arguments, &config.video_model) {
        Ok(r) => r,
        Err(e) => return Some(json!({ "ok": false, "error": e })),
    };
    *paid_video_calls += 1;
    // SINGLE-SHOT submission (0 retries on uncertain/failed outcomes), outside primary replay gate.
    let submitted = run_outside_turn_replay(|isolated_gate| {
        let c = cancel.clone();
        async move {
            let res = tokio::select! {
                biased;
                _ = c.cancelled() => return None,
                out = media_transport.submit_video(submit_req, c.clone()) => out,
            };
            if let Ok(ref ok) = res
                && let Some(v) = ok.sidecar_veto
            {
                isolated_gate.seal(v);
            }
            Some(res)
        }
    })
    .await?;
    let sub = match submitted {
        Ok(s) => s,
        Err(err) => {
            return Some(json!({
                "ok": false,
                "model": config.video_model,
                "error": err.message(),
            }));
        }
    };
    let polled = poll_video_with_heartbeats(
        &sub.request_id,
        media_transport,
        config.video_poll_interval,
        config.video_max_polls,
        heartbeats,
        cancel,
    )
    .await?;
    Some(match polled {
        Ok(path) => json!({
            "ok": true,
            "model": config.video_model,
            "path": path,
            "files": [path],
            "count": 1,
        }),
        Err(e) => json!({
            "ok": false,
            "model": config.video_model,
            "error": e,
        }),
    })
}

async fn poll_video_with_heartbeats(
    request_id: &str,
    transport: &dyn MediaGenerationTransport,
    interval: Duration,
    max_polls: usize,
    heartbeats: &mut usize,
    cancel: CancellationToken,
) -> Option<Result<String, String>> {
    for _ in 0..max_polls {
        if cancel.is_cancelled() {
            return None;
        }
        let poll = tokio::select! {
            biased;
            _ = cancel.cancelled() => return None,
            res = transport.poll_video(request_id.to_string(), cancel.clone()) => res,
        };
        match poll {
            Ok(VideoPollState::Done { artifact_path }) => return Some(Ok(artifact_path)),
            Ok(VideoPollState::Failed(msg)) => {
                return Some(Err(format!("video generation failed: {msg}")));
            }
            Ok(VideoPollState::Expired) => return Some(Err("video generation expired".into())),
            Ok(VideoPollState::Processing) | Err(VideoPollError::Transient(_)) => {}
            Err(VideoPollError::Permanent(status, detail)) => {
                return Some(Err(format!(
                    "video poll failed permanently: HTTP {status}: {detail}"
                )));
            }
        }
        *heartbeats += 1;
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return None,
            _ = tokio::time::sleep(interval) => {}
        }
    }
    Some(Err("video generation timed out".into()))
}
