#![forbid(unsafe_code)]

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use ocx_host::media_and_sidecar::sidecar_media::{
    IMAGE_GEN_TOOL_NAME, IMAGE_OMITTED_TEXT, ImageGenRequest, ImageGenResponse,
    MAX_IMAGE_CALLS_PER_TURN, MAX_VIDEO_CALLS_PER_TURN, MediaGenerationError,
    MediaGenerationTransport, MediaLoopOutcome, MediaSidecarLoopConfig, VIDEO_GEN_TOOL_NAME,
    VideoPollError, VideoPollState, VideoSubmitRequest, VideoSubmitResponse, VisionDescribeOutcome,
    VisionDescribeTransport, VisionSidecarOutcome, clamp_image_max_rounds, run_media_sidecar_loop,
    run_vision_sidecar, validate_vision_image_url,
};
use ocx_host::media_and_sidecar::sidecar_search::{
    BoxFuture, PrimaryModelTransport, PrimaryTurnEvent, PrimaryTurnRequest, SidecarBackendKind,
    SidecarMessage, SidecarSearchResult, ToolCallSpec, TurnReplayGate, TurnReplaySealReason,
    WEB_SEARCH_TOOL_NAME, WebSearchBackendTransport, WebSearchLoopConfig, WebSearchLoopOutcome,
    run_turn_web_search_iteration_limit, run_web_search_sidecar_loop,
};
use tokio_util::sync::CancellationToken;

struct ScriptedPrimary {
    turns: Mutex<Vec<Vec<PrimaryTurnEvent>>>,
    seen_requests: Mutex<Vec<PrimaryTurnRequest>>,
}

impl ScriptedPrimary {
    fn new(turns: Vec<Vec<PrimaryTurnEvent>>) -> Self {
        Self {
            turns: Mutex::new(turns),
            seen_requests: Mutex::new(Vec::new()),
        }
    }
}

impl PrimaryModelTransport for ScriptedPrimary {
    fn dispatch_turn<'a>(
        &'a self,
        request: PrimaryTurnRequest,
        _cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<Vec<PrimaryTurnEvent>, (u16, String)>> {
        self.seen_requests.lock().unwrap().push(request);
        let next = {
            let mut guard = self.turns.lock().unwrap();
            if guard.is_empty() {
                Err((502, "unexpected extra primary turn".into()))
            } else {
                Ok(guard.remove(0))
            }
        };
        Box::pin(async move { next })
    }
}

struct VetoingSearchBackend {
    calls: AtomicUsize,
}

impl WebSearchBackendTransport for VetoingSearchBackend {
    fn execute_search<'a>(
        &'a self,
        queries: Vec<String>,
        _cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<SidecarSearchResult, String>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            Ok(SidecarSearchResult {
                ok: true,
                summary: format!("Results for {}", queries.join(", ")),
                sources: vec!["https://example.com".into()],
                // Auxiliary sidecar carries a header veto — MUST NEVER seal the primary turn!
                sidecar_veto: Some(TurnReplaySealReason::HeaderVeto),
            })
        })
    }
}

#[tokio::test]
async fn web_search_sidecar_loop_never_seals_primary_turn_and_completes() {
    assert_eq!(run_turn_web_search_iteration_limit(3), 6);
    let primary = ScriptedPrimary::new(vec![
        vec![
            PrimaryTurnEvent::ToolCall(ToolCallSpec {
                id: "call_1".into(),
                name: WEB_SEARCH_TOOL_NAME.into(),
                arguments: r#"{"query":"rust 1.95 release"}"#.into(),
            }),
            PrimaryTurnEvent::Done {
                stop_reason: "tool_use".into(),
            },
        ],
        vec![
            PrimaryTurnEvent::TextDelta("Rust 1.95 is live.".into()),
            PrimaryTurnEvent::Done {
                stop_reason: "end_turn".into(),
            },
        ],
    ]);
    let search = VetoingSearchBackend {
        calls: AtomicUsize::new(0),
    };
    let primary_gate = TurnReplayGate::new();
    let outcome = run_web_search_sidecar_loop(
        vec![SidecarMessage::User("latest rust?".into())],
        &WebSearchLoopConfig::default(),
        &primary_gate,
        &primary,
        &search,
        CancellationToken::new(),
    )
    .await;

    assert!(
        !primary_gate.is_sealed(),
        "auxiliary search HeaderVeto MUST NOT seal the primary turn"
    );
    assert_eq!(search.calls.load(Ordering::SeqCst), 1);
    match outcome {
        WebSearchLoopOutcome::Completed {
            events,
            searches_executed,
            iterations,
        } => {
            assert_eq!(searches_executed, 1);
            assert_eq!(iterations, 2);
            assert!(
                events.iter().any(
                    |e| matches!(e, PrimaryTurnEvent::TextDelta(t) if t.contains("Rust 1.95"))
                )
            );
        }
        other => panic!("expected Completed, got {other:?}"),
    }
}

