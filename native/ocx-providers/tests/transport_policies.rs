//! P15-32 integration tests: OpenRouter & Vercel Gateway routing preservation,
//! deterministic-clock Mistral pacing (zero sleeps), OpenCode Go session pinning,
//! and NanoGPT / ChatGPT request compression policy decisions.
#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;

use ocx_providers::transport::compression::{
    CompressionCodec, CompressionDecision, MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES,
    MAX_COMPRESSIBLE_BODY_BYTES, MIN_COMPRESSIBLE_BODY_BYTES, NANOGPT_AUTO_COMPRESSION_MIN_BYTES,
    UpstreamRequestCompression, decide_request_compression, is_canonical_codex_responses_url,
    is_nanogpt_chat_responses_url,
};
use ocx_providers::transport::mistral_pacing::{
    DEFAULT_MAX_WAIT_MS, ManualClock, MistralBudgetPacer, MistralMinuteRefusal, PacingDecision,
    PacingOverloadReason, RequestPacingRule, derive_mistral_pacing_identity,
    mistral_minute_refusal, parse_retry_after_ms, request_pacing_interval_ms,
};
use ocx_providers::transport::opencode_go::{
    OPENCODE_GO_SESSION_HEADER, derive_opencode_go_session_id, resolve_opencode_go_session_headers,
};
use ocx_providers::transport::openrouter::{
    OpenRouterProviderRouting, apply_openrouter_routing_block, openrouter_routing_config_error,
};
use ocx_providers::transport::vercel_gateway::{
    VercelGatewayRouting, VercelGatewaySort, apply_vercel_gateway_routing_block,
    vercel_gateway_routing_config_error,
};
use ocx_providers::{OrderedMap, ProviderAuthKind, ProviderCatalog, ProviderConfig};
use ocx_wire::JsonDoc;

fn load_catalog() -> ProviderCatalog {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../data/providers");
    let reg = fs::read_to_string(dir.join("registry.v1.json")).unwrap();
    let cap = fs::read_to_string(dir.join("capability-map.json")).unwrap();
    ProviderCatalog::load(&reg, &cap, None).unwrap()
}

#[test]
fn openrouter_and_vercel_gateway_routing_block_preservation() {
    let or_pref = OpenRouterProviderRouting {
        order: Some(vec!["anthropic".to_owned(), "bedrock".to_owned()]),
        only: None,
        allow_fallbacks: Some(false),
    };
    let or_cfg = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://openrouter.ai/api/v1".to_owned(),
        ..Default::default()
    };
    assert!(openrouter_routing_config_error(&or_cfg, Some(&or_pref), None).is_none());

    let bad_or_cfg = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://openrouter.ai.evil.test/api/v1".to_owned(),
        ..Default::default()
    };
    assert!(openrouter_routing_config_error(&bad_or_cfg, Some(&or_pref), None).is_some());

    let raw = r#"{"model":"anthropic/claude-opus-4.6","messages":[]}"#;
    let mut doc = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_openrouter_routing_block(
        &mut doc,
        "https://openrouter.ai/api/v1/",
        "anthropic/claude-opus-4.6",
        Some(&or_pref),
        None
    ));
    assert_eq!(
        doc.get("provider").unwrap().to_json_string(),
        r#"{"order":["anthropic","bedrock"],"allow_fallbacks":false}"#
    );

    // Non-canonical OpenRouter target: 0 bytes changed
    let mut neg_or = JsonDoc::parse_str(raw).unwrap();
    assert!(!apply_openrouter_routing_block(
        &mut neg_or,
        "https://openrouter.ai:8443/api/v1",
        "anthropic/claude-opus-4.6",
        Some(&or_pref),
        None
    ));
    assert_eq!(neg_or.to_json_string(), raw);

    // Vercel AI Gateway routing
    let vg_pref = VercelGatewayRouting {
        order: Some(vec!["vertex".to_owned()]),
        only: None,
        sort: Some(VercelGatewaySort::Ttft),
    };
    let vg_cfg = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://ai-gateway.vercel.sh/v1".to_owned(),
        ..Default::default()
    };
    assert!(vercel_gateway_routing_config_error(&vg_cfg, Some(&vg_pref), None).is_none());

    let mut vg_doc = JsonDoc::parse_str(raw).unwrap();
    assert!(apply_vercel_gateway_routing_block(
        &mut vg_doc,
        "https://ai-gateway.vercel.sh/v1",
        "anthropic/claude-opus-4.6",
        Some(&vg_pref),
        None
    ));
    assert_eq!(
        vg_doc.get("provider").unwrap().to_json_string(),
        r#"{"order":["vertex"],"sort":"ttft"}"#
    );

    let mut vg_neg = JsonDoc::parse_str(raw).unwrap();
    assert!(!apply_vercel_gateway_routing_block(
        &mut vg_neg,
        "https://ai-gateway.vercel.sh/v2",
        "anthropic/claude-opus-4.6",
        Some(&vg_pref),
        None
    ));
    assert_eq!(vg_neg.to_json_string(), raw);
}

