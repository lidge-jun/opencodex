//! Comprehensive tests for unified pure vendor quota response parsers and pooled normalization.

use ocx_core_wasm::abi::{ABI_VERSION, dispatch_json};
use ocx_core_wasm::quota::{
    MAX_SAFE_JS_INTEGER, PooledAccountInput, PooledQuotaError, PooledQuotaRequest,
    PooledWindowInput, QuotaPoolSource, QuotaPoolUnit, QuotaPoolWindowKind, VendorQuotaOutcomeKind,
    VendorQuotaParseError, VendorQuotaRequest, VendorQuotaVendor, normalize_pooled_quota,
    parse_vendor_quota,
};
use serde_json::{Value, json};

const NOW_MS: u64 = 1_800_000_000_000;
const PAST_RESET_ISO: &str = "2020-01-01T00:00:00.000Z";
const PAST_RESET_MS: u64 = 1_577_836_800_000;
const FUTURE_RESET_ISO: &str = "2030-01-01T00:00:00.000Z";
const FUTURE_RESET_MS: u64 = 1_893_456_000_000;

fn vendor_req(vendor: VendorQuotaVendor, payload: Value) -> VendorQuotaRequest {
    VendorQuotaRequest {
        vendor,
        payload,
        secondary_payload: None,
        tertiary_payload: None,
        now_ms: NOW_MS,
        is_china_host: false,
        known_families_only: false,
        include_claude_extra_usage: false,
    }
}

fn assert_ratio_in_bounds(ratio: f64) {
    assert!(ratio.is_finite(), "ratio must be finite: {ratio}");
    assert!(
        (0.0..=1.0).contains(&ratio),
        "ratio out of [0.0, 1.0]: {ratio}"
    );
    if ratio == 0.0 {
        assert_eq!(ratio.to_bits(), 0.0_f64.to_bits(), "must not emit -0.0");
    }
}

#[test]
fn cursor_period_summary_and_auth_enforce_ratios_resets_and_sanitization() {
    let mut period_req = vendor_req(
        VendorQuotaVendor::CursorPeriodUsage,
        json!({
            "billingCycleEnd": "1893456000000",
            "planUsage": {
                "totalPercentUsed": 50,
                "autoPercentUsed": -12.5,
                "apiPercentUsed": 140
            }
        }),
    );
    period_req.secondary_payload = Some(json!({
        "planInfo": {
            "planName": "Pro\u{202e} Plus\n",
            "price": "$20",
            "includedUsagePeriod": "INCLUDED_USAGE_PERIOD_WEEKLY",
            "includedUsageResetsAt": FUTURE_RESET_ISO,
            "keptLegacyPlanName": "Legacy Pro"
        },
        "isMerged": true
    }));
    period_req.tertiary_payload = Some(json!({
        "plan": "SuperGrok",
        "legacyTeamSeat": true
    }));

    let res = parse_vendor_quota(&period_req).unwrap();
    assert_eq!(res.outcome, VendorQuotaOutcomeKind::Ok);
    assert!(res.reverse_engineered);
    assert_eq!(res.source.as_deref(), Some("cursor:period-usage"));
    let q = res.quota.unwrap();
    assert_eq!(q.weekly_percent, Some(50.0));
    assert_eq!(q.weekly_utilization_ratio, Some(0.5));
    assert_eq!(q.weekly_reset_at_ms, Some(FUTURE_RESET_MS));
    assert_eq!(
        q.plan_label.as_deref(),
        Some("Pro Plus (Legacy Pro, SuperGrok)")
    );
    assert_eq!(q.custom_windows.len(), 2);
    assert_eq!(q.custom_windows[0].utilization_ratio, 0.0);
    assert_eq!(q.custom_windows[1].utilization_ratio, 1.0);
    for w in &q.windows {
        assert_ratio_in_bounds(w.utilization_ratio);
    }

    // Email addresses in plan names are stripped.
    let mut email_req = vendor_req(
        VendorQuotaVendor::CursorPeriodUsage,
        json!({ "planUsage": { "limit": 100, "includedSpend": 0 } }),
    );
    email_req.secondary_payload = Some(json!({ "planName": "user@example.com" }));
    let email_q = parse_vendor_quota(&email_req).unwrap().quota.unwrap();
    assert_eq!(email_q.monthly_utilization_ratio, Some(0.0));
    assert_eq!(email_q.plan_label, None);

    // Summary with past reset timestamp preserves epoch milliseconds.
    let summary_res = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::CursorUsageSummary,
        json!({
            "billingCycleEnd": PAST_RESET_ISO,
            "individualUsage": { "plan": { "used": 100, "limit": 100 } }
        }),
    ))
    .unwrap();
    let sq = summary_res.quota.unwrap();
    assert_eq!(sq.monthly_percent, Some(100.0));
    assert_eq!(sq.monthly_utilization_ratio, Some(1.0));
    assert_eq!(sq.monthly_reset_at_ms, Some(PAST_RESET_MS));

    // Auth usage Jan 31 + 1 month UTC rollover matches Date.UTC(2025, 1, 31) => 2025-03-03T00:00:00Z.
    let auth_res = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::CursorAuthUsage,
        json!({
            "startOfMonth": "2025-01-31T15:45:00.000Z",
            "gpt-4": { "numRequests": 250, "maxRequestUsage": 500 }
        }),
    ))
    .unwrap();
    let aq = auth_res.quota.unwrap();
    assert_eq!(aq.monthly_utilization_ratio, Some(0.5));
    assert_eq!(aq.monthly_reset_at_ms, Some(1_740_960_000_000));
}

