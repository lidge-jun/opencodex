#![forbid(unsafe_code)]

//! Integration tests for Phase 3 `ocx-acp` linkage inside `ocx-child`:
//! - 0-turn quota reporting, TTL caching, bounded timeout, opt-out disable
//! - Remote Link quota advertisement header encoding, HMAC proof verification, and preflight carriage
//! - Home-unreachable local Antigravity ACP fallback gating, account_pool selection & failover,
//!   policy enforcement, and live `ocx-child serve` end-to-end routing.

mod common;

#[cfg(unix)]
use std::io::Read;
use std::io::{BufReader, Write};
#[cfg(unix)]
use std::net::TcpStream;
use std::net::{SocketAddr, TcpListener};
#[cfg(unix)]
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use ocx_acp::ocx_core_wasm::pool::{
    DEFAULT_MAX_FAILOVERS, PoolAccount, PoolSelectionRequest, QuotaTarget, SelectionReason,
    SelectionStrategy, fail_over_after_429, select_account,
};
use ocx_acp::ocx_core_wasm::quota::{
    AccountRefusal, ModelFamily, QuotaBucket, QuotaGroup, QuotaSource, QuotaStatus, QuotaWindow,
    UnifiedAccountQuota,
};
#[cfg(unix)]
use ocx_child::acp_fallback::{
    ACP_FALLBACK_ACCOUNT_HEADER, ACP_FALLBACK_HEADER, write_fallback_http_response,
};
use ocx_child::acp_fallback::{
    AcpFallbackAccount, AcpFallbackConfig, AcpFallbackRouter, EligibilityError, FallbackDecision,
    FallbackDeclineReason, eligible_antigravity_model, parse_fallback_request,
};
use ocx_child::acp_quota::{
    ACP_QUOTA_ADVERT_SCHEMA, AcpQuotaAdvertPayload, clear_active_quota, publish_active_quota,
};
#[cfg(unix)]
use ocx_child::acp_quota::{AcpQuotaCollector, AcpQuotaConfig};
use ocx_child::http_wire::{HttpRequestHead, read_request_head};
use ocx_child::link_ws_advert::{
    LINK_RELAY_ACP_QUOTA_HEADER, LINK_RELAY_ACP_QUOTA_PROOF_HEADER, MAX_ACP_QUOTA_ADVERT_BYTES,
    acp_quota_proof, decode_acp_quota_header, encode_acp_quota_header,
    format_acp_quota_preflight_headers, verify_acp_quota_headers,
};
use ocx_child::platform::SecretBytes;
use ocx_child::relay::{RelayCredentials, open_authenticated_upstream};
use ocx_child::relay_auth::{compute_relay_proof, token_fingerprint_hex};
#[cfg(unix)]
use serde_json::Value;
use serde_json::json;