#[tokio::test]
async fn web_search_oauth_backends_report_blocked_and_sealed_primary_refuses_replay() {
    let primary = ScriptedPrimary::new(vec![]);
    let search = VetoingSearchBackend {
        calls: AtomicUsize::new(0),
    };
    let gate = TurnReplayGate::new();

    for oauth_backend in [
        SidecarBackendKind::OpenAiCodexOAuth,
        SidecarBackendKind::AnthropicOAuth,
        SidecarBackendKind::XaiGrokOAuth,
        SidecarBackendKind::GeminiAntigravityOAuth,
    ] {
        let cfg = WebSearchLoopConfig {
            backend: oauth_backend,
            oauth_account_ready: false,
            max_searches: 3,
        };
        let out = run_web_search_sidecar_loop(
            vec![SidecarMessage::User("q".into())],
            &cfg,
            &gate,
            &primary,
            &search,
            CancellationToken::new(),
        )
        .await;
        assert!(matches!(
            out,
            WebSearchLoopOutcome::Blocked { backend, .. } if backend == oauth_backend
        ));
    }
    assert_eq!(search.calls.load(Ordering::SeqCst), 0);

    // Primary turn already sealed -> ReplayRefused without dispatching.
    gate.seal(TurnReplaySealReason::BodyVeto);
    let refused = run_web_search_sidecar_loop(
        vec![SidecarMessage::User("q".into())],
        &WebSearchLoopConfig::default(),
        &gate,
        &primary,
        &search,
        CancellationToken::new(),
    )
    .await;
    assert_eq!(
        refused,
        WebSearchLoopOutcome::ReplayRefused {
            reason: TurnReplaySealReason::BodyVeto
        }
    );
}

struct HangingSearchBackend {
    dropped: std::sync::Arc<AtomicBool>,
}

impl WebSearchBackendTransport for HangingSearchBackend {
    fn execute_search<'a>(
        &'a self,
        _queries: Vec<String>,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<SidecarSearchResult, String>> {
        struct DropFlag(std::sync::Arc<AtomicBool>);
        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let guard = DropFlag(self.dropped.clone());
        Box::pin(async move {
            let _keep = guard;
            cancel.cancelled().await;
            Err("cancelled".into())
        })
    }
}

#[tokio::test]
async fn web_search_abort_cancels_sidecar_cleanly_without_leaking_tasks() {
    let primary = ScriptedPrimary::new(vec![vec![
        PrimaryTurnEvent::ToolCall(ToolCallSpec {
            id: "call_hang".into(),
            name: WEB_SEARCH_TOOL_NAME.into(),
            arguments: r#"{"query":"hang forever"}"#.into(),
        }),
        PrimaryTurnEvent::Done {
            stop_reason: "tool_use".into(),
        },
    ]]);
    let dropped = std::sync::Arc::new(AtomicBool::new(false));
    let search = HangingSearchBackend {
        dropped: dropped.clone(),
    };
    let cancel = CancellationToken::new();
    let cancel_trigger = cancel.clone();
    let gate = TurnReplayGate::new();

    let cfg = WebSearchLoopConfig::default();
    let (outcome, _) = tokio::join!(
        run_web_search_sidecar_loop(
            vec![SidecarMessage::User("go".into())],
            &cfg,
            &gate,
            &primary,
            &search,
            cancel,
        ),
        async move {
            tokio::time::sleep(Duration::from_millis(15)).await;
            cancel_trigger.cancel();
        }
    );
    assert_eq!(outcome, WebSearchLoopOutcome::Cancelled);
    assert!(
        dropped.load(Ordering::SeqCst),
        "in-flight sidecar future must be dropped cleanly with zero leaked tasks"
    );
}

struct UncertainMediaTransport {
    image_attempts: AtomicUsize,
    video_submit_attempts: AtomicUsize,
    video_poll_attempts: AtomicUsize,
    image_result: Mutex<Option<Result<ImageGenResponse, MediaGenerationError>>>,
    video_submit_result: Mutex<Option<Result<VideoSubmitResponse, MediaGenerationError>>>,
    poll_states: Mutex<Vec<Result<VideoPollState, VideoPollError>>>,
}

impl MediaGenerationTransport for UncertainMediaTransport {
    fn generate_image<'a>(
        &'a self,
        _request: ImageGenRequest,
        _cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<ImageGenResponse, MediaGenerationError>> {
        self.image_attempts.fetch_add(1, Ordering::SeqCst);
        let res =
            self.image_result
                .lock()
                .unwrap()
                .take()
                .unwrap_or(Err(MediaGenerationError::Timeout(
                    "unexpected retry of image_gen".into(),
                )));
        Box::pin(async move { res })
    }