#[test]
fn pooled_quota_normalizes_weights_filters_past_resets_and_computes_availability() {
    let obs_fresh = "2027-01-15T07:50:00.000Z";
    let obs_stale = "2027-01-15T07:00:00.000Z";
    let future_reset_a = "2027-01-15T09:00:00.000Z";
    let future_reset_b = "2027-01-15T10:00:00.000Z";
    let past_reset = "2027-01-15T07:59:59.000Z";
    // NOW_MS = 1_800_000_000_000 => 2027-01-15T08:00:00.000Z

    let req = PooledQuotaRequest {
        now_ms: NOW_MS,
        accounts: vec![
            PooledAccountInput {
                eligible: true,
                weight: 1.0,
                windows: vec![
                    PooledWindowInput {
                        id: "5h".to_string(),
                        kind: QuotaPoolWindowKind::Burst5h,
                        label: "5-hour".to_string(),
                        used_percent: Some(0.0),
                        used: None,
                        limit: None,
                        unit: Some(QuotaPoolUnit::Requests),
                        resets_at: Some(future_reset_a.to_string()),
                        window_seconds: Some(18_000.0),
                        scope_model: None,
                        source: QuotaPoolSource::Measured,
                        observed_at: obs_fresh.to_string(),
                        exhausted: Some(false),
                    },
                    PooledWindowInput {
                        id: "expired".to_string(),
                        kind: QuotaPoolWindowKind::Daily,
                        label: "Expired".to_string(),
                        used_percent: Some(100.0),
                        used: None,
                        limit: None,
                        unit: None,
                        resets_at: Some(past_reset.to_string()),
                        window_seconds: None,
                        scope_model: None,
                        source: QuotaPoolSource::Measured,
                        observed_at: obs_fresh.to_string(),
                        exhausted: Some(true),
                    },
                ],
            },
            PooledAccountInput {
                eligible: true,
                weight: 3.0,
                windows: vec![
                    PooledWindowInput {
                        id: "5h".to_string(),
                        kind: QuotaPoolWindowKind::Burst5h,
                        label: "5-hour".to_string(),
                        used_percent: Some(100.0),
                        used: None,
                        limit: None,
                        unit: Some(QuotaPoolUnit::Requests),
                        resets_at: Some(future_reset_b.to_string()),
                        window_seconds: Some(18_000.0),
                        scope_model: None,
                        source: QuotaPoolSource::Measured,
                        observed_at: obs_fresh.to_string(),
                        exhausted: Some(true),
                    },
                    PooledWindowInput {
                        id: "stale".to_string(),
                        kind: QuotaPoolWindowKind::Weekly,
                        label: "Stale".to_string(),
                        used_percent: Some(90.0),
                        used: None,
                        limit: None,
                        unit: None,
                        resets_at: Some(future_reset_b.to_string()),
                        window_seconds: None,
                        scope_model: None,
                        source: QuotaPoolSource::Measured,
                        observed_at: obs_stale.to_string(),
                        exhausted: Some(false),
                    },
                ],
            },
            PooledAccountInput {
                eligible: false,
                weight: 100.0,
                windows: vec![PooledWindowInput {
                    id: "5h".to_string(),
                    kind: QuotaPoolWindowKind::Burst5h,
                    label: "5-hour".to_string(),
                    used_percent: Some(0.0),
                    used: None,
                    limit: None,
                    unit: None,
                    resets_at: Some(future_reset_a.to_string()),
                    window_seconds: None,
                    scope_model: None,
                    source: QuotaPoolSource::Measured,
                    observed_at: obs_fresh.to_string(),
                    exhausted: Some(false),
                }],
            },
        ],
    };

    let resp = normalize_pooled_quota(&req).unwrap();
    assert_eq!(resp.windows.len(), 1);
    let w = &resp.windows[0];
    assert_eq!(w.id, "5h");
    assert_eq!(w.used_percent, Some(75.0));
    assert_eq!(w.utilization_ratio, Some(0.75));
    assert_eq!(w.exhausted, Some(false));
    assert_eq!(w.resets_at.as_deref(), Some(future_reset_a));
    assert_eq!(w.reset_at_ms, Some(1_800_003_600_000));

    // When every eligible account is blocked on different windows, emit `availability` with earliest recovery.
    let blocked_req = PooledQuotaRequest {
        now_ms: NOW_MS,
        accounts: vec![
            PooledAccountInput {
                eligible: true,
                weight: 1.0,
                windows: vec![PooledWindowInput {
                    id: "5h".to_string(),
                    kind: QuotaPoolWindowKind::Burst5h,
                    label: "5h".to_string(),
                    used_percent: Some(100.0),
                    used: None,
                    limit: None,
                    unit: None,
                    resets_at: Some(future_reset_a.to_string()),
                    window_seconds: None,
                    scope_model: None,
                    source: QuotaPoolSource::Measured,
                    observed_at: obs_fresh.to_string(),
                    exhausted: Some(true),
                }],
            },
            PooledAccountInput {
                eligible: true,
                weight: 1.0,
                windows: vec![PooledWindowInput {
                    id: "weekly".to_string(),
                    kind: QuotaPoolWindowKind::Weekly,
                    label: "Weekly".to_string(),
                    used_percent: Some(100.0),
                    used: None,
                    limit: None,
                    unit: None,
                    resets_at: Some(future_reset_b.to_string()),
                    window_seconds: None,
                    scope_model: None,
                    source: QuotaPoolSource::Measured,
                    observed_at: obs_fresh.to_string(),
                    exhausted: Some(true),
                }],
            },
        ],
    };
    let blocked = normalize_pooled_quota(&blocked_req).unwrap();
    let avail = blocked
        .windows
        .iter()
        .find(|w| w.id == "availability")
        .expect("availability window expected");
    assert_eq!(avail.exhausted, Some(true));
    assert_eq!(avail.reset_at_ms, Some(1_800_003_600_000));

    let bad_ts = PooledQuotaRequest {
        accounts: vec![],
        now_ms: MAX_SAFE_JS_INTEGER + 1,
    };
    assert_eq!(
        normalize_pooled_quota(&bad_ts),
        Err(PooledQuotaError::InvalidTimestamp)
    );
}