const TEST_TOKEN: &str = "ocx_data_0123456789abcdef0123456789abcdef01234567";
const TEST_KEY_ID: &str = "key_test_acp";
const TEST_LINK_ID: &str = "lnk_0123456789abcdef";
const TEST_NONCE: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn unique_temp_dir(label: &str) -> PathBuf {
    let n = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir =
        std::env::temp_dir().join(format!("ocx-child-acp-{label}-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn sample_quota(gemini_rem: f64, claude_rem: f64, checked_at_ms: u64) -> UnifiedAccountQuota {
    UnifiedAccountQuota {
        provider: "antigravity".to_owned(),
        status: QuotaStatus::Ok,
        source: Some(QuotaSource::AgyUsageJson),
        checked_at_ms,
        groups: vec![
            QuotaGroup {
                family: ModelFamily::Gemini,
                name: "Gemini Models".to_owned(),
                informational: false,
                buckets: vec![QuotaBucket {
                    id: "gemini-5h".to_owned(),
                    window: QuotaWindow::FiveHour,
                    remaining_fraction: gemini_rem,
                    reset_at_ms: Some(checked_at_ms + 3_600_000),
                }],
            },
            QuotaGroup {
                family: ModelFamily::ClaudeGpt,
                name: "Claude and GPT".to_owned(),
                informational: false,
                buckets: vec![QuotaBucket {
                    id: "claude-5h".to_owned(),
                    window: QuotaWindow::FiveHour,
                    remaining_fraction: claude_rem,
                    reset_at_ms: Some(checked_at_ms + 3_600_000),
                }],
            },
        ],
        refused: None,
        detail: None,
        stale: false,
    }
}

fn make_request_head(method: &str, path: &str, headers: &[(&str, &str)]) -> HttpRequestHead {
    HttpRequestHead {
        method: method.to_owned(),
        target: path.to_owned(),
        path: path.to_owned(),
        query: String::new(),
        headers: headers
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect(),
    }
}

#[test]
fn quota_advertisement_framing_proof_and_tamper_rejection() {
    let fp = token_fingerprint_hex(TEST_TOKEN);
    let payload = AcpQuotaAdvertPayload::from_unified(&sample_quota(0.8, 0.45, 1_796_000_000_000));
    assert_eq!(payload.schema, ACP_QUOTA_ADVERT_SCHEMA);

    let encoded = encode_acp_quota_header(&payload).expect("encode valid quota");
    assert!(encoded.len() <= MAX_ACP_QUOTA_ADVERT_BYTES);
    assert!(
        encoded
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    );
    assert_eq!(decode_acp_quota_header(&encoded), Some(payload.clone()));

    let proof = acp_quota_proof(&fp, TEST_KEY_ID, TEST_LINK_ID, TEST_NONCE, &encoded).unwrap();
    let headers = vec![
        (LINK_RELAY_ACP_QUOTA_HEADER.to_owned(), encoded.clone()),
        (LINK_RELAY_ACP_QUOTA_PROOF_HEADER.to_owned(), proof.clone()),
    ];
    assert_eq!(
        verify_acp_quota_headers(&headers, &fp, TEST_KEY_ID, TEST_LINK_ID, TEST_NONCE),
        Some(payload.clone())
    );

    // Tampered payload, wrong nonce, duplicate header, and missing proof all fail closed.
    let mut tampered = headers.clone();
    tampered[0].1.push('A');
    assert!(
        verify_acp_quota_headers(&tampered, &fp, TEST_KEY_ID, TEST_LINK_ID, TEST_NONCE).is_none()
    );
    let other_nonce = "c".repeat(64);
    assert!(
        verify_acp_quota_headers(&headers, &fp, TEST_KEY_ID, TEST_LINK_ID, &other_nonce).is_none()
    );
    let mut dup = headers.clone();
    dup.push((LINK_RELAY_ACP_QUOTA_HEADER.to_owned(), encoded.clone()));
    assert!(verify_acp_quota_headers(&dup, &fp, TEST_KEY_ID, TEST_LINK_ID, TEST_NONCE).is_none());
    assert!(
        verify_acp_quota_headers(&headers[..1], &fp, TEST_KEY_ID, TEST_LINK_ID, TEST_NONCE)
            .is_none()
    );

    // Oversized value rejected.
    let huge = "a".repeat(MAX_ACP_QUOTA_ADVERT_BYTES + 1);
    assert!(decode_acp_quota_header(&huge).is_none());
    assert!(acp_quota_proof(&fp, TEST_KEY_ID, TEST_LINK_ID, TEST_NONCE, &huge).is_none());

    // Formatted header block contains exactly the two single-line CRLF headers.
    let block =
        format_acp_quota_preflight_headers(&fp, TEST_KEY_ID, TEST_LINK_ID, TEST_NONCE, &payload)
            .unwrap();
    assert_eq!(
        block,
        format!(
            "{LINK_RELAY_ACP_QUOTA_HEADER}: {encoded}\r\n{LINK_RELAY_ACP_QUOTA_PROOF_HEADER}: {proof}\r\n"
        )
    );
}

#[test]
fn preflight_carries_authenticated_quota_header_and_stays_credential_free() {
    let fp = token_fingerprint_hex(TEST_TOKEN);
    let payload = AcpQuotaAdvertPayload::from_unified(&sample_quota(0.62, 0.91, 1_796_000_000_000));
    publish_active_quota(payload.clone(), Duration::from_secs(60));

    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
    let port = listener.local_addr().unwrap().port();
    let fp_srv = fp.clone();
    let srv = thread::spawn(move || {
        let (sock, _) = listener.accept().unwrap();
        let mut writer = sock.try_clone().unwrap();
        let mut reader = BufReader::new(sock);
        let head = read_request_head(&mut reader).unwrap();
        assert_eq!(head.method, "GET");
        assert_eq!(head.path, "/.well-known/opencodex/link-relay-auth");
        assert!(head.header("authorization").is_none());
        assert!(head.header("x-opencodex-api-key").is_none());

        let nonce = head
            .query
            .trim_start_matches('?')
            .split('&')
            .find_map(|p| p.strip_prefix("nonce="))
            .unwrap()
            .to_owned();
        let verified =
            verify_acp_quota_headers(&head.headers, &fp_srv, TEST_KEY_ID, TEST_LINK_ID, &nonce);

        let listener_proof =
            compute_relay_proof(&fp_srv, "listener", TEST_KEY_ID, TEST_LINK_ID, &nonce).unwrap();
        let resp = format!(
            "HTTP/1.1 204 No Content\r\nx-opencodex-link-proof: {listener_proof}\r\nContent-Length: 0\r\n\r\n"
        );
        writer.write_all(resp.as_bytes()).unwrap();
        writer.flush().unwrap();
        verified
    });

    let creds = RelayCredentials {
        api_key_id: TEST_KEY_ID.to_owned(),
        link_id: TEST_LINK_ID.to_owned(),
        token_fingerprint: fp,
        raw_token: SecretBytes::new(TEST_TOKEN.as_bytes().to_vec()),
    };
    let _up = open_authenticated_upstream(port, &creds, true).expect("preflight succeeds");
    let verified = srv.join().unwrap();
    clear_active_quota();
    assert_eq!(verified, Some(payload));
}

#[test]
fn fallback_eligibility_gates_models_tools_and_modalities() {
    assert_eq!(
        eligible_antigravity_model("antigravity-acp/gemini-3.8-flash").as_deref(),
        Some("gemini-3.8-flash")
    );
    assert_eq!(
        eligible_antigravity_model("antigravity/claude-sonnet-4").as_deref(),
        Some("claude-sonnet-4")
    );
    assert_eq!(
        eligible_antigravity_model("gemini-2.5-pro").as_deref(),
        Some("gemini-2.5-pro")
    );
    assert!(eligible_antigravity_model("gpt-5").is_none());
    assert!(eligible_antigravity_model("openai/gemini-2.5-pro").is_none());
    assert!(eligible_antigravity_model("anthropic/claude-opus-4").is_none());

    // Eligible Responses turn.
    let ok_body = serde_json::to_vec(&json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "instructions": "Be brief.",
        "input": "Hello",
        "reasoning": { "effort": "low" }
    }))
    .unwrap();
    let parsed = parse_fallback_request("POST", "/v1/responses", &ok_body).unwrap();
    assert_eq!(parsed.bare_model, "gemini-3.8-flash");
    assert_eq!(parsed.system_prompt.as_deref(), Some("Be brief."));
    assert_eq!(parsed.reasoning_effort.as_deref(), Some("low"));

    // Tools must be rejected so fallback never silently drops tool calls.
    let with_tools = serde_json::to_vec(&json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "Hello",
        "tools": [{ "type": "function", "name": "ls" }]
    }))
    .unwrap();
    assert_eq!(
        parse_fallback_request("POST", "/v1/responses", &with_tools).unwrap_err(),
        EligibilityError::ToolsNotSupported
    );

    // Non-text content blocks must be rejected.
    let with_image = serde_json::to_vec(&json!({
        "model": "gemini-2.5-pro",
        "messages": [{
            "role": "user",
            "content": [{ "type": "image_url", "image_url": { "url": "data:image/png;base64,AA==" } }]
        }]
    }))
    .unwrap();
    assert_eq!(
        parse_fallback_request("POST", "/v1/chat/completions", &with_image).unwrap_err(),
        EligibilityError::NonTextContentNotSupported
    );

    // Unsupported route rejected.
    assert_eq!(
        parse_fallback_request("GET", "/v1/models", b"").unwrap_err(),
        EligibilityError::UnsupportedEndpoint
    );
}

