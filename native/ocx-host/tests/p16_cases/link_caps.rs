#![forbid(unsafe_code)]

use ocx_host::link_caps::{
    BASE_AUTH, CapabilityVerification, ChallengeDecision, ChallengeIdentity, ChallengeRequest,
    ClientPreflightOutcome, HomeAnswerOptions, LINK_RELAY_AUTH_FAILED_CODE, LINK_RELAY_AUTH_PATH,
    LINK_RELAY_CAPS_HEADER, LINK_RELAY_CAPS_PROOF_HEADER, LINK_RELAY_CONNECTION_HEADER,
    LINK_RELAY_CONNECTION_PROOF_HEADER, LINK_RELAY_HOME_FEATURES_HEADER, LINK_RELAY_OFFER_HEADER,
    LINK_RELAY_PROBE_HEADER, LINK_RELAY_PROOF_HEADER, LinkAuthNegotiationCache,
    LinkRelaySessionBook, RelayDirection, UNSUPPORTED_REQUIRED_REASON, WsAdvertState,
    auth_failed_error_body, link_capability_proof, link_connection_proof, link_relay_proof,
    link_relay_proof_matches, link_websocket_state_proof, parse_capabilities,
    parse_challenge_query, signed_link_capabilities, valid_link_offer, verified_link_capabilities,
};

fn sample_id() -> (String, &'static str, &'static str, String) {
    (
        "aa".repeat(32),
        "key:22",
        "lnk_cafecafecafecafe",
        "bb".repeat(32),
    )
}

fn hdrs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

fn signed_reply(
    id: &ChallengeIdentity<'_>,
    features: &[&str],
    conn: Option<&str>,
) -> (String, Vec<(String, String)>) {
    let listener = link_relay_proof(
        id.fingerprint,
        RelayDirection::Listener,
        id.key_id,
        id.link_id,
        id.nonce,
    )
    .unwrap();
    let mut out = vec![(LINK_RELAY_PROOF_HEADER.to_owned(), listener.clone())];
    if !features.is_empty() {
        let (caps, proof) = signed_link_capabilities(id, features).unwrap();
        out.push((LINK_RELAY_CAPS_HEADER.to_owned(), caps));
        out.push((LINK_RELAY_CAPS_PROOF_HEADER.to_owned(), proof));
    }
    if let Some(generation) = conn {
        out.push((
            LINK_RELAY_CONNECTION_HEADER.to_owned(),
            generation.to_owned(),
        ));
        out.push((
            LINK_RELAY_CONNECTION_PROOF_HEADER.to_owned(),
            link_connection_proof(id, generation).unwrap(),
        ));
    }
    (listener, out)
}

fn make_req<'a>(
    params: &'a [(&'a str, &'a str)],
    headers: &'a [(String, String)],
    peer: &'a str,
) -> ChallengeRequest<'a> {
    ChallengeRequest {
        method: "GET",
        path: LINK_RELAY_AUTH_PATH,
        query_params: params,
        headers,
        peer: Some(peer),
    }
}