#[test]
fn oauth_subscription_and_balance_vendors_match_contracts() {
    // Anthropic with limits[] + weekly_scoped_shares + inactive session + extra_usage.
    let mut anth = vendor_req(
        VendorQuotaVendor::AnthropicOauthUsage,
        json!({
            "limits": [
                { "kind": "session", "percent": 0, "is_active": false, "resets_at": FUTURE_RESET_ISO },
                { "kind": "weekly_all", "percent": 50, "resets_at": FUTURE_RESET_ISO },
                { "kind": "weekly_scoped", "percent": 100, "scope": { "model": { "display_name": "Claude Fable" } }, "resets_at": PAST_RESET_ISO }
            ],
            "weekly_scoped_shares": [{ "limit_index": 2, "allowance_percent_of_weekly": 50 }],
            "extra_usage": { "is_enabled": true, "used_credits": 25, "monthly_limit": 50 }
        }),
    );
    anth.include_claude_extra_usage = true;
    let anth_res = parse_vendor_quota(&anth).unwrap();
    let aq = anth_res.quota.unwrap();
    assert_eq!(aq.five_hour_percent, None);
    assert_eq!(aq.weekly_utilization_ratio, Some(0.5));
    assert_eq!(aq.custom_windows[0].label, "Fable");
    assert_eq!(aq.custom_windows[0].utilization_ratio, 1.0);
    assert_eq!(aq.custom_windows[0].weekly_allowance_percent, Some(50.0));
    assert_eq!(aq.custom_windows[0].reset_at_ms, Some(PAST_RESET_MS));
    assert_eq!(aq.display_windows[0].label, "5h");
    assert_eq!(aq.display_windows[0].utilization_ratio, 0.0);
    assert_eq!(aq.claude_extra_usage.as_deref(), Some("enabled"));
    assert_eq!(anth_res.family_enumeration, Some(true));

    // Antigravity summary isolates Argon from Gem.
    let ag = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::AntigravityQuotaSummary,
        json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        { "bucketId": "g-5h", "window": "5h", "remainingFraction": 0.5, "resetTime": FUTURE_RESET_ISO },
                        { "bucketId": "argon-5h", "window": "5h", "remainingFraction": 0.0, "resetTime": PAST_RESET_ISO }
                    ]
                }
            ]
        }),
    ))
    .unwrap()
    .quota
    .unwrap();
    assert_eq!(ag.custom_windows.len(), 2);
    assert_eq!(ag.custom_windows[0].label, "Gem");
    assert_eq!(ag.custom_windows[0].utilization_ratio, 0.5);
    assert_eq!(ag.custom_windows[1].label, "Argon");
    assert_eq!(ag.custom_windows[1].utilization_ratio, 1.0);
    assert_eq!(
        ag.custom_windows[1].model_id.as_deref(),
        Some("gemini-4-argon")
    );

    // Volcengine AFP + Coding Plan.
    let afp = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::VolcengineAfp,
        json!({
            "Result": {
                "AFPFiveHour": { "Quota": 100, "Used": 50, "ResetTimestamp": 1_893_456_000 },
                "AFPDaily": { "Quota": 200, "Used": 0 }
            }
        }),
    ))
    .unwrap()
    .quota
    .unwrap();
    assert_eq!(afp.five_hour_utilization_ratio, Some(0.5));
    assert_eq!(afp.five_hour_reset_at_ms, Some(FUTURE_RESET_MS));
    assert_eq!(
        afp.custom_windows[0].display_label.as_deref(),
        Some("Daily (200 / 200 AFP remaining)")
    );

    // Ollama Cloud balance with purchased credits strips creditsUsd from inferenceQuota.
    let ollama = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::OllamaCloudBalance,
        json!({
            "included": {
                "session": { "remaining_percent": 50, "resets_at": FUTURE_RESET_ISO },
                "allowance_usd": 20,
                "balance_usd": 5
            },
            "purchased": { "balance_usd": 10 }
        }),
    ))
    .unwrap();
    assert_eq!(
        ollama.quota.as_ref().unwrap().five_hour_utilization_ratio,
        Some(0.5)
    );
    assert_eq!(
        ollama
            .quota
            .as_ref()
            .unwrap()
            .credits_usd
            .as_ref()
            .unwrap()
            .utilization_ratio,
        0.75
    );
    assert!(ollama.inference_quota.unwrap().credits_usd.is_none());

    // Z.AI limits with only MCP TIME_LIMIT returns AuthoritativeEmpty.
    let zai_empty = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::ZaiQuotaLimits,
        json!({ "data": { "limits": [{ "type": "TIME_LIMIT", "percentage": 40 }] } }),
    ))
    .unwrap();
    assert_eq!(
        zai_empty.outcome,
        VendorQuotaOutcomeKind::AuthoritativeEmpty
    );

    // Kimi counter clamping (remaining > 0 caps at 99.999%).
    let kimi = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::KimiUsage,
        json!({
            "limits": [{
                "window": { "duration": 5, "timeUnit": "TIME_UNIT_HOUR" },
                "detail": { "limit": 10_000_000, "remaining": 1, "resetTime": FUTURE_RESET_ISO }
            }]
        }),
    ))
    .unwrap()
    .quota
    .unwrap();
    assert_eq!(kimi.five_hour_percent, Some(99.999));
    assert_ratio_in_bounds(kimi.five_hour_utilization_ratio.unwrap());

    // OpenRouter missing cap returns TerminalFailure.
    let or_term = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::OpenrouterKeyInfo,
        json!({ "data": { "limit": null, "usage": 5 } }),
    ))
    .unwrap();
    assert_eq!(or_term.outcome, VendorQuotaOutcomeKind::TerminalFailure);

    // Abliteration total_credits == 0 returns AuthoritativeEmpty.
    let ab_empty = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::AbliterationCredits,
        json!({ "data": { "total_credits": 0, "total_usage": 0 } }),
    ))
    .unwrap();
    assert_eq!(ab_empty.outcome, VendorQuotaOutcomeKind::AuthoritativeEmpty);

    // Mistral dual-body + JS half-away-from-zero toFixed(2) check (0.125 -> 0.13).
    let mut mistral = vendor_req(
        VendorQuotaVendor::MistralBudget,
        json!({
            "api_budget": { "initial_budget": 1.0, "usage_percentage": 12.5, "currency": "usd", "reset_at": FUTURE_RESET_ISO }
        }),
    );
    mistral.secondary_payload = Some(json!({ "plan_name": "TEAM" }));
    let mistral_q = parse_vendor_quota(&mistral).unwrap().quota.unwrap();
    assert_eq!(
        mistral_q.custom_windows[0].display_label.as_deref(),
        Some("API budget (USD 0.13 of USD 1.00 used; TEAM)")
    );
    assert_eq!(
        mistral_q.unknown_budget_windows[0].label,
        "Vibe budget (TEAM)"
    );

    // A6API reconciliation mismatch -> TerminalFailure.
    let mut a6 = vendor_req(
        VendorQuotaVendor::A6apiBilling,
        json!({ "hard_limit_usd": 100 }),
    );
    a6.secondary_payload = Some(json!({
        "total_granted": 1000,
        "total_used": 600,
        "total_available": 100
    }));
    assert_eq!(
        parse_vendor_quota(&a6).unwrap().outcome,
        VendorQuotaOutcomeKind::TerminalFailure
    );
}