#[test]
fn account_pool_selection_failover_and_exhaustion_gating() {
    let root = unique_temp_dir("pool");
    let mut cfg = AcpFallbackConfig::disabled(root.join("home"));
    cfg.enabled = true;
    cfg.strategy = SelectionStrategy::LeastUsed;
    cfg.accounts = vec![
        AcpFallbackAccount {
            id: "acct-a".to_owned(),
            binary: PathBuf::from("/nonexistent/a"),
            quota: Some(sample_quota(
                0.15,
                0.90,
                ocx_child::platform::now_epoch_ms(),
            )),
            cooldown_until_ms: None,
        },
        AcpFallbackAccount {
            id: "acct-b".to_owned(),
            binary: PathBuf::from("/nonexistent/b"),
            quota: Some(sample_quota(
                0.85,
                0.10,
                ocx_child::platform::now_epoch_ms(),
            )),
            cooldown_until_ms: None,
        },
    ];
    let router = AcpFallbackRouter::new(cfg);
    let now = ocx_child::platform::now_epoch_ms();

    // Gemini prefers acct-b (0.85 > 0.15); Claude prefers acct-a (0.90 > 0.10).
    let d_gem = router
        .select_account_for_model("gemini-3.8-flash", now, &[])
        .unwrap();
    assert_eq!(d_gem.account_id.as_deref(), Some("acct-b"));
    assert_eq!(d_gem.reason, SelectionReason::LeastUsed);

    let d_claude = router
        .select_account_for_model("claude-sonnet-4", now, &[])
        .unwrap();
    assert_eq!(d_claude.account_id.as_deref(), Some("acct-a"));

    // 429 on acct-b fails over to acct-a and cools acct-b down.
    let mut attempted = Vec::new();
    let d_failover = router
        .record_429_and_failover("gemini-3.8-flash", "acct-b", now, &mut attempted)
        .unwrap();
    assert_eq!(d_failover.account_id.as_deref(), Some("acct-a"));
    assert_eq!(attempted, vec!["acct-b".to_owned()]);

    // Mark both exhausted -> NoUsableAccount declines fallback cleanly.
    router.update_account_quota("acct-a", sample_quota(0.0, 0.0, now));
    router.update_account_quota("acct-b", sample_quota(0.0, 0.0, now));
    let req = make_request_head("POST", "/v1/responses", &[]);
    let body = serde_json::to_vec(&json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "hello"
    }))
    .unwrap();
    let decision = router.try_execute_http_turn(&req, &body);
    assert!(matches!(
        decision,
        FallbackDecision::Declined(FallbackDeclineReason::NoUsableAccount {
            reason: SelectionReason::NoUsableAccount,
            ..
        })
    ));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn home_and_child_pick_identical_accounts_for_shared_pool_inputs() {
    let root = unique_temp_dir("parity");
    let now = 1_796_000_000_000_u64;

    let mut refused_quota = sample_quota(0.95, 0.95, now);
    refused_quota.refused = Some(AccountRefusal {
        until_ms: Some(now + 45_000),
    });
    let mut info_only_quota = sample_quota(0.50, 0.50, now);
    info_only_quota.groups[0].informational = true;
    info_only_quota.groups[0].buckets[0].remaining_fraction = 0.0;

    let make_accounts = || {
        vec![
            AcpFallbackAccount {
                id: "acct-refused".to_owned(),
                binary: PathBuf::from("/nonexistent/r"),
                quota: Some(refused_quota.clone()),
                cooldown_until_ms: None,
            },
            AcpFallbackAccount {
                id: "acct-zeta".to_owned(),
                binary: PathBuf::from("/nonexistent/z"),
                quota: Some(sample_quota(0.50, 0.25, now)),
                cooldown_until_ms: None,
            },
            AcpFallbackAccount {
                id: "acct-alpha".to_owned(),
                binary: PathBuf::from("/nonexistent/a"),
                quota: Some(sample_quota(0.50, 0.80, now)),
                cooldown_until_ms: None,
            },
            AcpFallbackAccount {
                id: "acct-info".to_owned(),
                binary: PathBuf::from("/nonexistent/i"),
                quota: Some(info_only_quota.clone()),
                cooldown_until_ms: None,
            },
        ]
    };

    for (strategy, expected_order) in [
        (
            SelectionStrategy::StickyCache,
            vec!["acct-zeta", "acct-alpha", "acct-info"],
        ),
        (
            SelectionStrategy::RoundRobin,
            vec!["acct-zeta", "acct-alpha", "acct-info"],
        ),
        (
            SelectionStrategy::LeastUsed,
            vec!["acct-zeta", "acct-alpha", "acct-info"],
        ),
        (SelectionStrategy::Pinned, vec!["acct-alpha"]),
    ] {
        let accounts = make_accounts();
        let mut cfg = AcpFallbackConfig::disabled(root.join("home"));
        cfg.enabled = true;
        cfg.strategy = strategy;
        cfg.pinned_account_id = Some("acct-alpha".to_owned());
        cfg.cooldown_duration = Duration::from_secs(60);
        cfg.accounts = accounts.clone();
        let router = AcpFallbackRouter::new(cfg);

        let mut home_req = PoolSelectionRequest {
            strategy,
            now_ms: now,
            target: QuotaTarget {
                family: ModelFamily::Gemini,
                window: None,
            },
            accounts: accounts
                .iter()
                .map(|a| PoolAccount {
                    id: a.id.clone(),
                    quota: a.quota.clone(),
                    cooldown_until_ms: a.cooldown_until_ms,
                    circuit: None,
                })
                .collect(),
            sticky_account_id: None,
            last_account_id: None,
            pinned_account_id: Some("acct-alpha".to_owned()),
            conversation_account_id: None,
            attempted_account_ids: Vec::new(),
            max_failovers: DEFAULT_MAX_FAILOVERS,
            circuit_config: None,
        };

        let child_initial = router
            .select_account_for_model("gemini-3.8-flash", now, &[])
            .unwrap();
        let home_initial = select_account(&home_req).unwrap();
        assert_eq!(
            child_initial, home_initial,
            "initial selection diverged for {strategy:?}"
        );

        let mut attempted = Vec::new();
        let mut observed_order = Vec::new();
        let mut current = child_initial;
        while let Some(failed_id) = current.account_id.clone() {
            observed_order.push(failed_id.clone());
            let child_next = router
                .record_429_and_failover("gemini-3.8-flash", &failed_id, now, &mut attempted)
                .unwrap();
            let home_next = fail_over_after_429(&mut home_req, &failed_id, now + 60_000).unwrap();
            assert_eq!(
                child_next, home_next,
                "429 failover diverged for {strategy:?} after {failed_id}"
            );
            assert_eq!(attempted, home_req.attempted_account_ids);
            current = child_next;
        }
        assert_eq!(
            observed_order, expected_order,
            "selection order mismatch for {strategy:?}"
        );
    }

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn fallback_disabled_and_policy_refusal_short_circuit_without_spawning() {
    let root = unique_temp_dir("policy");
    let body = serde_json::to_vec(&json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "hello"
    }))
    .unwrap();

    // Default disabled declines immediately.
    let disabled_router = AcpFallbackRouter::new(AcpFallbackConfig::disabled(root.join("home")));
    let req = make_request_head("POST", "/v1/responses", &[]);
    assert!(matches!(
        disabled_router.try_execute_http_turn(&req, &body),
        FallbackDecision::Declined(FallbackDeclineReason::Disabled)
    ));

    // When local-interactive restriction is on, forwarded requests get 403 policy refusal.
    let mut restricted_cfg = AcpFallbackConfig::disabled(root.join("home"));
    restricted_cfg.enabled = true;
    restricted_cfg.restrict_to_local_interactive = true;
    restricted_cfg.accounts = vec![AcpFallbackAccount::new("acct-1", "/nonexistent/agy")];
    let restricted_router = AcpFallbackRouter::new(restricted_cfg);
    let forwarded_req = make_request_head(
        "POST",
        "/v1/responses",
        &[("x-forwarded-for", "203.0.113.10")],
    );
    assert!(matches!(
        restricted_router.try_execute_http_turn(&forwarded_req, &body),
        FallbackDecision::Declined(FallbackDeclineReason::PolicyRefused { status: 403, .. })
    ));
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
fn write_executable_script(path: &Path, body: &str) {
    common::write_executable(path, body.as_bytes());
}