#[test]
fn mistral_deterministic_clock_pacing_and_refusal_classification() {
    // Request pacing interval calculation (max of provider, model, key RPM & min_interval_ms)
    let prov = RequestPacingRule {
        requests_per_minute: Some(30.0), // 2000ms
        min_interval_ms: Some(1500.0),
        max_concurrent_requests: None,
    };
    let model = RequestPacingRule {
        requests_per_minute: Some(12.0), // 5000ms
        min_interval_ms: None,
        max_concurrent_requests: None,
    };
    assert_eq!(
        request_pacing_interval_ms(true, Some(&prov), Some(&model), None),
        5000.0
    );
    assert_eq!(
        request_pacing_interval_ms(false, Some(&prov), Some(&model), None),
        0.0
    );

    // Refusal classification
    assert_eq!(
        mistral_minute_refusal(&[
            ("x-ratelimit-limit-tokens-minute", "10000"),
            ("x-ratelimit-remaining-tokens-minute", "0"),
        ]),
        MistralMinuteRefusal::Temporary
    );
    assert_eq!(
        mistral_minute_refusal(&[
            ("x-ratelimit-limit-tokens-minute", "10000"),
            ("x-ratelimit-tokens-query-cost", "12000"),
        ]),
        MistralMinuteRefusal::ChargeAboveAllowance
    );
    assert_eq!(
        mistral_minute_refusal(&[
            ("x-ratelimit-limit-tokens-month", "1000000"),
            ("x-ratelimit-remaining-tokens-month", "0"),
            ("x-ratelimit-limit-tokens-minute", "10000"),
            ("x-ratelimit-remaining-tokens-minute", "0"),
        ]),
        MistralMinuteRefusal::Unknown
    );

    // Retry-After seconds, RFC 7231 IMF-fixdate, and malformed overflow-year rejection
    assert_eq!(
        parse_retry_after_ms(&[("Retry-After", "2.5")], 1000),
        Some(2500)
    );
    let epoch_1994 = 784_111_777_000_u64; // Sun, 06 Nov 1994 08:49:37 GMT
    assert_eq!(
        parse_retry_after_ms(
            &[("retry-after", "Sun, 06 Nov 1994 08:49:37 GMT")],
            epoch_1994 - 4_000
        ),
        Some(4_000)
    );
    for malformed in [
        "Sun, 06 Nov 999999999999999 08:49:37 GMT",
        "Sun, 06 Nov -9223372036854775808 08:49:37 GMT",
        "Sun, 06 Nov 1969 08:49:37 GMT",
        "Sun, 06 Nov 10000 08:49:37 GMT",
    ] {
        assert_eq!(
            parse_retry_after_ms(&[("Retry-After", malformed)], 1000),
            None
        );
    }

    // Deterministic clock pacer: zero sleeps!
    let clock = ManualClock::new(10_000);
    let mut pacer = MistralBudgetPacer::new(clock);
    let id = derive_mistral_pacing_identity("Bearer k1", "mistral-large-4");
    assert_eq!(id.len(), 64);

    assert_eq!(
        pacer.plan_acquire(&id, DEFAULT_MAX_WAIT_MS),
        PacingDecision::Admit {
            probe_generation: None
        }
    );

    // Observe 429 with Retry-After: 5
    pacer.observe(&id, &[("retry-after", "5")], 429);
    assert_eq!(
        pacer.plan_acquire(&id, DEFAULT_MAX_WAIT_MS),
        PacingDecision::WaitMs(5_000)
    );
    // Max wait below 5s returns QueueExpired overload
    assert_eq!(
        pacer.plan_acquire(&id, 3_000),
        PacingDecision::Overload {
            reason: PacingOverloadReason::QueueExpired,
            retry_after_secs: 5
        }
    );

    // Advance deterministic clock past deadline -> admits single recovery probe (gen 1)
    pacer.clock().advance(5_000);
    assert_eq!(
        pacer.plan_acquire(&id, DEFAULT_MAX_WAIT_MS),
        PacingDecision::Admit {
            probe_generation: Some(1)
        }
    );
    // Concurrent waiter waits for in-flight probe
    assert_eq!(
        pacer.plan_acquire(&id, 10_000),
        PacingDecision::WaitForProbe {
            max_remaining_ms: 10_000
        }
    );
    // A newer 429 arrives while probe gen 1 is in flight -> bumps generation to 2
    pacer.observe(&id, &[("retry-after", "2")], 429);
    // Stale probe gen 1 releasing with success MUST NOT clear gen 2 recovery!
    pacer.release_probe(&id, 1, true);
    assert_eq!(
        pacer.plan_acquire(&id, DEFAULT_MAX_WAIT_MS),
        PacingDecision::WaitMs(2_000)
    );
    pacer.clock().advance(2_000);
    assert_eq!(
        pacer.plan_acquire(&id, DEFAULT_MAX_WAIT_MS),
        PacingDecision::Admit {
            probe_generation: Some(2)
        }
    );
    // Duplicate/stale gen 1 release MUST NOT clear active probe gen 2
    pacer.release_probe(&id, 1, true);
    assert_eq!(
        pacer.plan_acquire(&id, 5_000),
        PacingDecision::WaitForProbe {
            max_remaining_ms: 5_000
        }
    );
    // Releasing active probe gen 2 with success clears recovery state
    pacer.release_probe(&id, 2, true);
    assert_eq!(
        pacer.plan_acquire(&id, DEFAULT_MAX_WAIT_MS),
        PacingDecision::Admit {
            probe_generation: None
        }
    );

    // Eviction floor (`evicted_until`): filling past MAX_IDENTITIES (128) forces unknown identity to wait
    let mut evict_pacer = MistralBudgetPacer::new(ManualClock::new(1_000));
    for i in 0..130 {
        let k = format!("id-{i}");
        evict_pacer.observe(&k, &[("retry-after", "10")], 429);
    }
    assert_eq!(
        evict_pacer.plan_acquire("brand-new-identity", DEFAULT_MAX_WAIT_MS),
        PacingDecision::WaitMs(10_000)
    );
}