#[test]
fn link_caps_hmac_vectors_and_grammars_match_ts_authority() {
    let (fp, key_id, link_id, nonce) = sample_id();
    let id = ChallengeIdentity {
        fingerprint: &fp,
        key_id,
        link_id,
        nonce: &nonce,
    };

    assert_eq!(
        link_capability_proof(&id, "future/1;req,relay-auth/2").as_deref(),
        Some("7fd6aeacee03891a314ba10278fb5fb726a3913c4599c69c16f00dbeeae7cd2b")
    );
    let caller = link_relay_proof(&fp, RelayDirection::Caller, key_id, link_id, &nonce).unwrap();
    let listener =
        link_relay_proof(&fp, RelayDirection::Listener, key_id, link_id, &nonce).unwrap();
    assert_ne!(caller, listener);
    assert!(link_relay_proof_matches(Some(&caller), Some(&caller)));
    assert!(!link_relay_proof_matches(Some(&caller), Some(&listener)));
    assert!(!link_relay_proof_matches(
        Some(&caller.to_uppercase()),
        Some(&caller)
    ));

    let max_offer = (1..=8)
        .map(|i| format!("relay-auth/{i}"))
        .collect::<Vec<_>>()
        .join(",");
    let long_opaque = (0..8)
        .map(|i| format!("relay-auth/{}{i}", "9".repeat(68)))
        .collect::<Vec<_>>()
        .join(",");
    assert!(valid_link_offer(Some(&max_offer)));
    assert!(valid_link_offer(Some(&long_opaque)));
    assert!(!valid_link_offer(Some(&format!(
        "{long_opaque},relay-auth/2"
    ))));
    for bad in [
        "",
        "relay-auth/2,",
        "relay-auth/2,relay-auth/2",
        "other/2",
        "relay-auth/0",
        "relay-auth/01",
        "relay-auth/2, relay-auth/3",
    ] {
        assert!(!valid_link_offer(Some(bad)), "{bad:?}");
    }

    let max_caps = (0..64)
        .map(|i| format!("{i:080};req"))
        .collect::<Vec<_>>()
        .join(",");
    assert_eq!(parse_capabilities(&max_caps).unwrap().len(), 64);
    assert!(parse_capabilities(&"a".repeat(81)).is_none());
    let too_many = (0..65)
        .map(|i| format!("a{i:02}"))
        .collect::<Vec<_>>()
        .join(",");
    assert!(parse_capabilities(&too_many).is_none());
    for bad in [
        "", "a,,b", "b,a", "a,a;req", "a;req,a", "a;REQ", "a, b", ";req",
    ] {
        assert!(parse_capabilities(bad).is_none(), "{bad:?}");
    }

    let (raw, proof) =
        signed_link_capabilities(&id, &["link-request-zstd/1", "alpha;req"]).unwrap();
    assert_eq!(raw, "alpha;req,link-request-zstd/1,relay-auth/2");
    assert_eq!(
        link_capability_proof(&id, &raw).as_deref(),
        Some(proof.as_str())
    );
    assert_eq!(
        signed_link_capabilities(&id, &["relay-auth/2;req"])
            .unwrap()
            .0,
        "relay-auth/2;req"
    );

    assert!(link_connection_proof(&id, "home-1:7").is_some());
    assert!(link_connection_proof(&id, "").is_none());
    assert!(link_connection_proof(&id, "has space").is_none());
    assert!(link_websocket_state_proof(&id, WsAdvertState::On).is_some());
    assert!(link_websocket_state_proof(&id, WsAdvertState::Off).is_some());
}

#[test]
fn link_home_v2_challenge_reservation_probe_exemption_and_single_use_consume() {
    let (fp, key_id, link_id, nonce) = sample_id();
    let caller = link_relay_proof(&fp, RelayDirection::Caller, key_id, link_id, &nonce).unwrap();
    let mut book = LinkRelaySessionBook::new(5_000, 2);

    let query = format!("version=2&key=key%3A22&link={link_id}&nonce={nonce}&proof={caller}");
    assert_eq!(parse_challenge_query(&query).unwrap().key_id, "key:22");
    assert!(parse_challenge_query(&format!("{query}&extra=1")).is_none());
    assert!(parse_challenge_query(&format!("{query}&version=2")).is_none());

    let params = [
        ("version", "2"),
        ("key", key_id),
        ("link", link_id),
        ("nonce", nonce.as_str()),
        ("proof", caller.as_str()),
    ];
    let opts = HomeAnswerOptions {
        home_features: &["link-request-zstd/1", "alpha;req"],
        connection_generation: Some("home:1"),
        websocket_advertised: true,
    };
    let lookup = |_: &str, _: &str| vec![fp.clone()];

    for forbidden in ["authorization", "x-opencodex-api-key", "upgrade"] {
        let h = hdrs(&[(forbidden, "x")]);
        assert!(matches!(
            book.handle_challenge(
                &make_req(&params, &h, "127.0.0.1:41000"),
                1_000,
                lookup,
                &opts
            ),
            ChallengeDecision::Refused { status: 404, .. }
        ));
    }

    let probe_h = hdrs(&[
        (LINK_RELAY_PROBE_HEADER, "1"),
        (LINK_RELAY_OFFER_HEADER, "relay-auth/2"),
    ]);
    match book.handle_challenge(
        &make_req(&params, &probe_h, "127.0.0.1:41000"),
        1_000,
        lookup,
        &opts,
    ) {
        ChallengeDecision::Accepted {
            status,
            headers,
            reserved,
            extended_report,
            ..
        } => {
            assert_eq!((status, reserved, extended_report), (204, false, true));
            assert!(headers.iter().any(|(k, v)| {
                k == LINK_RELAY_CAPS_HEADER && v == "alpha;req,link-request-zstd/1,relay-auth/2"
            }));
            assert!(headers.iter().any(|(k, v)| {
                k == LINK_RELAY_HOME_FEATURES_HEADER && v == "link-request-zstd/1"
            }));
        }
        other => panic!("expected accepted probe, got {other:?}"),
    }
    assert_eq!(book.active_reservations(1_000), 0);

    let normal_h = hdrs(&[(LINK_RELAY_OFFER_HEADER, "relay-auth/2")]);
    let normal_req = make_req(&params, &normal_h, "127.0.0.1:41001");
    assert!(matches!(
        book.handle_challenge(&normal_req, 1_000, lookup, &opts),
        ChallengeDecision::Accepted { reserved: true, .. }
    ));
    assert!(matches!(
        book.handle_challenge(&normal_req, 1_500, lookup, &opts),
        ChallengeDecision::Refused { status: 404, .. }
    ));

    assert!(
        book.consume_session(&nonce, Some("127.0.0.1:41002"), 2_000, lookup)
            .is_none()
    );
    assert!(
        book.consume_session(&nonce, Some("127.0.0.1:41001"), 2_000, lookup)
            .is_none()
    );

    let mut nonces = Vec::new();
    for i in 0..3u8 {
        let n = format!("{i:02x}").repeat(32);
        let p = link_relay_proof(&fp, RelayDirection::Caller, key_id, link_id, &n).unwrap();
        let ps = [
            ("version", "2"),
            ("key", key_id),
            ("link", link_id),
            ("nonce", n.as_str()),
            ("proof", p.as_str()),
        ];
        let req = make_req(&ps, &[], "127.0.0.1:42000");
        let res = book.handle_challenge(&req, 10_000, lookup, &HomeAnswerOptions::default());
        if i < 2 {
            assert!(matches!(
                res,
                ChallengeDecision::Accepted { reserved: true, .. }
            ));
            nonces.push(n);
        } else {
            assert!(matches!(
                res,
                ChallengeDecision::Refused { status: 404, .. }
            ));
        }
    }
    assert!(
        book.consume_session(&nonces[0], Some("127.0.0.1:42000"), 15_000, lookup)
            .is_none()
    );
    assert!(
        book.consume_session(&nonces[1], Some("127.0.0.1:42000"), 14_999, lookup)
            .is_some()
    );
}