    fn submit_video<'a>(
        &'a self,
        _request: VideoSubmitRequest,
        _cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<VideoSubmitResponse, MediaGenerationError>> {
        self.video_submit_attempts.fetch_add(1, Ordering::SeqCst);
        let res = self
            .video_submit_result
            .lock()
            .unwrap()
            .take()
            .unwrap_or(Err(MediaGenerationError::Timeout(
                "unexpected retry of video_gen submit".into(),
            )));
        Box::pin(async move { res })
    }

    fn poll_video<'a>(
        &'a self,
        _request_id: String,
        _cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<VideoPollState, VideoPollError>> {
        self.video_poll_attempts.fetch_add(1, Ordering::SeqCst);
        let next = {
            let mut guard = self.poll_states.lock().unwrap();
            if guard.is_empty() {
                Ok(VideoPollState::Expired)
            } else {
                guard.remove(0)
            }
        };
        Box::pin(async move { next })
    }
}

#[tokio::test]
async fn uncertain_media_and_video_generation_perform_zero_retries() {
    assert_eq!(clamp_image_max_rounds(Some(999)), 10);
    assert_eq!(clamp_image_max_rounds(Some(-5)), 0);
    assert_eq!(MAX_IMAGE_CALLS_PER_TURN, 10);
    assert_eq!(MAX_VIDEO_CALLS_PER_TURN, 3);

    // Uncertain image timeout + uncertain video transport reset -> EXACTLY 1 attempt each (0 retries!).
    let primary = ScriptedPrimary::new(vec![
        vec![
            PrimaryTurnEvent::ToolCall(ToolCallSpec {
                id: "img_1".into(),
                name: IMAGE_GEN_TOOL_NAME.into(),
                arguments: r#"{"prompt":"a neon fox"}"#.into(),
            }),
            PrimaryTurnEvent::ToolCall(ToolCallSpec {
                id: "vid_1".into(),
                name: VIDEO_GEN_TOOL_NAME.into(),
                arguments: r#"{"prompt":"a dancing fox","duration":4}"#.into(),
            }),
            PrimaryTurnEvent::Done {
                stop_reason: "tool_use".into(),
            },
        ],
        vec![
            PrimaryTurnEvent::TextDelta("Media failed without retry.".into()),
            PrimaryTurnEvent::Done {
                stop_reason: "end_turn".into(),
            },
        ],
    ]);
    let media = UncertainMediaTransport {
        image_attempts: AtomicUsize::new(0),
        video_submit_attempts: AtomicUsize::new(0),
        video_poll_attempts: AtomicUsize::new(0),
        image_result: Mutex::new(Some(Err(MediaGenerationError::Timeout(
            "upstream stalled after POST".into(),
        )))),
        video_submit_result: Mutex::new(Some(Err(MediaGenerationError::TransportUncertain(
            "connection reset after POST".into(),
        )))),
        poll_states: Mutex::new(vec![]),
    };
    let gate = TurnReplayGate::new();
    let out = run_media_sidecar_loop(
        vec![SidecarMessage::User("draw and animate".into())],
        &MediaSidecarLoopConfig::default(),
        &gate,
        &primary,
        &media,
        CancellationToken::new(),
    )
    .await;

    assert_eq!(
        media.image_attempts.load(Ordering::SeqCst),
        1,
        "uncertain image generation MUST perform ZERO retries (1 total attempt)"
    );
    assert_eq!(
        media.video_submit_attempts.load(Ordering::SeqCst),
        1,
        "uncertain video submission MUST perform ZERO retries (1 total attempt)"
    );
    assert_eq!(media.video_poll_attempts.load(Ordering::SeqCst), 0);
    assert!(!gate.is_sealed());
    assert!(matches!(
        out,
        MediaLoopOutcome::Completed {
            paid_image_calls: 1,
            paid_video_calls: 1,
            ..
        }
    ));
}