#[cfg(unix)]
fn fake_agy_script(counter_file: &Path, reply_text: &str) -> String {
    let counter = counter_file.display();
    format!(
        r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.5.20"
  exit 0
fi
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  echo "1" >> "{counter}"
  printf '%s\n' '{{"status":"SUCCESS","num_turns":0,"command":{{"name":"usage","data":{{"groups":[{{"name":"Gemini Models","buckets":[{{"id":"gemini-5h","window":"5h","remaining_fraction":0.72,"reset_time":"2026-12-28T00:00:00Z"}}]}}]}}}}}}'
  exit 0
fi
if [ "$1" = "acp" ]; then
  echo "acp" >> "{counter}"
  while IFS= read -r line; do
    id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
    case "$line" in
      *'"method":"initialize"'*)
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1,"agentCapabilities":{{"loadSession":false}}}}}}\n' "$id"
        ;;
      *'"method":"session/new"'*)
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"sess-local-1","configOptions":[{{"id":"model","type":"select","category":"model","currentValue":"gemini-3.8-flash","options":[{{"value":"gemini-3.8-flash","name":"Gemini 3.8 Flash"}}]}}]}}}}\n' "$id"
        ;;
      *'"method":"session/set_config_option"'*)
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"configOptions":[{{"id":"model","type":"select","category":"model","currentValue":"gemini-3.8-flash","options":[{{"value":"gemini-3.8-flash","name":"Gemini 3.8 Flash"}}]}}]}}}}\n' "$id"
        ;;
      *'"method":"session/prompt"'*)
        printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"sess-local-1","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"{reply_text}"}}}}}}}}\n'
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"stopReason":"end_turn","usage":{{"inputTokens":12,"outputTokens":5}}}}}}\n' "$id"
        exit 0
        ;;
    esac
  done
  exit 0
