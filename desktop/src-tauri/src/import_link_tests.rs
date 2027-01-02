use super::{
    build_delivery_script, emit_diagnostic_with, extract_first_candidate_from_args,
    is_deep_link_candidate, is_same_document_navigation, DeepLinkAction, DeliveryDecision,
    DiagnosticStatus, ImportLinkError, ImportLinkQueue, RedactedLinkDiagnostic,
    ValidatedImportLink, HANDOFF_SCHEMA, HOST_DOM_EVENT, HOST_WINDOW_PROPERTY, MAX_QUERY_PARAMS,
    MAX_QUERY_VALUE_LEN, MAX_QUEUED_LINKS, MAX_URL_LEN,
};
use crate::endpoint::ProxyEndpoint;
use tauri::Url;

fn loopback(port: u16) -> ProxyEndpoint {
    ProxyEndpoint {
        host: "127.0.0.1",
        port,
    }
}

#[test]
fn parses_valid_import_and_hub_deep_links_deterministically() {
    let link = ValidatedImportLink::parse(
        "OCX://Import/Provider?source=hub&provider=openai&payload=eyJmb28iOiJiYXIifQ",
    )
    .expect("valid ocx import link");
    assert_eq!(link.action(), DeepLinkAction::Import);
    assert_eq!(link.subpath(), &["provider".to_owned()]);
    assert_eq!(link.param("provider"), Some("openai"));
    assert_eq!(link.param("source"), Some("hub"));

    let url_a = link.handoff_url(loopback(10100), "sess-123");
    let url_b = link.handoff_url(loopback(10100), "sess-123");
    assert_eq!(url_a, url_b);
    assert_eq!(
        url_a,
        "http://127.0.0.1:10100/?desktop_session=sess-123#/providers?import_draft=1&action=import&target=provider&provider=openai&source=hub"
    );

    let hub = ValidatedImportLink::parse("ocx://hub/connect?name=team-hub&kind=remote")
        .expect("valid ocx hub link");
    assert_eq!(hub.action(), DeepLinkAction::Hub);
    assert_eq!(
        hub.handoff_url(loopback(10101), "sess-456"),
        "http://127.0.0.1:10101/?desktop_session=sess-456#/remote?import_draft=1&action=hub&target=connect&kind=remote&name=team-hub"
    );
}

#[test]
fn handoff_payload_requires_review_and_never_auto_applies() {
    let link = ValidatedImportLink::parse("ocx://import/draft?provider=anthropic&preset=fast")
        .expect("valid draft link");
    let handoff = link.to_handoff();
    assert_eq!(handoff.schema, HANDOFF_SCHEMA);
    assert_eq!(handoff.scheme, "ocx");
    assert_eq!(handoff.action, DeepLinkAction::Import);
    assert!(handoff.requires_review);
    assert!(!handoff.auto_apply);
    assert_eq!(
        handoff.params.get("provider").map(String::as_str),
        Some("anthropic")
    );

    let script = build_delivery_script(&handoff).expect("delivery script");
    assert!(script.contains(HOST_WINDOW_PROPERTY));
    assert!(script.contains(HOST_DOM_EVENT));
    assert!(script.contains("\"requiresReview\":true"));
    assert!(script.contains("\"autoApply\":false"));
}

#[test]
fn rejects_non_ocx_schemes_and_missing_authority() {
    for raw in [
        "https://import/provider",
        "http://127.0.0.1:10100/#/usage",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "tauri://localhost/index.html",
    ] {
        assert_eq!(
            ValidatedImportLink::parse(raw).unwrap_err(),
            ImportLinkError::UnsupportedScheme,
            "{raw}"
        );
    }
    assert_eq!(
        ValidatedImportLink::parse("ocx:import?provider=openai").unwrap_err(),
        ImportLinkError::MissingAuthority
    );
    assert_eq!(
        ValidatedImportLink::parse("").unwrap_err(),
        ImportLinkError::Empty
    );
}