#[test]
fn link_caps_downgrade_rejection_order_overlapping_and_tuple_invalidation() {
    let (fp, key_id, link_id, nonce) = sample_id();
    let id = ChallengeIdentity {
        fingerprint: &fp,
        key_id,
        link_id,
        nonce: &nonce,
    };
    let supported_auth = &["relay-auth/3", BASE_AUTH];
    let supported = &["relay-auth/3", BASE_AUTH, "link-request-zstd/1"];
    let mut cache = LinkAuthNegotiationCache::new(supported_auth);

    let (listener, req_h) = signed_reply(&id, &["future/9;req", BASE_AUTH], Some("home:1"));
    let mut bad_listener = req_h.clone();
    bad_listener[0].1 = "0".repeat(64);
    let t = cache.begin(link_id, key_id);
    assert_eq!(
        cache.verify_response(t, 204, &id, &listener, &bad_listener, supported),
        ClientPreflightOutcome::AuthFailed {
            status: 503,
            code: LINK_RELAY_AUTH_FAILED_CODE,
            unrecognized: false,
            unsupported_required: false,
            readiness_reason: None,
        }
    );
    assert!(!cache.is_refused(link_id, key_id));

    // Mismatched ticket vs identity is refused without mutating state.
    let t_other = cache.begin("lnk_0000000000000001", "key:other");
    assert!(matches!(
        cache.verify_response(t_other, 204, &id, &listener, &req_h, supported),
        ClientPreflightOutcome::AuthFailed {
            status: 503,
            unsupported_required: false,
            ..
        }
    ));
    assert!(!cache.is_refused("lnk_0000000000000001", "key:other"));

    let (_, valid_h) = signed_reply(
        &id,
        &["relay-auth/3", BASE_AUTH, "link-request-zstd/1"],
        Some("home:1"),
    );
    let mut dup_h = valid_h.clone();
    dup_h.push(("X-OPENCODEX-LINK-CAPS".to_owned(), valid_h[1].1.clone()));
    assert_eq!(
        verified_link_capabilities(&id, &dup_h, supported),
        CapabilityVerification::FallbackBaseline
    );
    let t = cache.begin(link_id, key_id);
    assert_eq!(
        cache.verify_response(t, 204, &id, &listener, &dup_h, supported),
        ClientPreflightOutcome::Accepted {
            accepted_capabilities: vec![],
            verified_connection: Some("home:1".to_owned()),
            selected_auth: BASE_AUTH.to_owned(),
            fallback_to_baseline: true,
        }
    );

    let t1 = cache.begin(link_id, key_id);
    assert!(matches!(
        cache.verify_response(t1, 204, &id, &listener, &valid_h, supported),
        ClientPreflightOutcome::Accepted { ref selected_auth, .. } if selected_auth == BASE_AUTH
    ));
    let t2 = cache.begin(link_id, key_id);
    assert!(matches!(
        cache.verify_response(t2, 204, &id, &listener, &valid_h, supported),
        ClientPreflightOutcome::Accepted { ref selected_auth, .. } if selected_auth == "relay-auth/3"
    ));

    // Overlapping preflights: delayed older answer cannot overwrite newer slot or upgrade.
    let delayed_old = cache.begin(link_id, key_id);
    let (_, swap_h) = signed_reply(&id, &["relay-auth/3", BASE_AUTH], Some("swap:1"));
    let t_new = cache.begin(link_id, key_id);
    assert!(matches!(
        cache.verify_response(t_new, 204, &id, &listener, &swap_h, supported),
        ClientPreflightOutcome::Accepted { ref selected_auth, .. } if selected_auth == BASE_AUTH
    ));
    assert!(matches!(
        cache.verify_response(delayed_old, 204, &id, &listener, &valid_h, supported),
        ClientPreflightOutcome::Accepted { ref selected_auth, .. } if selected_auth == BASE_AUTH
    ));
    assert_eq!(
        cache.cached_tuple(link_id).unwrap().verified_connection,
        "swap:1"
    );
    let t_after = cache.begin(link_id, key_id);
    assert!(matches!(
        cache.verify_response(t_after, 204, &id, &listener, &swap_h, supported),
        ClientPreflightOutcome::Accepted { ref selected_auth, .. } if selected_auth == "relay-auth/3"
    ));

    // Key rotation invalidates upgrade tuple.
    let id_rot = ChallengeIdentity {
        fingerprint: &fp,
        key_id: "key:rot",
        link_id,
        nonce: &nonce,
    };
    let (rot_listener, rot_h) = signed_reply(&id_rot, &["relay-auth/3", BASE_AUTH], Some("swap:1"));
    let t_rot = cache.begin(link_id, "key:rot");
    assert!(matches!(
        cache.verify_response(t_rot, 204, &id_rot, &rot_listener, &rot_h, supported),
        ClientPreflightOutcome::Accepted { ref selected_auth, .. } if selected_auth == BASE_AUTH
    ));

    // Unknown `;req` rejects with 503; refusal sequence is monotonic across overlapping replies.
    let older_clean = cache.begin(link_id, key_id);
    let newer_refuse = cache.begin(link_id, key_id);
    assert_eq!(
        cache.verify_response(newer_refuse, 204, &id, &listener, &req_h, supported),
        ClientPreflightOutcome::AuthFailed {
            status: 503,
            code: LINK_RELAY_AUTH_FAILED_CODE,
            unrecognized: false,
            unsupported_required: true,
            readiness_reason: Some(UNSUPPORTED_REQUIRED_REASON),
        }
    );
    assert!(cache.is_refused(link_id, key_id));
    assert_eq!(
        auth_failed_error_body("unsupported")["code"],
        LINK_RELAY_AUTH_FAILED_CODE
    );
    assert!(matches!(
        cache.verify_response(older_clean, 204, &id, &listener, &valid_h, supported),
        ClientPreflightOutcome::AuthFailed {
            status: 503,
            unsupported_required: true,
            ..
        }
    ));
    assert!(cache.is_refused(link_id, key_id));

    let t_bad = cache.begin(link_id, key_id);
    assert!(matches!(
        cache.verify_response(t_bad, 204, &id, &listener, &dup_h, supported),
        ClientPreflightOutcome::AuthFailed {
            status: 503,
            unsupported_required: true,
            ..
        }
    ));
    let older_refusal = cache.begin(link_id, key_id);
    let newer_legacy = cache.begin(link_id, key_id);
    let legacy = hdrs(&[(LINK_RELAY_PROOF_HEADER, &listener)]);
    assert!(matches!(
        cache.verify_response(newer_legacy, 204, &id, &listener, &legacy, supported),
        ClientPreflightOutcome::Accepted {
            fallback_to_baseline: false,
            ..
        }
    ));
    assert!(!cache.is_refused(link_id, key_id));
    let _ = cache.verify_response(older_refusal, 204, &id, &listener, &req_h, supported);
    assert!(!cache.is_refused(link_id, key_id));
}
