#![forbid(unsafe_code)]

use ocx_host::attestation::base64url_encode;
use ocx_host::media_and_sidecar::audio::{
    AUDIO_FILE_MAX_BYTES, AUDIO_WEBSOCKET_PROTOCOL, AudioAdmissionKind, AudioAuthConfig,
    AudioRequestHeaders, ConfiguredApiKey, DictationFrameValidator, GEMINI_TRANSCRIPTION_MODEL,
    LIST_TRANSCRIPTION_MODEL, TRANSCRIPTION_MODEL, TranscriptionValidationInput, is_photo_file,
    resolve_audio_admission, resolve_audio_client, sniff_audio_format,
    validate_transcription_input,
};
use ocx_host::media_and_sidecar::images_artifacts::KeyScopeRule;
use ocx_host::media_and_sidecar::live::{
    EXTERNAL_CALL_PREFIX, LIVE_CALL_TTL_MS, LIVE_SIDEBAND_PENDING_BYTES_MAX,
    LIVE_SIDEBAND_PENDING_MAX, LIVE_SIDEBAND_REVOKED_CLOSE_CODE,
    LIVE_SIDEBAND_REVOKED_CLOSE_REASON, LiveCallBinding, LiveCallBindings, LiveJoinStyle,
    LivePendingEnqueueResult, LivePendingFrame, LiveSidebandAdmissionWatch,
    LiveSidebandPendingQueue, MAX_CALL_BINDINGS, MAX_WS_FRAME_BYTES, client_close_for_upstream,
    upstream_live_call_id, validate_live_session_create_payload,
};
use ocx_host::media_and_sidecar::search_history::{
    ContextHistoryRequestCheck, ContextOutboundEvidence, ContextOwnerKind, ContextOwnerObservation,
    ContextSessionOwnerStore, NATIVE_RESERVE_MODEL, SearchAdmissionCheck,
    context_experimental_enabled, disabled_context_relay_response,
    evaluate_context_history_admission, evaluate_memories_admission, evaluate_search_admission,
    match_context_endpoint, rewrite_codex_compatible_pathname,
    search_429_should_cooldown_model_account,
};
use serde_json::json;

fn sample_key(id: &str, secret: &str) -> ConfiguredApiKey {
    ConfiguredApiKey {
        id: id.into(),
        secret: secret.into(),
        disabled: false,
        expires_at_ms: None,
        pending_rotation_secret: None,
        pending_rotation_expires_at_ms: None,
    }
}