#[test]
fn rejects_overlong_urls_control_chars_whitespace_and_injection_vectors() {
    let overlong = format!("ocx://import?payload={}", "a".repeat(MAX_URL_LEN));
    assert_eq!(
        ValidatedImportLink::parse(&overlong).unwrap_err(),
        ImportLinkError::TooLong
    );

    for raw in [
        "ocx://import?token=abc\0def",
        "ocx://import?token=abc\ndef",
        "ocx://import?token=abc\rdef",
        "ocx://import?token=abc\x7fdef",
        "ocx://import?token=abc%00def",
        "ocx://import?token=abc%0Adef",
        "ocx://import?token=abc%0ddef",
        "ocx://import?token=abc%1Fdef",
        "ocx://import?token=abc%7fdef",
    ] {
        assert_eq!(
            ValidatedImportLink::parse(raw).unwrap_err(),
            ImportLinkError::ControlCharacter,
            "{raw}"
        );
    }

    assert_eq!(
        ValidatedImportLink::parse("ocx://import?provider=open ai").unwrap_err(),
        ImportLinkError::Whitespace
    );
    assert_eq!(
        ValidatedImportLink::parse("ocx://user:secret@import/draft").unwrap_err(),
        ImportLinkError::ForbiddenUserInfo
    );
    assert_eq!(
        ValidatedImportLink::parse("ocx://import:8080/draft").unwrap_err(),
        ImportLinkError::ForbiddenPort
    );
    assert_eq!(
        ValidatedImportLink::parse("ocx://import/draft#evil-hash").unwrap_err(),
        ImportLinkError::ForbiddenFragment
    );
    assert_eq!(
        ValidatedImportLink::parse("ocx://evil.example/steal").unwrap_err(),
        ImportLinkError::UnsupportedAction
    );
    for bad_path in [
        "ocx://import/../etc/passwd",
        "ocx://import/./draft",
        "ocx://import/%2e%2e/etc",
        "ocx://import/a/b/c",
        "ocx://import/a//b",
        "ocx://import/bad%20seg",
        "ocx://import/a\\b",
    ] {
        assert_eq!(
            ValidatedImportLink::parse(bad_path).unwrap_err(),
            ImportLinkError::InvalidPath,
            "{bad_path}"
        );
    }

    let too_many_params = format!(
        "ocx://import?{}",
        (0..=MAX_QUERY_PARAMS)
            .map(|i| format!("k{i}=v"))
            .collect::<Vec<_>>()
            .join("&")
    );
    assert_eq!(
        ValidatedImportLink::parse(&too_many_params).unwrap_err(),
        ImportLinkError::TooManyQueryParams
    );

    let long_val = format!(
        "ocx://import?payload={}",
        "x".repeat(MAX_QUERY_VALUE_LEN + 1)
    );
    assert_eq!(
        ValidatedImportLink::parse(&long_val).unwrap_err(),
        ImportLinkError::QueryValueTooLong
    );
}

#[test]
fn seeded_secrets_never_appear_in_logs_display_debug_or_handoff_urls() {
    let secret = "SK_LIVE_SEEDED_CANARY_9f8e7d6c5b4a3210";
    let payload_secret = "PAYLOAD_SEEDED_CANARY_deadbeefcafe0123";
    let raw_valid = format!(
        "ocx://import/provider?provider=openai&token={secret}&api_key={secret}&payload={payload_secret}"
    );
    let link = ValidatedImportLink::parse(&raw_valid).expect("valid link with secrets");
    let handoff = link.to_handoff();
    let handoff_url = link.handoff_url(loopback(10100), "session-ok");
    let handoff_hash = link.handoff_hash();
    let diag = RedactedLinkDiagnostic::accepted(link.action(), DiagnosticStatus::QueuedColdStart);

    let mut logged = Vec::new();
    emit_diagnostic_with(&diag, |line| logged.push(line.to_owned()));

    let surfaces = [
        format!("{link}"),
        format!("{link:?}"),
        format!("{handoff}"),
        format!("{handoff:?}"),
        format!("{diag}"),
        format!("{diag:?}"),
        handoff_url.clone(),
        handoff_hash,
        logged.join("\n"),
    ];
    for surface in &surfaces {
        assert!(
            !surface.contains(secret),
            "token secret leaked into surface: {surface}"
        );
        assert!(
            !surface.contains(payload_secret),
            "payload secret leaked into surface: {surface}"
        );
        assert!(
            !surface.contains(&raw_valid),
            "raw link leaked into surface: {surface}"
        );
    }
    assert_eq!(
        logged,
        vec!["ocx-deep-link scheme=ocx action=import status=queued_cold_start".to_owned()]
    );

    // Rejected URLs carrying secrets in host, userinfo, query, or scheme must also leak 0 bytes.
    let bad_cases = [
        format!("ocx://{secret}:pass@import?token={payload_secret}"),
        format!("ocx://{secret}/path?payload={payload_secret}"),
        format!("https://evil.example/{secret}?payload={payload_secret}"),
        format!("ocx://import?token={secret}\n{payload_secret}"),
    ];
    for bad in bad_cases {
        let err = ValidatedImportLink::parse(&bad).unwrap_err();
        let rejected = RedactedLinkDiagnostic::rejected(&bad, err);
        let mut rejected_logs = Vec::new();
        emit_diagnostic_with(&rejected, |line| rejected_logs.push(line.to_owned()));
        for surface in [
            format!("{err}"),
            format!("{err:?}"),
            format!("{rejected}"),
            format!("{rejected:?}"),
            rejected_logs.join("\n"),
        ] {
            assert!(!surface.contains(secret), "secret leaked: {surface}");
            assert!(
                !surface.contains(payload_secret),
                "payload secret leaked: {surface}"
            );
        }
    }
}

