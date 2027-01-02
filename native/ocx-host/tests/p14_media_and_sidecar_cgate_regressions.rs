#![forbid(unsafe_code)]

//! Regression tests for every P0, P1, and P2 finding from Wave 6M C-Gate Round 1.

use ocx_host::media_and_sidecar::audio::{
    AUDIO_FIELD_MAX_BYTES, DictationFrameValidator, LIST_TRANSCRIPTION_MODEL,
    TranscriptionValidationInput, validate_transcription_input,
};
use ocx_host::media_and_sidecar::images_artifacts::{
    DestinationKind, ImageAdmissionDecision, ImagePoolAdmissionInput, assess_url_destination,
    evaluate_images_admission, parse_url_basic,
};
use ocx_host::media_and_sidecar::live::upstream_live_call_id;
use ocx_host::media_and_sidecar::search_history::{
    ContextOwnerKind, ContextOwnerObservation, ContextSessionOwnerStore,
    context_experimental_enabled, search_429_should_cooldown_model_account,
};
use ocx_host::media_and_sidecar::videos::{safe_xai_error_detail, sanitize_public_video_job};
use serde_json::{Map, json};

#[test]
fn p0_1_ssrf_backslash_authority_confusion_and_port_plus_sign_guards() {
    // Backslash authority confusion MUST classify the real WHATWG host, never the decoy after @.
    assert_eq!(
        assess_url_destination("https://169.254.169.254\\@93.184.216.34/latest")
            .unwrap()
            .kind,
        DestinationKind::Metadata
    );
    assert_eq!(
        assess_url_destination("https://127.0.0.1\\@example.com/img.png")
            .unwrap()
            .kind,
        DestinationKind::Loopback
    );
    assert_eq!(
        assess_url_destination("https://127.0.0.1\\secret")
            .unwrap()
            .kind,
        DestinationKind::Loopback
    );
    // Reject invalid IPv6 port and overflowing u16 port.
    assert!(parse_url_basic("https://[2001:4860:4860::8888]:notaport/x").is_none());
    assert!(parse_url_basic("https://[2001:4860:4860::8888]:99999/x").is_none());
    assert!(parse_url_basic("https://example.com:70000/x").is_none());
    assert!(parse_url_basic("https://[2001:4860:4860::8888]:443/x").is_some());
    // Reject leading '+' in IPv4 numeric components (not classified as IPv4).
    assert_eq!(
        assess_url_destination("https://+127.0.0.1/img.png")
            .unwrap()
            .kind,
        DestinationKind::Hostname
    );
}

#[test]
fn p1_3_toml_parser_fails_closed_on_multiline_strings_syntax_errors_and_duplicates() {
    // Multiline string containing fake section header MUST NOT activate the relay!
    let multiline_basic = "description = \"\"\"\n[features]\ncontext_management = true\n\"\"\"\n";
    assert!(!context_experimental_enabled(multiline_basic));
    let multiline_lit = "description = '''\n[features]\ncontext_management = true\n'''\n";
    assert!(!context_experimental_enabled(multiline_lit));

    // Unclosed multiline string fails closed.
    assert!(!context_experimental_enabled(
        "[features]\ncontext_management = true\nnote = \"\"\"\nunclosed"
    ));

    // Duplicate keys or trailing malformed syntax fails closed.
    assert!(!context_experimental_enabled(
        "[features]\ncontext_management = true\ncontext_management = false\n"
    ));
    assert!(!context_experimental_enabled(
        "[features]\ncontext_management = true\n[[broken\n"
    ));

    // Additional valid TOML forms work.
    assert!(context_experimental_enabled(
        "features.context_management = { experimental_mode = true }\n"
    ));
    assert!(context_experimental_enabled(
        "[features]\ncontext_management.experimental_mode = true\n"
    ));
}