#[test]
fn opencode_go_session_pinning_key_derivation_and_headers() {
    let catalog = load_catalog();
    let k1 = derive_opencode_go_session_id("lane-alpha", "openai-chat");
    let k2 = derive_opencode_go_session_id("lane-alpha", "openai-responses");
    assert!(k1.starts_with("ocx_"));
    assert_eq!(k1.len(), 36);
    assert_ne!(k1, k2);
    assert_eq!(
        k1,
        derive_opencode_go_session_id("lane-alpha", "openai-chat")
    );

    let go_cfg = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://opencode.ai/zen/go/v1".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    let hdrs = resolve_opencode_go_session_headers(&catalog, &go_cfg, &go_cfg, Some("lane-alpha"))
        .expect("canonical Go destination gets session header");
    assert_eq!(
        hdrs.get(OPENCODE_GO_SESSION_HEADER).map(String::as_str),
        Some(k1.as_str())
    );

    // Existing operator header (case-insensitive) is preserved (None returned)
    let mut existing = OrderedMap::new();
    existing.insert("X-OpenCode-Session", "custom-pinned".to_owned());
    let mut with_hdr = go_cfg.clone();
    with_hdr.headers = Some(existing);
    assert!(
        resolve_opencode_go_session_headers(&catalog, &with_hdr, &with_hdr, Some("lane-alpha"))
            .is_none()
    );

    // Lookalike host gets no session header
    let evil = ProviderConfig {
        adapter: "openai-chat".to_owned(),
        base_url: "https://opencode.ai.evil.test/zen/go/v1".to_owned(),
        auth_mode: Some(ProviderAuthKind::Key),
        ..Default::default()
    };
    assert!(
        resolve_opencode_go_session_headers(&catalog, &evil, &evil, Some("lane-alpha")).is_none()
    );
}