#[test]
fn cold_start_queue_buffers_until_ready_and_warm_start_forwards_immediately() {
    let queue = ImportLinkQueue::new();
    let first = ValidatedImportLink::parse("ocx://import?provider=openai").unwrap();
    let second = ValidatedImportLink::parse("ocx://hub/connect?name=home").unwrap();

    match queue.submit(first.clone()) {
        DeliveryDecision::QueuedColdStart { diagnostic } => {
            assert_eq!(diagnostic.scheme(), "ocx");
            assert_eq!(diagnostic.action(), "import");
            assert_eq!(diagnostic.status(), DiagnosticStatus::QueuedColdStart);
        }
        other => panic!("expected cold-start queue, got {other:?}"),
    }
    assert!(matches!(
        queue.submit(second.clone()),
        DeliveryDecision::QueuedColdStart { .. }
    ));
    assert_eq!(queue.pending_len(), 2);

    let drained = queue.mark_ready_and_drain(loopback(10100));
    assert_eq!(drained.len(), 2);
    assert_eq!(drained[0].1, first);
    assert_eq!(drained[1].1, second);
    assert!(drained[0].0 < drained[1].0);
    assert_eq!(queue.pending_len(), 0);
    assert_eq!(queue.ready_endpoint(), Some(loopback(10100)));

    let warm = ValidatedImportLink::parse("ocx://import/draft?provider=gemini").unwrap();
    let warm_seq = match queue.submit(warm.clone()) {
        DeliveryDecision::DeliverNow {
            endpoint,
            seq,
            link,
            diagnostic,
        } => {
            assert_eq!(endpoint, loopback(10100));
            assert!(seq > drained[1].0);
            assert_eq!(link, warm);
            assert_eq!(diagnostic.status(), DiagnosticStatus::ForwardedWarmStart);
            seq
        }
        other => panic!("expected immediate warm-start delivery, got {other:?}"),
    };

    // Stale cold-start seq cannot overwrite a newer warm-start delivery.
    assert!(queue.store_page_delivery(warm_seq, warm.to_handoff()));
    assert!(!queue.store_page_delivery(drained[1].0, second.to_handoff()));
    assert!(!queue.clear_page_delivery_up_to(drained[1].0));
    let taken = queue
        .take_page_delivery()
        .expect("newer warm draft preserved");
    assert_eq!(
        taken.params.get("provider").map(String::as_str),
        Some("gemini")
    );

    // Recovery resets readiness so links arriving mid-restart re-queue until the new port is ready.
    queue.mark_not_ready();
    assert_eq!(queue.ready_endpoint(), None);
    assert!(matches!(
        queue.submit(warm.clone()),
        DeliveryDecision::QueuedColdStart { .. }
    ));
    let recovered = queue.mark_ready_and_drain(loopback(10102));
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].1, warm);
}

