//! Pure OAuth vendor quota response parsers: Google Antigravity and xAI.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::quota::wire::{
    as_object, checked_percent, normalize_percent, normalize_reset_at, to_finite_number,
    used_percent_from_fraction,
};
use crate::quota::{
    ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaParseError, VendorQuotaResponse,
};

const ARGON_POOL_MODEL_ID: &str = "gemini-4-argon";

fn contains_token(haystack: &str, token: &str) -> bool {
    haystack
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|part| part == token)
}

fn is_argon_identity(text: &str) -> bool {
    contains_token(text, "argon")
}

fn antigravity_used_percent(obj: &Map<String, Value>) -> Option<f64> {
    let target = obj.get("remaining").and_then(as_object).unwrap_or(obj);
    let fraction = target
        .get("remainingFraction")
        .and_then(to_finite_number)
        .or_else(|| target.get("remainingPercentage").and_then(to_finite_number))?;
    Some(used_percent_from_fraction(fraction))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AgFamily {
    Argon,
    Gem,
    Cla,
}

fn antigravity_bucket_family(bucket: &Map<String, Value>) -> Option<AgFamily> {
    let bid = bucket.get("bucketId").and_then(Value::as_str).unwrap_or("");
    let dname = bucket
        .get("displayName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let identity = format!("{bid} {dname}");
    if is_argon_identity(&identity) {
        Some(AgFamily::Argon)
    } else if contains_token(&identity, "gemini") {
        Some(AgFamily::Gem)
    } else if ["claude", "3p", "gpt", "opus", "sonnet"]
        .iter()
        .any(|tok| contains_token(&identity, tok))
    {
        Some(AgFamily::Cla)
    } else {
        None
    }
}

/// Parse Google Antigravity `v1internal:retrieveUserQuotaSummary`.
pub fn parse_antigravity_quota_summary(
    payload: &Value,
    now_ms: u64,
    known_families_only: bool,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let groups = body
        .get("groups")
        .and_then(Value::as_array)
        .filter(|g| !g.is_empty())
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;

    let mut windows_map: BTreeMap<String, ParsedQuotaWindow> = BTreeMap::new();
    for raw_group in groups {
        let Some(group) = as_object(raw_group) else {
            continue;
        };
        let group_display = group
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or("");
        let group_desc = group
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("");
        let group_name = format!("{group_display} {group_desc}").to_ascii_lowercase();
        let group_family = if is_argon_identity(group_display) {
            Some(AgFamily::Argon)
        } else if group_name.contains("gemini") {
            Some(AgFamily::Gem)
        } else if group_name.contains("claude")
            || group_name.contains("3p")
            || group_name.contains("gpt")
        {
            Some(AgFamily::Cla)
        } else {
            None
        };

        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for raw_bucket in buckets {
            let Some(bucket) = as_object(raw_bucket) else {
                continue;
            };
            let Some(percent) = antigravity_used_percent(bucket) else {
                continue;
            };
            let reset_at = bucket.get("resetTime").and_then(normalize_reset_at);
            let win_str = format!(
                "{} {} {}",
                bucket.get("window").and_then(Value::as_str).unwrap_or(""),
                bucket.get("bucketId").and_then(Value::as_str).unwrap_or(""),
                bucket
                    .get("displayName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
            )
            .to_ascii_lowercase();
            let is_weekly = win_str.contains("week");
            let is_5h = win_str.contains("5h") || win_str.contains("five");
            let family = antigravity_bucket_family(bucket).or(group_family);

            match family {
                Some(AgFamily::Argon) => {
                    let label = if is_5h {
                        "Argon"
                    } else if is_weekly {
                        "Argon (Weekly)"
                    } else {
                        ""
                    };
                    if !label.is_empty() && !windows_map.contains_key(label) {
                        let mut win = ParsedQuotaWindow::new(label, percent, reset_at);
                        win.model_id = Some(ARGON_POOL_MODEL_ID.to_string());
                        windows_map.insert(label.to_string(), win);
                    }
                }
                Some(AgFamily::Gem) => {
                    let label = if is_5h {
                        "Gem"
                    } else if is_weekly {
                        "Gem (Weekly)"
                    } else {
                        ""
                    };
                    if !label.is_empty() && !windows_map.contains_key(label) {
                        windows_map.insert(
                            label.to_string(),
                            ParsedQuotaWindow::new(label, percent, reset_at),
                        );
                    }
                }
                Some(AgFamily::Cla) => {
                    let label = if is_5h {
                        "Cla"
                    } else if is_weekly {
                        "Cla (Weekly)"
                    } else {
                        ""
                    };
                    if !label.is_empty() && !windows_map.contains_key(label) {
                        windows_map.insert(
                            label.to_string(),
                            ParsedQuotaWindow::new(label, percent, reset_at),
                        );
                    }
                }
                None if !known_families_only => {
                    let base = group
                        .get("displayName")
                        .and_then(Value::as_str)
                        .unwrap_or("Other");
                    let label = if is_weekly {
                        format!("{base} (Weekly)")
                    } else {
                        base.to_string()
                    };
                    windows_map
                        .entry(label.clone())
                        .or_insert_with(|| ParsedQuotaWindow::new(label, percent, reset_at));
                }
                None => {}
            }
        }
    }

    if windows_map.is_empty() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }

    const PREFERRED: [&str; 6] = [
        "Gem",
        "Gem (Weekly)",
        "Cla",
        "Cla (Weekly)",
        "Argon",
        "Argon (Weekly)",
    ];
    let mut custom_windows: Vec<ParsedQuotaWindow> = windows_map.into_values().collect();
    custom_windows.sort_by(|a, b| {
        let ia = PREFERRED.iter().position(|p| *p == a.label);
        let ib = PREFERRED.iter().position(|p| *p == b.label);
        match (ia, ib) {
            (Some(x), Some(y)) => x.cmp(&y),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.label.cmp(&b.label),
        }
    });

    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.custom_windows = custom_windows;
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "google-antigravity:retrieveUserQuotaSummary",
        quota,
        false,
    ))
}

