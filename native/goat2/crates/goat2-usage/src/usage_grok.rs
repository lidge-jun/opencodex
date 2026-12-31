//! Grok billing/credit usage response, lifted from GOAT v1 (`goat-si/goat` `@916b5ccc1b2`):
//! - `packages/provider-grok/src/server/usageLimits.ts:1-177`
//!
//! The credential gates and the billing request stay in goat2-engine-acp.

use serde_json::Value;

use crate::time::{normalize_rfc3339, parse_rfc3339_ms};
use crate::usage::{ProviderUsageSnapshot, ProviderUsageWindow, UsageWindowKind};

/// Parse `/v1/billing?format=credits` response into a `ProviderUsageSnapshot`
/// (v1 `grokUsageResponseToLimits`, `usageLimits.ts:59-86`).
pub fn grok_usage_response_to_snapshot<I>(
    instance_id: I,
    response: &Value,
    checked_at: String,
) -> ProviderUsageSnapshot<I> {
    let config = response.get("config").and_then(Value::as_object);
    let period = config
        .and_then(|c| c.get("currentPeriod"))
        .and_then(Value::as_object);
    let period_type = period
        .and_then(|p| p.get("type"))
        .and_then(Value::as_str)
        .map(|s| s.strip_prefix("USAGE_PERIOD_TYPE_").unwrap_or(s));
    let kind = match period_type {
        Some("WEEKLY") => UsageWindowKind::Weekly,
        Some("MONTHLY") => UsageWindowKind::Monthly,
        _ => UsageWindowKind::Other,
    };
    let start_ms = period
        .and_then(|p| p.get("start"))
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms);
    let end_str = period.and_then(|p| p.get("end")).and_then(Value::as_str);
    let end_ms = end_str.and_then(parse_rfc3339_ms);
    let window_duration_mins = match (start_ms, end_ms) {
        (Some(start), Some(end)) if end > start => {
            let mins = ((end - start) as f64 / 60_000.0).round() as u64;
            (mins > 0).then_some(mins)
        }
        _ => None,
    };

    let mut used_percent = config
        .and_then(|c| c.get("creditUsagePercent"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite());
    if used_percent.is_none()
        && matches!(kind, UsageWindowKind::Weekly | UsageWindowKind::Monthly)
        && start_ms.zip(end_ms).is_some_and(|(s, e)| s < e)
    {
        // Grok omits a zero percentage while retaining the complete subscription period.
        used_percent = Some(0.0);
    }
    let Some(used_percent) = used_percent else {
        return ProviderUsageSnapshot {
            provider_instance_id: instance_id,
            account_id: None,
            checked_at,
            windows: Vec::new(),
            status: None,
            status_detail: None,
            credits: None,
            reset_credits: None,
        };
    };

    let label = match kind {
        UsageWindowKind::Weekly => "Weekly",
        UsageWindowKind::Monthly => "Monthly",
        _ => "Subscription",
    };
    let window = ProviderUsageWindow {
        id: "subscription".to_owned(),
        kind,
        label: label.to_owned(),
        model_ids: None,
        used_percent: used_percent.clamp(0.0, 100.0),
        resets_at: end_str.and_then(normalize_rfc3339),
        window_duration_mins,
        exhausted: None,
        observed_at: None,
    };
    ProviderUsageSnapshot {
        provider_instance_id: instance_id,
        account_id: None,
        checked_at,
        windows: vec![window],
        status: None,
        status_detail: None,
        credits: None,
        reset_credits: None,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn parses_weekly_monthly_omitted_zero_and_rejects_impossible_calendar_dates() {
        let id = "grok".to_owned();
        let at = "2026-11-30T10:00:00.000Z".to_owned();

        // Weekly with explicit percentage.
        let weekly = grok_usage_response_to_snapshot(
            id.clone(),
            &json!({
                "config": {
                    "creditUsagePercent": 37.5,
                    "currentPeriod": {
                        "type": "USAGE_PERIOD_TYPE_WEEKLY",
                        "start": "2026-11-23T00:00:00Z",
                        "end": "2026-11-30T00:00:00Z"
                    }
                }
            }),
            at.clone(),
        );
        assert_eq!(weekly.windows.len(), 1);
        assert_eq!(weekly.windows[0].id, "subscription");
        assert_eq!(weekly.windows[0].kind, UsageWindowKind::Weekly);
        assert_eq!(weekly.windows[0].label, "Weekly");
        assert_eq!(weekly.windows[0].used_percent, 37.5);
        assert_eq!(weekly.windows[0].window_duration_mins, Some(10080));
        assert_eq!(
            weekly.windows[0].resets_at.as_deref(),
            Some("2026-11-30T00:00:00.000Z")
        );

        // Monthly with omitted creditUsagePercent -> defaults to 0% when start < end.
        let monthly_zero = grok_usage_response_to_snapshot(
            id.clone(),
            &json!({
                "config": {
                    "currentPeriod": {
                        "type": "USAGE_PERIOD_TYPE_MONTHLY",
                        "start": "2026-11-01T00:00:00Z",
                        "end": "2026-12-01T00:00:00Z"
                    }
                }
            }),
            at.clone(),
        );
        assert_eq!(monthly_zero.windows.len(), 1);
        assert_eq!(monthly_zero.windows[0].kind, UsageWindowKind::Monthly);
        assert_eq!(monthly_zero.windows[0].label, "Monthly");
        assert_eq!(monthly_zero.windows[0].used_percent, 0.0);
        assert_eq!(
            monthly_zero.windows[0].window_duration_mins,
            Some(30 * 24 * 60)
        );

        // Impossible calendar date (Feb 30) fails boundary check, so omitted percent does not default to 0.
        let invalid_date = grok_usage_response_to_snapshot(
            id,
            &json!({
                "config": {
                    "currentPeriod": {
                        "type": "USAGE_PERIOD_TYPE_MONTHLY",
                        "start": "2026-02-30T00:00:00Z",
                        "end": "2026-03-30T00:00:00Z"
                    }
                }
            }),
            at,
        );
        assert!(invalid_date.windows.is_empty());
    }
}