#[test]
fn audio_auth_never_admits_loopback_and_enforces_precedence_and_ws_carrier() {
    let mut rotated = sample_key("alice", "alice-new");
    rotated.pending_rotation_secret = Some("alice-old".into());
    rotated.pending_rotation_expires_at_ms = Some(2_000);
    let cfg = AudioAuthConfig {
        api_keys: vec![rotated],
        env_token: Some("env-secret".into()),
        platform_openai_key: Some("sk-platform".into()),
    };

    // Unauthenticated request is refused (never falls back to loopback).
    assert!(resolve_audio_admission(&AudioRequestHeaders::default(), &cfg, 1_000).is_none());
    let req_err = resolve_audio_client(&AudioRequestHeaders::default(), &cfg, true, false, 1_000)
        .unwrap_err();
    assert_eq!(req_err.status, 401);

    // Strict header precedence: bad x-opencodex-api-key MUST NOT fall through to valid Bearer.
    let bad_dedicated = AudioRequestHeaders {
        x_opencodex_api_key: Some("wrong".into()),
        authorization: Some("Bearer alice-new".into()),
        ..Default::default()
    };
    assert!(resolve_audio_admission(&bad_dedicated, &cfg, 1_000).is_none());

    // Pending rotation works before expiry and fails at/after expiry.
    let old_bearer = AudioRequestHeaders {
        authorization: Some("Bearer alice-old".into()),
        ..Default::default()
    };
    assert!(matches!(
        resolve_audio_admission(&old_bearer, &cfg, 1_999)
            .unwrap()
            .kind,
        AudioAdmissionKind::Configured { ref key_id } if key_id == "alice"
    ));
    assert!(resolve_audio_admission(&old_bearer, &cfg, 2_000).is_none());

    // WebSocket subprotocol key carrier decodes canonical base64url and echoes ONLY opencodex-audio.
    let ws_headers = AudioRequestHeaders {
        upgrade: Some("websocket".into()),
        sec_websocket_protocol: Some(format!(
            "{AUDIO_WEBSOCKET_PROTOCOL}, opencodex-key.{}",
            base64url_encode(b"alice-new")
        )),
        ..Default::default()
    };
    let client = resolve_audio_client(&ws_headers, &cfg, true, false, 1_000)
        .expect("carrier ok")
        .expect("client");
    assert_eq!(
        client.echoed_protocol.as_deref(),
        Some(AUDIO_WEBSOCKET_PROTOCOL)
    );
    assert_eq!(client.owner, r#"["configured","alice"]"#);

    // Extra subprotocol token or non-canonical encoding rejected with 400.
    let bad_ws = AudioRequestHeaders {
        upgrade: Some("websocket".into()),
        sec_websocket_protocol: Some(format!(
            "{AUDIO_WEBSOCKET_PROTOCOL}, opencodex-key.{}, extra",
            base64url_encode(b"alice-new")
        )),
        ..Default::default()
    };
    assert_eq!(
        resolve_audio_client(&bad_ws, &cfg, true, false, 1_000)
            .unwrap_err()
            .status,
        400
    );
}

#[test]
fn audio_transcription_validation_and_dictation_state_machine() {
    let wav = b"RIFF\x24\x00\x00\x00WAVE";
    assert_eq!(sniff_audio_format(wav).unwrap().extension, ".wav");
    assert_eq!(sniff_audio_format(b"OggS1234").unwrap().extension, ".ogg");
    assert_eq!(sniff_audio_format(b"fLaC1234").unwrap().extension, ".flac");
    assert_eq!(
        sniff_audio_format(b"\x00\x00\x00\x20ftypM4A ")
            .unwrap()
            .extension,
        ".m4a"
    );
    let heic = b"\x00\x00\x00\x18ftypheic";
    assert!(is_photo_file(heic));
    assert!(sniff_audio_format(heic).is_none());

    let valid = TranscriptionValidationInput {
        file_bytes_head: wav,
        file_size: 1024,
        model: TRANSCRIPTION_MODEL,
        response_format: "json",
        prompt: Some("hello"),
        language: Some("en-US"),
        keywords: &[],
        languages: &[],
    };
    assert!(validate_transcription_input(&valid).is_ok());
    assert_eq!(
        validate_transcription_input(&TranscriptionValidationInput {
            file_bytes_head: heic,
            ..valid.clone()
        })
        .unwrap_err()
        .status,
        400
    );
    assert_eq!(
        validate_transcription_input(&TranscriptionValidationInput {
            file_size: AUDIO_FILE_MAX_BYTES + 1,
            ..valid.clone()
        })
        .unwrap_err()
        .status,
        413
    );
    assert!(
        validate_transcription_input(&TranscriptionValidationInput {
            model: LIST_TRANSCRIPTION_MODEL,
            language: Some("en"),
            ..valid.clone()
        })
        .is_err()
    );
    assert!(
        validate_transcription_input(&TranscriptionValidationInput {
            model: GEMINI_TRANSCRIPTION_MODEL,
            prompt: Some("not allowed"),
            ..valid
        })
        .is_err()
    );

    let mut validator = DictationFrameValidator::default();
    assert!(!validator.validate_text_frame(r#"{"type":"audio.flush"}"#));
    let start = json!({
        "type": "session.start",
        "config": {
            "input_audio_format": "pcm16",
            "sample_rate_hz": 16000,
            "num_channels": 1,
            "max_buffer_size_bytes": 65536,
            "max_utterance_duration_ms": 15000,
            "session_ttl_ms": 60000,
            "provider_mode": "buffered",
            "transcript_delivery_mode": "final_only",
            "vad": { "type": "server_vad", "threshold": 0.5 }
        }
    })
    .to_string();
    assert!(validator.validate_text_frame(&start));
    // "AAA=" decodes to 2 zero bytes (1 PCM16 sample); "AAAA" (3 bytes) and "AA==" (1 byte) are odd.
    assert!(validator.validate_text_frame(r#"{"type":"audio.append","audio":"AAA="}"#));
    assert!(!validator.validate_text_frame(r#"{"type":"audio.append","audio":"AAAA"}"#));
    assert!(!validator.validate_text_frame(r#"{"type":"audio.append","audio":"AA=="}"#));
    // Non-canonical padding bits ("AAB=" has non-zero unused low bits before '=').
    assert!(!validator.validate_text_frame(r#"{"type":"audio.append","audio":"AAB="}"#));
    assert!(validator.validate_text_frame(r#"{"type":"audio.flush"}"#));
    assert!(validator.validate_text_frame(r#"{"type":"session.close"}"#));
    // No frames allowed after session.close.
    assert!(!validator.validate_text_frame(r#"{"type":"audio.flush"}"#));
}

#[test]
fn live_call_bindings_isolation_ttl_capacity_and_location_parsing() {
    let mut bindings = LiveCallBindings::new();
    let sample = LiveCallBinding {
        owner: r#"["configured","alice"]"#.into(),
        upstream_call_id: "rtc_upstream_1".into(),
        join_style: LiveJoinStyle::LiveSession,
        provider_name: "openai-apikey".into(),
        model: Some("gpt-realtime".into()),
        account_id: None,
        chatgpt_account_id: None,
        keyed_credential_digest: Some("abc".into()),
        caller_owned: false,
        sideband_base_url: None,
    };
    let alias = bindings.create(sample.clone(), 1_000).expect("created");
    assert!(alias.starts_with(EXTERNAL_CALL_PREFIX));
    assert!(
        bindings
            .get(&alias, r#"["configured","bob"]"#, 1_500)
            .is_none()
    );
    assert!(
        bindings
            .get_for_route(&alias, &sample.owner, LiveJoinStyle::FramelessPath, 1_500)
            .is_none()
    );
    assert_eq!(
        bindings
            .get_for_route(&alias, &sample.owner, LiveJoinStyle::LiveSession, 1_500)
            .unwrap()
            .upstream_call_id,
        "rtc_upstream_1"
    );
    // Expires at now + LIVE_CALL_TTL_MS.
    assert!(
        bindings
            .get(&alias, &sample.owner, 1_000 + LIVE_CALL_TTL_MS)
            .is_none()
    );

    // Capacity cap = 1024.
    bindings.clear();
    for _ in 0..MAX_CALL_BINDINGS {
        assert!(bindings.create(sample.clone(), 10_000).is_some());
    }
    assert!(!bindings.has_capacity(10_000));
    assert!(bindings.create(sample, 10_000).is_none());

    assert_eq!(
        upstream_live_call_id(Some("https://api.openai.com/v1/realtime/calls/rtc_abc123")),
        Some("rtc_abc123".into())
    );
    assert_eq!(
        upstream_live_call_id(Some("/v1/live/123e4567-e89b-12d3-a456-426614174000")),
        Some("123e4567-e89b-12d3-a456-426614174000".into())
    );
    assert!(upstream_live_call_id(Some("https://user:pass@evil/rtc_abc")).is_none());
    assert!(upstream_live_call_id(Some("ftp://host/rtc_abc")).is_none());
}

#[test]
fn live_sideband_pending_caps_and_4401_key_revocation_watch() {
    // 32-frame cap
    let mut q_frames = LiveSidebandPendingQueue::new();
    for i in 0..LIVE_SIDEBAND_PENDING_MAX {
        assert_eq!(
            q_frames.enqueue(LivePendingFrame::Text(format!("msg-{i}"))),
            LivePendingEnqueueResult::Queued
        );
    }
    assert_eq!(
        q_frames.enqueue(LivePendingFrame::Text("overflow".into())),
        LivePendingEnqueueResult::TooManyFrames
    );
    assert_eq!(q_frames.len(), LIVE_SIDEBAND_PENDING_MAX);
    assert_eq!(q_frames.drain_all().len(), LIVE_SIDEBAND_PENDING_MAX);
    assert!(q_frames.is_empty());

    // 1 MiB byte cap
    let mut q_bytes = LiveSidebandPendingQueue::new();
    assert_eq!(
        q_bytes.enqueue(LivePendingFrame::Binary(
            vec![0u8; LIVE_SIDEBAND_PENDING_BYTES_MAX]
        )),
        LivePendingEnqueueResult::Queued
    );
    assert_eq!(
        q_bytes.enqueue(LivePendingFrame::Binary(vec![1u8])),
        LivePendingEnqueueResult::TooManyBytes
    );
    assert_eq!(q_bytes.pending_bytes(), LIVE_SIDEBAND_PENDING_BYTES_MAX);
    assert_eq!(
        q_bytes.enqueue(LivePendingFrame::Binary(vec![0u8; MAX_WS_FRAME_BYTES + 1])),
        LivePendingEnqueueResult::FrameTooLarge
    );

    // Close code 4401 on revocation (disabled / expired / rotated-away), unaffected keys stay open.
    let mut watch = LiveSidebandAdmissionWatch::new();
    watch.track(1, "alice", "alice-secret");
    watch.track(2, "bob", "bob-secret");
    let active_keys = vec![
        sample_key("alice", "alice-secret"),
        sample_key("bob", "bob-secret"),
    ];
    assert!(watch.check_session(1, &active_keys, 1_000).is_ok());
    assert!(watch.sweep(&active_keys, 1_000).is_empty());

    let mut revoked_keys = active_keys;
    revoked_keys[0].disabled = true;
    let closures = watch.sweep(&revoked_keys, 31_000);
    assert_eq!(closures.len(), 1);
    assert_eq!(closures[0].session_id, 1);
    assert_eq!(closures[0].code, LIVE_SIDEBAND_REVOKED_CLOSE_CODE);
    assert_eq!(closures[0].reason, LIVE_SIDEBAND_REVOKED_CLOSE_REASON);
    assert!(watch.check_session(2, &revoked_keys, 31_000).is_ok());

    // Close code sanitizer + UTF-8 123-byte truncation.
    assert_eq!(
        client_close_for_upstream(1005, "no status"),
        (1000, "no status".into())
    );
    assert_eq!(
        client_close_for_upstream(4401, "api key revoked"),
        (4401, "api key revoked".into())
    );
    let (_, truncated) = client_close_for_upstream(1000, &"€".repeat(60));
    assert!(truncated.len() <= 123);
    assert_eq!(truncated.len() % 3, 0);

    // Live session payload validation rejects SIP and accepts WebRTC.
    assert!(
        validate_live_session_create_payload(&json!({
            "session": { "model": "gpt-live" },
            "transport": { "type": "sip" }
        }))
        .is_err()
    );
    assert_eq!(
        validate_live_session_create_payload(&json!({
            "session": { "model": "gpt-live" },
            "transport": { "type": "webrtc", "sdp": "v=0..." }
        }))
        .unwrap(),
        "gpt-live"
    );
}

#[test]
fn search_memories_and_context_history_admission_ownership_and_disabled_parity() {
    assert_eq!(
        rewrite_codex_compatible_pathname("/backend-api/codex/alpha/history/v2/list_windows"),
        "/v1/alpha/history/v2/list_windows"
    );
    assert_eq!(
        match_context_endpoint("/backend-api/codex/alpha/notes/v2/write_file"),
        Some("alpha/notes/v2/write_file")
    );
    assert!(match_context_endpoint("/v1/alpha/notes/v2/unknown").is_none());

    assert!(context_experimental_enabled(
        "[features]\ncontext_management = true\n"
    ));
    assert!(context_experimental_enabled(
        "[features.context_management]\nexperimental_mode = true\n"
    ));
    assert!(context_experimental_enabled(
        "[features]\ncontext_management = { experimental_mode = true }\n"
    ));
    assert!(!context_experimental_enabled(
        "[features]\ncontext_management = \"true\"\n"
    ));
    assert!(!context_experimental_enabled(
        "# context_management = true\n"
    ));

    let mut store = ContextSessionOwnerStore::with_salt([0x33u8; 32]);
    let dest = "https://chatgpt.com/backend-api/codex";
    let disabled = evaluate_context_history_admission(
        &ContextHistoryRequestCheck {
            method: "POST",
            pathname: "/v1/alpha/history/v2/list_windows",
            relay_activated: false,
            principal_id: Some("p-alice"),
            session_id: Some("sess-1"),
            root_header: None,
            destination_url: dest,
            substitute_main_credential: false,
            revalidated_principal_id: Some("p-alice"),
            relay_still_activated_before_dispatch: false,
        },
        &mut store,
        1_000,
    )
    .unwrap_err();
    assert_eq!(disabled, disabled_context_relay_response());
    assert_eq!(disabled.status, 404);
    assert_eq!(disabled.body["error"]["type"], "not_found");
    assert_eq!(
        disabled.body["error"]["message"],
        "Unknown context endpoint"
    );

    store.record(
        &ContextOwnerObservation {
            principal_id: "p-alice".into(),
            root_session_id: "sess-1".into(),
            destination_url: dest.into(),
            kind: ContextOwnerKind::Stored,
            account_id: Some("acct-1".into()),
            chatgpt_account_id: Some("ws-1".into()),
            stable_user_id: Some("user-alice".into()),
            user_claim_conflict: false,
            outbound_bearer: "tok-1".into(),
        },
        1_000,
    );
    let admitted = evaluate_context_history_admission(
        &ContextHistoryRequestCheck {
            method: "POST",
            pathname: "/v1/alpha/history/v2/list_windows",
            relay_activated: true,
            principal_id: Some("p-alice"),
            session_id: Some("sess-1"),
            root_header: Some("sess-1"),
            destination_url: dest,
            substitute_main_credential: true,
            revalidated_principal_id: Some("p-alice"),
            relay_still_activated_before_dispatch: true,
        },
        &mut store,
        2_000,
    )
    .expect("owner admitted");
    // Stored owner with proven stable user allows refreshed token.
    assert!(store.matches_outbound(
        &admitted,
        &ContextOutboundEvidence {
            chatgpt_account_id: Some("ws-1"),
            stable_user_id: Some("user-alice"),
            user_claim_conflict: false,
            outbound_bearer: "tok-refreshed",
        }
    ));
    // Different user in same workspace is rejected.
    assert!(!store.matches_outbound(
        &admitted,
        &ContextOutboundEvidence {
            chatgpt_account_id: Some("ws-1"),
            stable_user_id: Some("user-bob"),
            user_claim_conflict: false,
            outbound_bearer: "tok-refreshed",
        }
    ));
    // Revoked key during wait returns 401.
    let revoked = evaluate_context_history_admission(
        &ContextHistoryRequestCheck {
            method: "POST",
            pathname: "/v1/alpha/history/v2/list_windows",
            relay_activated: true,
            principal_id: Some("p-alice"),
            session_id: Some("sess-1"),
            root_header: None,
            destination_url: dest,
            substitute_main_credential: true,
            revalidated_principal_id: None,
            relay_still_activated_before_dispatch: true,
        },
        &mut store,
        3_000,
    )
    .unwrap_err();
    assert_eq!(revoked.status, 401);

    // Search & Memories admission checks.
    assert_eq!(
        evaluate_search_admission(&SearchAdmissionCheck {
            requested_model: Some(NATIVE_RESERVE_MODEL),
            provider_name: "openai",
            reserve_eligible: true,
            key_scope: None,
            bearer_is_proxy_secret: false,
            admission_from_bearer: false,
        })
        .unwrap_err()
        .status,
        400
    );
    let scoped = KeyScopeRule {
        allowed_providers: Some(vec!["openai".into()]),
        allowed_models: Some(vec!["gpt-5".into()]),
    };
    assert_eq!(
        evaluate_memories_admission("openai", Some(&scoped), Some("p1"), Some("p1"))
            .unwrap_err()
            .status,
        403
    );
    assert!(search_429_should_cooldown_model_account(
        429,
        false,
        br#"{"error":{"code":"usage_limit_reached"}}"#
    ));
    assert!(!search_429_should_cooldown_model_account(
        429,
        false,
        br#"{"error":{"code":"rate_limit_exceeded"}}"#
    ));
}