fn collect_quota_infos(
    model_info: &Map<String, Value>,
) -> Vec<(Map<String, Value>, Option<String>)> {
    let mut entries = Vec::new();
    let mut add = |val: &Value, tier: Option<&str>| {
        if let Some(rec) = as_object(val) {
            entries.push((rec.clone(), tier.map(str::to_string)));
        }
    };
    if let Some(qi) = model_info.get("quotaInfo") {
        if let Some(arr) = qi.as_array() {
            for item in arr {
                add(item, None);
            }
        } else {
            add(qi, None);
        }
    }
    if let Some(arr) = model_info.get("quotaInfos").and_then(Value::as_array) {
        for item in arr {
            add(item, None);
        }
    }
    if let Some(by_tier) = model_info.get("quotaInfoByTier").and_then(as_object) {
        for (tier, val) in by_tier {
            if let Some(arr) = val.as_array() {
                for item in arr {
                    add(item, Some(tier));
                }
            } else {
                add(val, Some(tier));
            }
        }
    }
    entries
}

/// Parse Google Antigravity `v1internal:fetchAvailableModels`.
pub fn parse_antigravity_available_models(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let models = body
        .get("models")
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;

    let mut summary_windows: BTreeMap<&'static str, ParsedQuotaWindow> = BTreeMap::new();
    let mut model_windows: Vec<ParsedQuotaWindow> = Vec::new();
    let mut labels: BTreeSet<String> = ["Gem", "Cla"].into_iter().map(str::to_string).collect();

    for (model_id, raw_info) in models {
        let Some(model_info) = as_object(raw_info) else {
            continue;
        };
        let display_name = model_info
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or("");
        for (qi, tier_override) in collect_quota_infos(model_info) {
            let Some(percent) = antigravity_used_percent(&qi) else {
                continue;
            };
            let reset_at = qi.get("resetTime").and_then(normalize_reset_at);
            let tier_str = tier_override
                .as_deref()
                .filter(|s| !s.is_empty())
                .or_else(|| qi.get("tier").and_then(Value::as_str))
                .unwrap_or("");
            let family = if is_argon_identity(&format!("{model_id} {display_name}")) {
                None
            } else {
                let hay = format!("{model_id} {display_name} {tier_str}").to_ascii_lowercase();
                if hay.contains("gemini") {
                    Some("Gem")
                } else if hay.contains("claude")
                    || hay.contains("opus")
                    || hay.contains("sonnet")
                    || hay.contains("gpt-oss")
                    || hay.contains("gpt_oss")
                {
                    Some("Cla")
                } else {
                    None
                }
            };
            if let Some(fam) = family {
                summary_windows
                    .entry(fam)
                    .or_insert_with(|| ParsedQuotaWindow::new(fam, percent, reset_at));
            }
            let mid_u16_len = model_id.encode_utf16().count();
            if !model_id.trim().is_empty() && mid_u16_len <= 128 && model_windows.len() < 256 {
                let tier_trimmed = if tier_str.encode_utf16().count() <= 64 {
                    let budget = 125usize.saturating_sub(mid_u16_len);
                    tier_str.trim().chars().take(budget).collect::<String>()
                } else {
                    String::new()
                };
                let base_label = if tier_trimmed.is_empty() {
                    model_id.clone()
                } else {
                    format!("{model_id} · {tier_trimmed}")
                };
                let mut model_label = base_label.clone();
                let mut ordinal = 2usize;
                while labels.contains(&model_label) {
                    let suffix = format!(" #{ordinal}");
                    let prefix: String = base_label
                        .chars()
                        .take(128usize.saturating_sub(suffix.len()))
                        .collect();
                    model_label = format!("{prefix}{suffix}");
                    ordinal += 1;
                }
                labels.insert(model_label.clone());
                let mut win = ParsedQuotaWindow::new(model_label, percent, reset_at);
                win.model_id = Some(model_id.clone());
                model_windows.push(win);
            }
        }
    }

    let mut custom_windows = Vec::new();
    for fam in ["Gem", "Cla"] {
        if let Some(w) = summary_windows.remove(fam) {
            custom_windows.push(w);
        }
    }
    custom_windows.extend(model_windows);
    if custom_windows.is_empty() {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.custom_windows = custom_windows;
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "google-antigravity:fetchAvailableModels",
        quota,
        false,
    ))
}