#[tokio::test]
async fn video_polling_retries_transient_errors_while_submit_is_single_shot_and_oauth_blocked() {
    let primary = ScriptedPrimary::new(vec![
        vec![
            PrimaryTurnEvent::ToolCall(ToolCallSpec {
                id: "vid_ok".into(),
                name: VIDEO_GEN_TOOL_NAME.into(),
                arguments: r#"{"prompt":"ocean waves","duration":5}"#.into(),
            }),
            PrimaryTurnEvent::Done {
                stop_reason: "tool_use".into(),
            },
        ],
        vec![
            PrimaryTurnEvent::TextDelta("Video ready.".into()),
            PrimaryTurnEvent::Done {
                stop_reason: "end_turn".into(),
            },
        ],
    ]);
    let media = UncertainMediaTransport {
        image_attempts: AtomicUsize::new(0),
        video_submit_attempts: AtomicUsize::new(0),
        video_poll_attempts: AtomicUsize::new(0),
        image_result: Mutex::new(None),
        video_submit_result: Mutex::new(Some(Ok(VideoSubmitResponse {
            request_id: "vid_req_1".into(),
            sidecar_veto: Some(TurnReplaySealReason::BodyVeto),
        }))),
        poll_states: Mutex::new(vec![
            Ok(VideoPollState::Processing),
            Err(VideoPollError::Transient("temporary 503".into())),
            Ok(VideoPollState::Done {
                artifact_path: "/tmp/vid.mp4".into(),
            }),
        ]),
    };
    let gate = TurnReplayGate::new();
    let out = run_media_sidecar_loop(
        vec![SidecarMessage::User("waves".into())],
        &MediaSidecarLoopConfig::default(),
        &gate,
        &primary,
        &media,
        CancellationToken::new(),
    )
    .await;
    assert_eq!(media.video_submit_attempts.load(Ordering::SeqCst), 1);
    assert_eq!(media.video_poll_attempts.load(Ordering::SeqCst), 3);
    assert!(!gate.is_sealed());
    assert!(matches!(
        out,
        MediaLoopOutcome::Completed { heartbeats, .. } if heartbeats >= 3
    ));

    // OAuth-dependent media backend explicitly reports Blocked.
    let blocked_cfg = MediaSidecarLoopConfig {
        image_backend: Some(SidecarBackendKind::XaiGrokOAuth),
        video_backend: None,
        oauth_account_ready: false,
        ..Default::default()
    };
    let blocked = run_media_sidecar_loop(
        vec![SidecarMessage::User("cat".into())],
        &blocked_cfg,
        &gate,
        &primary,
        &media,
        CancellationToken::new(),
    )
    .await;
    assert!(matches!(
        blocked,
        MediaLoopOutcome::Blocked {
            backend: SidecarBackendKind::XaiGrokOAuth,
            ..
        }
    ));
}

struct MockVisionTransport {
    calls: AtomicUsize,
}

impl VisionDescribeTransport for MockVisionTransport {
    fn describe_image<'a>(
        &'a self,
        image_url: String,
        _context_text: String,
        _cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<VisionDescribeOutcome, String>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            Ok(VisionDescribeOutcome {
                text: format!("Caption for {image_url}"),
                error: None,
                sidecar_veto: Some(TurnReplaySealReason::HeaderVeto),
            })
        })
    }
}

#[tokio::test]
async fn vision_sidecar_enforces_recursion_fence_oauth_block_and_replay_isolation() {
    assert!(validate_vision_image_url("https://example.com/a.png").is_ok());
    assert!(validate_vision_image_url("data:image/png;base64,iVBORw==").is_ok());
    assert!(validate_vision_image_url("http://example.com/a.png").is_err());
    assert!(validate_vision_image_url("data:image/svg+xml;base64,PHN2Zz4=").is_err());

    let transport = MockVisionTransport {
        calls: AtomicUsize::new(0),
    };
    let gate = TurnReplayGate::new();
    let urls = vec!["https://example.com/pic.png".into()];

    // Recursion fence present -> strips images with ZERO transport calls.
    let fenced = run_vision_sidecar(
        &urls,
        "describe",
        true,
        SidecarBackendKind::RoutedHttp,
        false,
        &gate,
        &transport,
        CancellationToken::new(),
    )
    .await;
    assert_eq!(
        fenced,
        VisionSidecarOutcome::StrippedByRecursionFence(vec![IMAGE_OMITTED_TEXT.into()])
    );
    assert_eq!(transport.calls.load(Ordering::SeqCst), 0);

    // OAuth backend reports Blocked explicitly.
    let blocked = run_vision_sidecar(
        &urls,
        "describe",
        false,
        SidecarBackendKind::GeminiAntigravityOAuth,
        false,
        &gate,
        &transport,
        CancellationToken::new(),
    )
    .await;
    assert!(matches!(
        blocked,
        VisionSidecarOutcome::Blocked {
            backend: SidecarBackendKind::GeminiAntigravityOAuth,
            ..
        }
    ));

    // Normal routed describe rewrites caption without sealing primary TurnReplayGate.
    let rewritten = run_vision_sidecar(
        &urls,
        "describe",
        false,
        SidecarBackendKind::RoutedHttp,
        false,
        &gate,
        &transport,
        CancellationToken::new(),
    )
    .await;
    assert_eq!(
        rewritten,
        VisionSidecarOutcome::Rewritten(vec!["Caption for https://example.com/pic.png".into()])
    );
    assert!(!gate.is_sealed());
}