fi
exit 1
"#
    )
}

#[cfg(unix)]
#[test]
fn quota_probe_collects_0_turn_usage_caches_and_bounds_timeouts() {
    let root = unique_temp_dir("quota-probe");
    let home = root.join("home");
    let work = root.join("work");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&work).unwrap();

    let counter = root.join("usage-calls.log");
    let fake_bin = root.join("fake-agy");
    write_executable_script(&fake_bin, &fake_agy_script(&counter, "ok"));

    let mut cfg = AcpQuotaConfig::new(home.clone());
    cfg.binary = fake_bin;
    cfg.temp_root = Some(work.clone());
    cfg.ttl = Duration::from_secs(60);
    cfg.timeout = Duration::from_secs(5);
    let collector = AcpQuotaCollector::new(cfg);

    let first = collector.get_or_probe().expect("probe returns payload");
    assert_eq!(first.status, QuotaStatus::Ok);
    assert_eq!(first.source, Some(QuotaSource::AgyUsageJson));
    assert_eq!(first.groups.len(), 1);
    assert_eq!(first.groups[0].buckets[0].remaining_fraction, 0.72);

    // Second call hits TTL cache without re-running binary.
    let second = collector.get_or_probe().expect("cached payload");
    assert_eq!(second, first);
    let calls = std::fs::read_to_string(&counter).unwrap();
    assert_eq!(calls.lines().count(), 1);

    // Hanging binary is bounded by configured timeout.
    let slow_bin = root.join("slow-agy");
    write_executable_script(
        &slow_bin,
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 1.5.20; exit 0; fi\nsleep 10\n",
    );
    let mut slow_cfg = AcpQuotaConfig::new(home);
    slow_cfg.binary = slow_bin;
    slow_cfg.temp_root = Some(work);
    slow_cfg.timeout = Duration::from_millis(500);
    let slow_collector = AcpQuotaCollector::new(slow_cfg);
    let timed = slow_collector
        .probe_once()
        .expect("timeout yields unavailable");
    assert_eq!(timed.status, QuotaStatus::Unavailable);

    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn fallback_router_executes_acp_turn_and_fails_over_between_accounts() {
    let root = unique_temp_dir("fallback-exec");
    let home = root.join("home");
    let work = root.join("work");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&work).unwrap();

    let broken_bin = root.join("broken-agy");
    write_executable_script(&broken_bin, "#!/bin/sh\nexit 1\n");
    let good_bin = root.join("good-agy");
    let counter = root.join("good-calls.log");
    write_executable_script(
        &good_bin,
        &fake_agy_script(&counter, "local-fallback-answer"),
    );

    let mut cfg = AcpFallbackConfig::disabled(home);
    cfg.enabled = true;
    cfg.temp_root = Some(work);
    cfg.strategy = SelectionStrategy::LeastUsed;
    cfg.accounts = vec![
        AcpFallbackAccount {
            id: "acct-primary".to_owned(),
            binary: broken_bin,
            quota: Some(sample_quota(0.95, 0.95, 1_796_000_000_000)),
            cooldown_until_ms: None,
        },
        AcpFallbackAccount {
            id: "acct-backup".to_owned(),
            binary: good_bin,
            quota: Some(sample_quota(0.60, 0.60, 1_796_000_000_000)),
            cooldown_until_ms: None,
        },
    ];
    let router = AcpFallbackRouter::new(cfg);

    let req = make_request_head("POST", "/v1/responses", &[]);
    let body = serde_json::to_vec(&json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "hello during home restart"
    }))
    .unwrap();
    let decision = router.try_execute_http_turn(&req, &body);
    let FallbackDecision::Executed {
        account_id,
        endpoint,
        stream,
        include_usage,
        requested_model,
        outcome,
        ..
    } = decision
    else {
        panic!("expected fallback execution via acct-backup, got {decision:?}");
    };
    assert_eq!(account_id, "acct-backup");
    assert_eq!(outcome.text, "local-fallback-answer");

    // Verify JSON wire rendering carries fallback headers & Responses shape.
    let mut wire = Vec::new();
    write_fallback_http_response(
        &mut wire,
        endpoint,
        stream,
        include_usage,
        &requested_model,
        &account_id,
        &outcome,
    )
    .unwrap();
    let wire_str = String::from_utf8(wire).unwrap();
    assert!(wire_str.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(wire_str.contains(&format!("{ACP_FALLBACK_HEADER}: local\r\n")));
    assert!(wire_str.contains(&format!("{ACP_FALLBACK_ACCOUNT_HEADER}: acct-backup\r\n")));
    let json_part = wire_str.split("\r\n\r\n").nth(1).unwrap();
    let parsed: Value = serde_json::from_str(json_part).unwrap();
    assert_eq!(parsed["object"], "response");
    assert_eq!(parsed["output_text"], "local-fallback-answer");

    // Verify SSE rendering for streaming Chat Completions.
    let mut sse_wire = Vec::new();
    write_fallback_http_response(
        &mut sse_wire,
        ocx_child::acp_fallback::FallbackEndpoint::ChatCompletions,
        true,
        false,
        &requested_model,
        &account_id,
        &outcome,
    )
    .unwrap();
    let sse_str = String::from_utf8(sse_wire).unwrap();
    assert!(sse_str.contains("Content-Type: text/event-stream"));
    assert!(sse_str.contains("local-fallback-answer"));
    assert!(sse_str.contains("data: [DONE]"));

    router.shutdown();
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn live_ocx_child_serve_falls_back_on_home_unreachable_but_never_on_relay_auth_failed() {
    let root = unique_temp_dir("serve-fallback");
    let ocx_home = root.join("ocx-home");
    let codex_home = root.join("codex-home");
    std::fs::create_dir_all(&ocx_home).unwrap();
    std::fs::create_dir_all(&codex_home).unwrap();

    let counter = root.join("serve-usage.log");
    let fake_bin = root.join("fake-agy");
    write_executable_script(&fake_bin, &fake_agy_script(&counter, "served-locally-ok"));

    // Start a mock Home so attach succeeds, with local fallback enabled and quota reporting off.
    let mut home = common::MockHomeServer::start(TEST_TOKEN, TEST_KEY_ID, TEST_LINK_ID);
    let tunnel_port = home.port.to_string();
    let listen_port = common::unique_link_port();
    let listen_port_str = listen_port.to_string();
    let creds_json = format!(r#"{{"apiKeyId":"{TEST_KEY_ID}","key":"{TEST_TOKEN}"}}"#);
    let args = common::attach_args(&tunnel_port, TEST_LINK_ID, &listen_port_str);
    let mut cmd = common::child_command(&ocx_home, &codex_home, listen_port, &args);
    cmd.stdin(std::process::Stdio::piped())
        .env("OCX_CHILD_ACP_LOCAL_FALLBACK", "1")
        .env("OCX_CHILD_ACP_QUOTA_REPORT", "0")
        .env("OCX_CHILD_ACP_BINARY", &fake_bin);
    let mut attach_child = common::spawn_child(&mut cmd).expect("spawn attach");
    attach_child
        .stdin
        .take()
        .unwrap()
        .write_all(creds_json.as_bytes())
        .unwrap();
    let attach_out = attach_child.wait_with_output().unwrap();
    assert!(
        attach_out.status.success(),
        "attach failed: {}",
        String::from_utf8_lossy(&attach_out.stderr)
    );

    // Wait for /healthz.
    assert!(
        common::wait_until(Duration::from_secs(5), || {
            ocx_child::daemon::probe_local_healthz(listen_port, Duration::from_millis(100))
                .is_some()
        }),
        "ocx-child serve did not become ready"
    );

    let send_post = |body: Value| -> String {
        let payload = serde_json::to_vec(&body).unwrap();
        let mut s = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], listen_port))).unwrap();
        let _ = s.set_read_timeout(Some(Duration::from_secs(15)));
        let req = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload.len()
        );
        s.write_all(req.as_bytes()).unwrap();
        s.write_all(&payload).unwrap();
        s.flush().unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        out
    };

    // 1. Spoof listener proof -> MUST return 503 link_relay_auth_failed (NO local fallback!).
    home.state
        .spoof_listener_proof
        .store(true, Ordering::SeqCst);
    let auth_fail = send_post(json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "must not fall back on auth error"
    }));
    assert!(auth_fail.starts_with("HTTP/1.1 503"), "{auth_fail}");
    assert!(auth_fail.contains("link_relay_auth_failed"), "{auth_fail}");
    assert!(!auth_fail.contains(ACP_FALLBACK_HEADER), "{auth_fail}");

    // 1b. The Home takes an eligible turn and drops the connection: it may be running it, so the
    // local account must not run it too. Step 2a shows the same turn is eligible for fallback.
    home.state
        .spoof_listener_proof
        .store(false, Ordering::SeqCst);
    *home.state.data_fault.lock().unwrap() = common::DataFault::DropBeforeHead;
    let held_by_home = send_post(json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "hi while home restarts"
    }));
    assert_eq!(home.state.turns_received.load(Ordering::SeqCst), 1);
    assert!(held_by_home.starts_with("HTTP/1.1 429"), "{held_by_home}");
    assert!(
        !held_by_home.contains(ACP_FALLBACK_HEADER),
        "{held_by_home}"
    );
    assert!(!counter.exists(), "the local account ran the turn too");

    // An unanswered recheck cannot turn a known protocol refusal into a local turn.
    let eligible = json!({ "model": "antigravity-acp/gemini-3.8-flash", "input": "held" });
    home.state.require_future.store(true, Ordering::SeqCst);
    // A verifies an unsupported requirement after B has started. B never gets
    // a response. Its deadline must leave the signed refusal in force for ACP.
    let (gate, arrived) = std::sync::mpsc::channel();
    *home.state.probe_gate.lock().unwrap() = Some(gate);
    let ready = move || {
        let mut s = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], listen_port))).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
        write!(
            s,
            "GET /readyz HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut response = String::new();
        s.read_to_string(&mut response).unwrap();
        response
    };
    let first = thread::spawn(ready);
    let release = arrived.recv_timeout(Duration::from_secs(10)).unwrap();
    let second = thread::spawn(ready);
    let unanswered = arrived.recv_timeout(Duration::from_secs(10)).unwrap();
    release.send(()).unwrap();
    let refused = first.join().unwrap();
    let timed_out = second.join().unwrap();
    drop(unanswered);
    let after_timeout = send_post(eligible.clone());
    let ran_after_timeout = counter.exists();
    *home.state.probe_gate.lock().unwrap() = None;
    let required = send_post(eligible.clone());
    *home.state.data_fault.lock().unwrap() = common::DataFault::DropDuringPreflight;
    let interrupted = send_post(eligible);
    let ran_locally = counter.exists();
    home.state.require_future.store(false, Ordering::SeqCst);
    *home.state.data_fault.lock().unwrap() = common::DataFault::None;
    let recovered = send_post(json!({ "model": "m", "input": "recovered" }));

    // 2. Shut down Home (simulating Home restart -> 503 home_unreachable).
    home.shutdown();

    // 2a. Eligible Antigravity turn succeeds locally via ocx-acp!
    let local_ok = send_post(json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "hi while home restarts"
    }));
    assert!(local_ok.starts_with("HTTP/1.1 200 OK"), "{local_ok}");
    assert!(
        local_ok.contains(&format!("{ACP_FALLBACK_HEADER}: local")),
        "{local_ok}"
    );
    assert!(local_ok.contains("served-locally-ok"), "{local_ok}");

    // 2b. Non-Antigravity model stays 503 home_unreachable.
    let non_agy = send_post(json!({
        "model": "gpt-5",
        "input": "should stay 503"
    }));
    assert!(non_agy.starts_with("HTTP/1.1 503"), "{non_agy}");
    assert!(non_agy.contains("home_unreachable"), "{non_agy}");

    // 2c. Tool-bearing Antigravity turn stays 503 home_unreachable.
    let tool_turn = send_post(json!({
        "model": "antigravity-acp/gemini-3.8-flash",
        "input": "use tool",
        "tools": [{ "type": "function", "name": "shell" }]
    }));
    assert!(tool_turn.starts_with("HTTP/1.1 503"), "{tool_turn}");
    assert!(tool_turn.contains("home_unreachable"), "{tool_turn}");

    // Cleanly stop the detached relay via authenticated detach.
    let mut detach_cmd = common::child_command(&ocx_home, &codex_home, listen_port, &["detach"]);
    let _ = common::output_child(&mut detach_cmd);
    let launched_on_recovery = counter.exists();
    let _ = std::fs::remove_dir_all(&root);
    assert!(launched_on_recovery);
    assert!(refused.contains("link_required_capability_unsupported"));
    assert_eq!(
        (
            timed_out.contains("link_required_capability_unsupported"),
            after_timeout.contains("link_relay_auth_failed"),
            ran_after_timeout
        ),
        (true, true, false),
        "timed-out readiness, relay refusal, local ACP execution"
    );
    assert!(required.contains("link_relay_auth_failed"));
    assert!(
        interrupted.contains("link_relay_auth_failed"),
        "{interrupted}"
    );
    assert!(!ran_locally);
    assert!(recovered.starts_with("HTTP/1.1 200"));
}
