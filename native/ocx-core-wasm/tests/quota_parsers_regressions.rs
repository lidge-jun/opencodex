//! Overflow, rounding, timestamp, epoch-0 pooled, and Kimi boundary regressions.

use ocx_core_wasm::quota::{
    PooledAccountInput, PooledQuotaRequest, PooledWindowInput, QuotaPoolSource,
    QuotaPoolWindowKind, VendorQuotaOutcomeKind, VendorQuotaParseError, VendorQuotaRequest,
    VendorQuotaVendor, normalize_pooled_quota, parse_vendor_quota,
};
use serde_json::{Value, json};

const NOW_MS: u64 = 1_800_000_000_000;
const FUTURE_RESET_ISO: &str = "2030-01-01T00:00:00.000Z";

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

fn pooled_win(
    id: &str,
    kind: QuotaPoolWindowKind,
    label: &str,
    used_percent: f64,
    resets_at: Option<&str>,
    observed_at: &str,
) -> PooledWindowInput {
    PooledWindowInput {
        id: id.to_string(),
        kind,
        label: label.to_string(),
        used_percent: Some(used_percent),
        used: None,
        limit: None,
        unit: None,
        resets_at: resets_at.map(str::to_string),
        window_seconds: None,
        scope_model: None,
        source: QuotaPoolSource::Measured,
        observed_at: observed_at.to_string(),
        exhausted: Some(false),
    }
}

#[test]
fn overflow_rounding_epoch_zero_and_kimi_boundary_regressions() {
    let vercel_inf = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::VercelAiGatewayCredits,
        json!({ "token_pass": { "remaining": 10, "window": { "limit": 1e308, "used": 0, "started_at": null, "resets_at": null } } }),
    ))
    .unwrap();
    assert_eq!(vercel_inf.quota.unwrap().monthly_percent, None);

    let mut a6_inf = vendor_req(
        VendorQuotaVendor::A6apiBilling,
        json!({ "hard_limit_usd": 1e308 }),
    );
    a6_inf.secondary_payload =
        Some(json!({ "total_granted": 1e-308, "total_used": 0, "total_available": 1e-308 }));
    assert_eq!(
        parse_vendor_quota(&a6_inf).unwrap().outcome,
        VendorQuotaOutcomeKind::TerminalFailure
    );

    let ollama_inf = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::OllamaCloudBalance,
        json!({ "included": { "allowance_usd": 1e308, "balance_usd": -1e308 } }),
    ));
    assert_eq!(ollama_inf, Err(VendorQuotaParseError::NoQuotaWindows));

    let ds = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::DeepseekBalance,
        json!({ "balance_infos": [{ "currency": "USD", "total_balance": 1.005 }, { "currency": "EUR", "total_balance": 1e40 }] }),
    ))
    .unwrap()
    .quota
    .unwrap();
    assert_eq!(ds.custom_windows[0].label, "API balance ($1.00)");
    assert_eq!(ds.custom_windows[1].label, "API balance (EUR 1e+40)");

    let ven = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::VeniceBalance,
        json!({ "balances": { "USD": -0.001 } }),
    ))
    .unwrap()
    .quota
    .unwrap();
    assert_eq!(ven.custom_windows[0].label, "USD balance ($-0.00)");

    let afp = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::VolcengineAfp,
        json!({ "Result": { "AFPDaily": { "Quota": 1e307, "Used": 0 } } }),
    ))
    .unwrap()
    .quota
    .unwrap();
    assert_eq!(
        afp.custom_windows[0].display_label.as_deref(),
        Some("Daily (1e+307 / 1e+307 AFP remaining)")
    );

    let obs = "2027-01-15T07:50:00.000Z";
    let pooled = normalize_pooled_quota(&PooledQuotaRequest {
        now_ms: NOW_MS,
        accounts: vec![
            PooledAccountInput {
                eligible: true,
                weight: 1e308,
                windows: vec![
                    pooled_win(
                        "5h",
                        QuotaPoolWindowKind::Burst5h,
                        "5h",
                        50.0,
                        Some(FUTURE_RESET_ISO),
                        obs,
                    ),
                    pooled_win(
                        "e0",
                        QuotaPoolWindowKind::Daily,
                        "E0",
                        80.0,
                        Some("1970-01-01T00:00:00.000Z"),
                        obs,
                    ),
                    pooled_win(
                        "num",
                        QuotaPoolWindowKind::Daily,
                        "Num",
                        80.0,
                        None,
                        "1800000000",
                    ),
                ],
            },
            PooledAccountInput {
                eligible: true,
                weight: 1e308,
                windows: vec![pooled_win(
                    "5h",
                    QuotaPoolWindowKind::Burst5h,
                    "5h",
                    50.0,
                    Some(FUTURE_RESET_ISO),
                    obs,
                )],
            },
        ],
    })
    .unwrap();
    assert_eq!(pooled.windows.len(), 1);
    assert_eq!(pooled.windows[0].used_percent, Some(50.0));
    assert_eq!(pooled.windows[0].utilization_ratio, Some(0.5));

    let kimi = parse_vendor_quota(&vendor_req(
        VendorQuotaVendor::KimiUsage,
        json!({
            "limits": [
                { "duration": 5, "timeUnit": "HOUR", "window": { "duration": null, "timeUnit": null }, "detail": { "percent": 50 } },
                { "name": "17day window", "detail": { "percent": 40 } }
            ]
        }),
    ))
    .unwrap()
    .quota
    .unwrap();
    assert_eq!(kimi.five_hour_percent, Some(50.0));
    assert_eq!(kimi.weekly_percent, Some(40.0));
    assert_eq!(
        parse_vendor_quota(&vendor_req(
            VendorQuotaVendor::KimiUsage,
            json!({ "limits": [{ "name": "limit_5h", "detail": { "percent": 40 } }] }),
        )),
        Err(VendorQuotaParseError::NoQuotaWindows)
    );
}