/// Parse xAI Grok Build weekly credits (`GET /v1/billing?format=credits`).
pub fn parse_xai_weekly_credits(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let config = body
        .get("config")
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let period = config
        .get("currentPeriod")
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    if period.get("type").and_then(Value::as_str) != Some("USAGE_PERIOD_TYPE_WEEKLY") {
        return Err(VendorQuotaParseError::UnrecognizedResponse);
    }
    let percent = match config.get("creditUsagePercent") {
        None => 0.0,
        Some(v) => normalize_percent(v).ok_or(VendorQuotaParseError::MalformedResponse)?,
    };
    let reset_at = period.get("end").and_then(normalize_reset_at);
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.set_weekly(percent, reset_at);
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok(
        "xai:grok-billing-credits",
        quota,
        false,
    ))
}

/// Parse xAI legacy monthly dollar billing (`GET /v1/billing`).
pub fn parse_xai_legacy_billing(
    payload: &Value,
    now_ms: u64,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let config = body
        .get("config")
        .and_then(as_object)
        .ok_or(VendorQuotaParseError::UnrecognizedResponse)?;
    let limit_cents = config
        .get("monthlyLimit")
        .and_then(as_object)
        .and_then(|o| o.get("val"))
        .and_then(to_finite_number)
        .filter(|&v| v > 0.0)
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let used_cents = config
        .get("used")
        .and_then(as_object)
        .and_then(|o| o.get("val"))
        .and_then(to_finite_number)
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let percent = checked_percent((used_cents * 100.0) / limit_cents)
        .ok_or(VendorQuotaParseError::NoQuotaWindows)?;
    let reset_at = config.get("billingPeriodEnd").and_then(normalize_reset_at);
    let mut quota = ParsedVendorQuota::new(now_ms);
    quota.set_monthly(percent, reset_at);
    quota.finalize_windows();
    Ok(VendorQuotaResponse::ok("xai:grok-billing", quota, false))
}
