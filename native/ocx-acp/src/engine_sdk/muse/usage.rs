// Copy of goat-si/goat@9f94716d7c13f57d13e60858cac709c9449e944a crates/goat2-engine-sdk/src/muse/usage.rs (MIT).
//! Muse subscription and thread usage projection.

use serde_json::{Map, Number, Value, json};

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn count(v: &Value) -> Option<u64> {
    let n = v.as_f64()?;
    if n.is_finite() && (0.0..=MAX_SAFE_INTEGER).contains(&n) && n.fract() == 0.0 {
        Some(n as u64)
    } else {
        None
    }
}

// `Date#toISOString` for positive, finite ECMAScript time values (index.ts:33-37).
fn date(v: &Value) -> Option<String> {
    let n = v.as_f64()?;
    if !n.is_finite() || n <= 0.0 || n > 8.64e15 {
        return None;
    }
    let ms = n.trunc() as i64;
    let days = ms / 86_400_000;
    let day_ms = ms % 86_400_000;
    // Gregorian civil date conversion, epoch 1970-01-01.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    y += i64::from(m <= 2);
    let year = if y <= 9999 {
        format!("{y:04}")
    } else {
        format!("+{y:06}")
    };
    Some(format!(
        "{year}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        day_ms / 3_600_000,
        (day_ms / 60_000) % 60,
        (day_ms / 1000) % 60,
        day_ms % 1000
    ))
}

fn percent(v: &Value) -> Option<f64> {
    let n = v.as_f64()?;
    if n.is_finite() && n >= 0.0 {
        Some(n.min(100.0))
    } else {
        None
    }
}

/// Port of `engines/muse/index.ts:42-100` and `usageLimitsCommon.ts:6-8`.
pub(crate) fn parse_subscription_usage(payload: &Value, instance_id: &str) -> Option<Value> {
    payload.as_object()?;
    payload["tier"].as_str()?;
    let checked = date(&payload["observedAtMs"])?;
    let win = payload["window"].as_object()?;
    let wk = payload["weekly"].as_object()?;
    let duration = win.get("windowDurationMins")?.as_f64()?;
    // Math.round is floor(x + .5), including negative inputs.
    let duration = (duration + 0.5).floor();
    if !duration.is_finite() || !(1.0..=MAX_SAFE_INTEGER).contains(&duration) {
        return None;
    }
    Some(
        json!({"providerInstanceId":instance_id,"checkedAt":checked,"windows":[
            {"id":"session","kind":"session","label":"Session","usedPercent":percent(win.get("usedPercent")?)?,"resetsAt":date(win.get("resetsAtMs")?)?,"windowDurationMins":duration as u64},
            {"id":"weekly","kind":"weekly","label":"Weekly","usedPercent":percent(wk.get("usedPercent")?)?,"resetsAt":date(wk.get("resetsAtMs")?)?,"windowDurationMins":10080}
        ]}),
    )
}

/// Snapshot merging from `engines/muse/index.ts:320-327,423-431`.
#[derive(Default, Debug, Clone)]
pub(crate) struct ThreadUsage {
    usage: Option<Map<String, Value>>,
}
impl ThreadUsage {
    /// A valid context count establishes the snapshot; zero window does not replace maxTokens.
    pub(crate) fn context_usage(&mut self, payload: &Value) -> Option<Value> {
        let used = count(&payload["usedTokens"])?;
        let usage = self.usage.get_or_insert_with(Map::new);
        usage.insert("usedTokens".into(), Value::Number(Number::from(used)));
        if let Some(window) = count(&payload["windowTokens"]).filter(|n| *n > 0) {
            usage.insert("maxTokens".into(), Value::Number(Number::from(window)));
        }
        Some(Value::Object(usage.clone()))
    }
    /// Counts are ignored until context usage has established a snapshot.
    pub(crate) fn token_usage(&mut self, payload: &Value) -> Option<Value> {
        let usage = self.usage.as_mut()?;
        let input = &payload["usage"];
        for (to, from) in [
            ("inputTokens", &input["inputTokens"]),
            ("outputTokens", &input["outputTokens"]),
            (
                "cachedInputTokens",
                if input["cacheReadTokens"].is_null() {
                    &input["cachedTokens"]
                } else {
                    &input["cacheReadTokens"]
                },
            ),
            ("reasoningOutputTokens", &input["reasoningTokens"]),
        ] {
            if let Some(n) = count(from) {
                usage.insert(to.into(), Value::Number(Number::from(n)));
            }
        }
        Some(Value::Object(usage.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn subscription_clamps_and_validates_dates() {
        let p = json!({"observedAtMs":1700000000000u64,"tier":"pro","window":{"usedPercent":110,"windowDurationMins":59.5,"resetsAtMs":1700000000000u64},"weekly":{"usedPercent":50,"resetsAtMs":1700000000000u64}});
        let u = parse_subscription_usage(&p, "muse");
        assert_eq!(
            u,
            Some(
                json!({"providerInstanceId":"muse","checkedAt":"2023-11-14T22:13:20.000Z","windows":[{"id":"session","kind":"session","label":"Session","usedPercent":100.0,"resetsAt":"2023-11-14T22:13:20.000Z","windowDurationMins":60},{"id":"weekly","kind":"weekly","label":"Weekly","usedPercent":50.0,"resetsAt":"2023-11-14T22:13:20.000Z","windowDurationMins":10080}]})
            )
        );
        assert_eq!(
            date(&json!(8640000000000000u64)).as_deref(),
            Some("+275760-09-13T00:00:00.000Z")
        );
        assert!(date(&json!(8640000000000001u64)).is_none());
    }
    #[test]
    fn subscription_rejects_malformed_values_from_muse_fixture() {
        let good = json!({"observedAtMs":1796032800000u64,"tier":"pro","window":{"usedPercent":118.5,"windowDurationMins":299.6,"resetsAtMs":1796050800000u64},"weekly":{"usedPercent":24.5,"resetsAtMs":1796601600000u64}});
        let snapshot = parse_subscription_usage(&good, "muse-main");
        assert_eq!(
            snapshot.as_ref().map(|v| &v["windows"][0]["usedPercent"]),
            Some(&json!(100.0))
        );
        assert_eq!(
            snapshot
                .as_ref()
                .map(|v| &v["windows"][0]["windowDurationMins"]),
            Some(&json!(300))
        );
        for (field, value) in [
            ("usedPercent", json!(-1)),
            ("windowDurationMins", json!(0.4)),
            ("windowDurationMins", json!(9007199254741091u64)),
        ] {
            let mut invalid = good.clone();
            invalid["window"][field] = value;
            assert_eq!(parse_subscription_usage(&invalid, "muse-main"), None);
        }
        let mut invalid = good;
        invalid["observedAtMs"] = Value::Null;
        assert_eq!(parse_subscription_usage(&invalid, "muse-main"), None);
    }

    #[test]
    fn token_counts_join_only_after_context() {
        let mut u = ThreadUsage::default();
        assert!(
            u.token_usage(&json!({"usage":{"inputTokens":10}}))
                .is_none()
        );
        assert_eq!(
            u.context_usage(&json!({"usedTokens":0,"windowTokens":100})),
            Some(json!({"usedTokens":0,"maxTokens":100}))
        );
        assert_eq!(
            u.token_usage(
                &json!({"usage":{"inputTokens":10,"cacheReadTokens":3,"reasoningTokens":2}})
            ),
            Some(
                json!({"usedTokens":0,"maxTokens":100,"inputTokens":10,"cachedInputTokens":3,"reasoningOutputTokens":2})
            )
        );
    }
}