#[test]
fn nanogpt_and_codex_compression_policy_decisions() {
    assert!(is_nanogpt_chat_responses_url(
        "https://nano-gpt.com/api/v1/chat/completions"
    ));
    assert!(is_nanogpt_chat_responses_url(
        "https://api.nano-gpt.com/api/v1/responses"
    ));
    assert!(!is_nanogpt_chat_responses_url(
        "https://evil-nano-gpt.com/api/v1/chat/completions"
    ));
    assert!(is_canonical_codex_responses_url(
        "https://chatgpt.com/backend-api/codex/responses"
    ));
    assert!(is_canonical_codex_responses_url(
        "https://chatgpt.com/backend-api/codex/responses/compact"
    ));

    // NanoGPT boundary checks: 4 MiB..=16 MiB -> Background(Gzip)
    let url = "https://nano-gpt.com/api/v1/chat/completions";
    assert_eq!(
        decide_request_compression(url, NANOGPT_AUTO_COMPRESSION_MIN_BYTES - 1, false, None),
        CompressionDecision::None
    );
    assert_eq!(
        decide_request_compression(url, NANOGPT_AUTO_COMPRESSION_MIN_BYTES, false, None),
        CompressionDecision::Background(CompressionCodec::Gzip)
    );
    assert_eq!(
        decide_request_compression(url, MAX_COMPRESSIBLE_BODY_BYTES, false, None),
        CompressionDecision::Background(CompressionCodec::Gzip)
    );
    assert_eq!(
        decide_request_compression(url, MAX_COMPRESSIBLE_BODY_BYTES + 1, false, None),
        CompressionDecision::None
    );
    assert_eq!(
        decide_request_compression(url, NANOGPT_AUTO_COMPRESSION_MIN_BYTES, true, None),
        CompressionDecision::None
    );

    // Canonical Codex Responses: sync vs background vs off
    let codex = "https://chatgpt.com/backend-api/codex/responses";
    assert_eq!(
        decide_request_compression(
            codex,
            MIN_COMPRESSIBLE_BODY_BYTES - 1,
            false,
            Some(UpstreamRequestCompression::Zstd)
        ),
        CompressionDecision::None
    );
    assert_eq!(
        decide_request_compression(
            codex,
            MIN_COMPRESSIBLE_BODY_BYTES,
            false,
            Some(UpstreamRequestCompression::Zstd)
        ),
        CompressionDecision::Sync(CompressionCodec::Zstd)
    );
    assert_eq!(
        decide_request_compression(codex, MAX_COMPRESSIBLE_BODY_BYTES + 1, false, None),
        CompressionDecision::Background(CompressionCodec::Zstd)
    );
    assert_eq!(
        decide_request_compression(
            codex,
            MAX_COMPRESSIBLE_BODY_BYTES + 1,
            false,
            Some(UpstreamRequestCompression::Off)
        ),
        CompressionDecision::None
    );
    assert_eq!(
        decide_request_compression(
            codex,
            MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES + 1,
            false,
            None
        ),
        CompressionDecision::None
    );
}