#[test]
fn cold_start_queue_is_bounded_and_keeps_newest_entries() {
    let queue = ImportLinkQueue::new();
    for index in 0..(MAX_QUEUED_LINKS + 4) {
        let link = ValidatedImportLink::parse(&format!("ocx://import?provider=p{index}")).unwrap();
        assert!(matches!(
            queue.submit(link),
            DeliveryDecision::QueuedColdStart { .. }
        ));
    }
    assert_eq!(queue.pending_len(), MAX_QUEUED_LINKS);
    let drained = queue.mark_ready_and_drain(loopback(10100));
    assert_eq!(drained.len(), MAX_QUEUED_LINKS);
    assert_eq!(drained.first().unwrap().1.param("provider"), Some("p4"));
    assert_eq!(
        drained.last().unwrap().1.param("provider"),
        Some(&format!("p{}", MAX_QUEUED_LINKS + 3)[..])
    );
}

#[test]
fn same_document_navigation_detects_query_and_origin_changes() {
    let parse = |raw: &str| Url::parse(raw).expect("valid url");
    // Same origin, path, and query (only hash changes): same-document navigation.
    assert!(is_same_document_navigation(
        &parse("http://127.0.0.1:10100/?desktop_session=abc#/usage"),
        &parse(
            "http://127.0.0.1:10100/?desktop_session=abc#/providers?import_draft=1&action=import"
        ),
    ));
    // Tray-opened URL carries desktop=open in query: replacing to desktop_session-only reloads!
    assert!(!is_same_document_navigation(
        &parse("http://127.0.0.1:10100/?desktop=open&desktop_session=abc#/usage"),
        &parse(
            "http://127.0.0.1:10100/?desktop_session=abc#/providers?import_draft=1&action=import"
        ),
    ));
    // Bootstrap app origin to loopback dashboard reloads.
    assert!(!is_same_document_navigation(
        &parse("tauri://localhost/index.html"),
        &parse(
            "http://127.0.0.1:10100/?desktop_session=abc#/providers?import_draft=1&action=import"
        ),
    ));
    // Port change after proxy restart reloads.
    assert!(!is_same_document_navigation(
        &parse("http://127.0.0.1:10100/?desktop_session=abc#/usage"),
        &parse(
            "http://127.0.0.1:10101/?desktop_session=abc#/providers?import_draft=1&action=import"
        ),
    ));
}

#[test]
fn prelogged_enqueue_preserves_cold_and_warm_paths() {
    let queue = ImportLinkQueue::new();
    let cold = ValidatedImportLink::parse("ocx://import?provider=openai").unwrap();
    assert!(queue.enqueue_prelogged(cold.clone()).is_none());
    let drained = queue.mark_ready_and_drain(loopback(10100));
    assert_eq!(drained.len(), 1);
    assert_eq!(drained[0].1, cold);

    let warm = ValidatedImportLink::parse("ocx://hub/connect?name=team").unwrap();
    let immediate = queue
        .enqueue_prelogged(warm.clone())
        .expect("already ready returns immediate delivery");
    assert_eq!(immediate.0, loopback(10100));
    assert!(immediate.1 > drained[0].0);
    assert_eq!(immediate.2, warm);
}

#[test]
fn extracts_deep_link_candidate_from_argv_and_ignores_normal_flags() {
    assert!(!is_deep_link_candidate("--autostart"));
    assert!(!is_deep_link_candidate("/Applications/OpenCodex.app"));
    assert!(is_deep_link_candidate("ocx://import?provider=openai"));
    assert!(is_deep_link_candidate("OCX:broken"));

    let args = [
        "--autostart",
        "ocx://import/provider?provider=openai",
        "ocx://hub",
    ];
    assert_eq!(
        extract_first_candidate_from_args(args).as_deref(),
        Some("ocx://import/provider?provider=openai")
    );
    assert_eq!(extract_first_candidate_from_args(["--autostart"]), None);
}

#[test]
fn tauri_config_registers_ocx_scheme_without_widening_capabilities() {
    let conf: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
    assert_eq!(
        conf["plugins"]["deep-link"]["desktop"]["schemes"],
        serde_json::json!(["ocx"])
    );
    assert!(conf["plugins"]["deep-link"]["desktop"]
        .get("domains")
        .is_none());

    let default_cap: serde_json::Value =
        serde_json::from_str(include_str!("../capabilities/default.json"))
            .expect("valid default capability");
    assert!(default_cap.get("remote").is_none());
    let perms = default_cap["permissions"]
        .as_array()
        .expect("permissions array");
    assert!(
        !perms
            .iter()
            .filter_map(|p| p.as_str())
            .any(|p| p.starts_with("deep-link:")),
        "runtime OS deep-link registration permissions must not be granted to webviews"
    );
}