#[test]
fn p1_4_search_429_matches_exact_7_codes_and_strict_envelope_rules() {
    for code in [
        "usage_limit_exceeded",
        "insufficient_quota",
        "credit_balance_exhausted",
        "organization_spend_limit_exceeded",
        "project_spend_limit_exceeded",
        "organization_usage_limit_exceeded",
        "usage_limit_reached",
    ] {
        let body = format!(r#"{{"error":{{"code":"{code}","type":"{code}"}}}}"#);
        assert!(
            search_429_should_cooldown_model_account(429, false, body.as_bytes()),
            "expected cooldown for {code}"
        );
    }
    // Codes outside the 7-code TS set MUST NOT cool down.
    assert!(!search_429_should_cooldown_model_account(
        429,
        false,
        br#"{"error":{"code":"quota_exceeded"}}"#
    ));
    assert!(!search_429_should_cooldown_model_account(
        429,
        false,
        br#"{"error":{"code":"usage_not_included"}}"#
    ));
    // Disagreeing code vs type fails closed.
    assert!(!search_429_should_cooldown_model_account(
        429,
        false,
        br#"{"error":{"code":"usage_limit_exceeded","type":"rate_limit_exceeded"}}"#
    ));
    // Root code + error object ambiguity fails closed.
    assert!(!search_429_should_cooldown_model_account(
        429,
        false,
        br#"{"code":"usage_limit_exceeded","error":{"code":"usage_limit_exceeded"}}"#
    ));
    // Duplicate JSON keys fail closed.
    assert!(!search_429_should_cooldown_model_account(
        429,
        false,
        br#"{"error":{"code":"rate_limit_exceeded","code":"usage_limit_exceeded"}}"#
    ));
}

#[test]
fn p1_5_strict_image_model_refuses_cca_substitution() {
    let input = ImagePoolAdmissionInput {
        requested_model: Some("gpt-image-2".into()),
        strict_model_header: Some("1".into()),
        caller_bearer: None,
        proxy_admission_secrets: vec![],
        key_scope: None,
        forward_provider_name: None,
        forward_mode: None,
        keyed_provider_name: None,
        cca_enabled: true,
    };
    assert!(matches!(
        evaluate_images_admission(&input),
        ImageAdmissionDecision::Refuse {
            status: 400,
            error_type: "invalid_request_error",
            ..
        }
    ));
    let exact_cca = ImagePoolAdmissionInput {
        requested_model: Some("gemini-3.1-flash-image".into()),
        ..input
    };
    assert_eq!(
        evaluate_images_admission(&exact_cca),
        ImageAdmissionDecision::UseCca
    );
}

#[test]
fn p1_6_public_video_job_preserves_safe_xai_error_detail_only() {
    assert_eq!(
        safe_xai_error_detail(
            "This model only supports the following quality value(s): high, low."
        )
        .as_deref(),
        Some("This model only supports the following quality value(s): low, high.")
    );
    assert_eq!(
        safe_xai_error_detail("`keyframes` is not supported for this model.").as_deref(),
        Some("`keyframes` is not supported for this model.")
    );
    assert_eq!(
        safe_xai_error_detail("1080p video resolution is not available for this model.").as_deref(),
        Some("1080p video resolution is not available for this model.")
    );
    assert_eq!(
        safe_xai_error_detail("Too many keyframes: 5. Maximum allowed is 3.").as_deref(),
        Some("Too many keyframes: 5. Maximum allowed is 3.")
    );
    assert_eq!(
        safe_xai_error_detail(
            "`keyframes` timestamp 8.5s must be strictly inside the clip (0 < t < 8s)."
        )
        .as_deref(),
        Some("`keyframes` timestamp 8.5s must be strictly inside the clip (0 < t < 8s).")
    );
    assert!(safe_xai_error_detail("leaked Bearer sk-secret").is_none());

    let mut raw = Map::new();
    raw.insert(
        "error".into(),
        json!({
            "code": "invalid_argument",
            "message": "1080p video resolution is not available for this model."
        }),
    );
    let clean = sanitize_public_video_job(&raw, "video_ocx_1", Some("m"));
    assert_eq!(
        clean["error"]["message"],
        "1080p video resolution is not available for this model."
    );
}

#[test]
fn p1_7_audio_keywords_16kib_cap_and_p2_polish() {
    let wav = b"RIFF\x24\x00\x00\x00WAVE";
    let huge_kw = vec!["a".repeat(AUDIO_FIELD_MAX_BYTES + 1)];
    let err = validate_transcription_input(&TranscriptionValidationInput {
        file_bytes_head: wav,
        file_size: 1024,
        model: LIST_TRANSCRIPTION_MODEL,
        response_format: "json",
        prompt: None,
        language: None,
        keywords: &huge_kw,
        languages: &[],
    })
    .unwrap_err();
    assert_eq!(err.status, 413);

    // P2 #3: non-ASCII whitespace rejected in dictation audio.append.
    let mut validator = DictationFrameValidator::default();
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
            "vad": { "type": "server_vad" }
        }
    })
    .to_string();
    assert!(validator.validate_text_frame(&start));
    assert!(
        !validator.validate_text_frame("{\"type\":\"audio.append\",\"audio\":\"AAA=\u{00a0}\"}")
    );

    // P2 #4: non-http(s) schemes and scheme-relative credentials rejected in upstream_live_call_id.
    assert!(upstream_live_call_id(Some("javascript:/rtc_123")).is_none());
    assert!(upstream_live_call_id(Some("data:x,/rtc_123")).is_none());
    assert!(upstream_live_call_id(Some("//user:pass@evil.com/v1/rtc_123")).is_none());
    assert_eq!(
        upstream_live_call_id(Some("/v1/live/rtc_%61bc")),
        Some("rtc_abc".into())
    );

    // P2 #5: destination normalization (case + default :443 port) in ContextSessionOwnerStore.
    let mut store = ContextSessionOwnerStore::with_salt([0x55u8; 32]);
    store.record(
        &ContextOwnerObservation {
            principal_id: "p1".into(),
            root_session_id: "s1".into(),
            destination_url: "HTTPS://ChatGPT.COM:443/backend-api/codex/".into(),
            kind: ContextOwnerKind::Stored,
            account_id: Some("acct-1".into()),
            chatgpt_account_id: Some("ws-1".into()),
            stable_user_id: Some("u1".into()),
            user_claim_conflict: false,
            outbound_bearer: "tok".into(),
        },
        1_000,
    );
    assert!(
        store
            .get("p1", "s1", "https://chatgpt.com/backend-api/codex", 2_000)
            .is_some()
    );
}