#[test]
fn malformed_and_unrecognized_payloads_always_error_and_never_fabricate_zero() {
    let all_vendors = [
        VendorQuotaVendor::CursorPeriodUsage,
        VendorQuotaVendor::CursorUsageSummary,
        VendorQuotaVendor::CursorAuthUsage,
        VendorQuotaVendor::AnthropicOauthUsage,
        VendorQuotaVendor::AntigravityQuotaSummary,
        VendorQuotaVendor::AntigravityAvailableModels,
        VendorQuotaVendor::XaiWeeklyCredits,
        VendorQuotaVendor::XaiLegacyBilling,
        VendorQuotaVendor::VolcengineAfp,
        VendorQuotaVendor::VolcengineCodingPlan,
        VendorQuotaVendor::OllamaCloudBalance,
        VendorQuotaVendor::OllamaCloudUsage,
        VendorQuotaVendor::ZaiQuotaLimits,
        VendorQuotaVendor::ZaiQuotaLegacy,
        VendorQuotaVendor::KimiUsage,
        VendorQuotaVendor::CommandCodeCredits,
        VendorQuotaVendor::OpencodeGoUsage,
        VendorQuotaVendor::ClineUsageLimits,
        VendorQuotaVendor::MinimaxRemains,
        VendorQuotaVendor::SyntheticQuotas,
        VendorQuotaVendor::OpenrouterKeyInfo,
        VendorQuotaVendor::DeepseekBalance,
        VendorQuotaVendor::MoonshotBalance,
        VendorQuotaVendor::VeniceBalance,
        VendorQuotaVendor::DeepinfraChecklist,
        VendorQuotaVendor::NeuralwattQuota,
        VendorQuotaVendor::AbliterationCredits,
        VendorQuotaVendor::Bf16AccountMe,
        VendorQuotaVendor::VercelAiGatewayCredits,
        VendorQuotaVendor::MistralBudget,
        VendorQuotaVendor::A6apiBilling,
    ];

    for vendor in all_vendors {
        for bad in [json!(null), json!([]), json!("not-an-object"), json!(42)] {
            let err = parse_vendor_quota(&vendor_req(vendor, bad)).unwrap_err();
            assert_eq!(
                err,
                VendorQuotaParseError::MalformedResponse,
                "non-object must fail closed for {vendor:?}"
            );
        }
    }

    // Empty objects for non-terminal vendors must return explicit error (never 0%).
    for vendor in all_vendors {
        if matches!(
            vendor,
            VendorQuotaVendor::OpenrouterKeyInfo | VendorQuotaVendor::A6apiBilling
        ) {
            continue;
        }
        let err = parse_vendor_quota(&vendor_req(vendor, json!({}))).unwrap_err();
        assert!(
            matches!(
                err,
                VendorQuotaParseError::MalformedResponse
                    | VendorQuotaParseError::UnrecognizedResponse
                    | VendorQuotaParseError::NoQuotaWindows
            ),
            "empty object must error for {vendor:?}, got {err:?}"
        );
    }

    // JSON ABI dispatch enforces abiVersion = 1 and explicit error codes on unknown/malformed inputs.
    let bad_vendor: Value = serde_json::from_str(&dispatch_json(
        &json!({
            "op": "parse_vendor_quota",
            "payload": { "vendor": "nonexistent_vendor", "payload": {}, "nowMs": NOW_MS }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(bad_vendor["ok"], false);
    assert_eq!(bad_vendor["abiVersion"], ABI_VERSION);
    assert_eq!(bad_vendor["error"]["code"], "invalid_json");

    let empty_cursor: Value = serde_json::from_str(&dispatch_json(
        &json!({
            "op": "parse_vendor_quota",
            "payload": { "vendor": "cursor_period_usage", "payload": { "unexpected": true }, "nowMs": NOW_MS }
        })
        .to_string(),
    ))
    .unwrap();
    assert_eq!(empty_cursor["ok"], false);
    assert_eq!(empty_cursor["abiVersion"], ABI_VERSION);
    assert_eq!(empty_cursor["error"]["code"], "unrecognized_response");
}
