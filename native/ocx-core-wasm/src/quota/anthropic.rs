//! Pure Anthropic OAuth usage response parser matching `anthropic-usage-windows.ts`
//! and `claude-cli-usage.ts`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::quota::wire::{
    as_object, checked_percent, normalize_percent, normalize_reset_at, to_finite_number,
};
use crate::quota::{
    ParsedQuotaWindow, ParsedVendorQuota, VendorQuotaParseError, VendorQuotaResponse,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum AnthropicWindow {
    FiveHour,
    Weekly,
    Fable,
    Opus,
    Sonnet,
}

impl AnthropicWindow {
    const ALL: [Self; 5] = [
        Self::FiveHour,
        Self::Weekly,
        Self::Fable,
        Self::Opus,
        Self::Sonnet,
    ];

    fn legacy_key(self) -> &'static str {
        match self {
            Self::FiveHour => "five_hour",
            Self::Weekly => "seven_day",
            Self::Fable => "seven_day_fable",
            Self::Opus => "seven_day_opus",
            Self::Sonnet => "seven_day_sonnet",
        }
    }

    fn family_label(self) -> Option<&'static str> {
        match self {
            Self::Fable => Some("Fable"),
            Self::Opus => Some("Opus"),
            Self::Sonnet => Some("Sonnet"),
            Self::FiveHour | Self::Weekly => None,
        }
    }
}

struct AnthropicBucket<'a> {
    window: AnthropicWindow,
    row: &'a Map<String, Value>,
    percent_field: &'static str,
    weekly_allowance_percent: Option<f64>,
}

fn scoped_family(row: &Map<String, Value>) -> Option<AnthropicWindow> {
    let display = row
        .get("scope")
        .and_then(as_object)
        .and_then(|s| s.get("model"))
        .and_then(as_object)
        .and_then(|m| m.get("display_name"))
        .and_then(Value::as_str)?;
    let cleaned: String = display
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            !(code <= 0x1f || (0x7f..=0x9f).contains(&code))
        })
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    if cleaned.contains("fable") {
        Some(AnthropicWindow::Fable)
    } else if cleaned.contains("opus") {
        Some(AnthropicWindow::Opus)
    } else if cleaned.contains("sonnet") {
        Some(AnthropicWindow::Sonnet)
    } else {
        None
    }
}

fn parse_anthropic_extra_usage(value: Option<&Value>) -> Option<(&'static str, Option<f64>)> {
    let extra = as_object(value?)?;
    let enabled = extra.get("is_enabled")?.as_bool()?;
    if !enabled {
        return Some(("disabled", None));
    }
    let reported = extra.get("utilization").and_then(normalize_percent);
    let used = extra.get("used_credits").and_then(to_finite_number);
    let limit = extra.get("monthly_limit").and_then(to_finite_number);
    let monthly_percent = match (used, limit) {
        (Some(u), Some(l)) if l > 0.0 => {
            let ratio = (u / l) * 100.0;
            let base = reported.unwrap_or(0.0);
            if ratio.is_finite() {
                checked_percent(base.max(ratio).min(100.0))
            } else {
                reported
            }
        }
        _ => reported,
    };
    let state = if limit == Some(0.0) || monthly_percent == Some(100.0) {
        "exhausted"
    } else {
        "enabled"
    };
    Some((state, monthly_percent))
}

fn apply_weekly_shares<'a>(
    body: &Map<String, Value>,
    selected: &mut BTreeMap<AnthropicWindow, AnthropicBucket<'a>>,
    display_only: &mut BTreeMap<AnthropicWindow, AnthropicBucket<'a>>,
    scoped_rows: &BTreeMap<usize, (bool, AnthropicWindow)>,
) {
    let Some(shares) = body.get("weekly_scoped_shares").and_then(Value::as_array) else {
        return;
    };
    let mut conflicted: BTreeSet<(bool, AnthropicWindow)> = BTreeSet::new();
    for raw in shares {
        let Some(share) = as_object(raw) else {
            continue;
        };
        let Some(idx_f) = share.get("limit_index").and_then(Value::as_f64) else {
            continue;
        };
        if !idx_f.is_finite() || idx_f.fract() != 0.0 || idx_f < 0.0 {
            continue;
        }
        let idx = idx_f as usize;
        let Some(allowance) = share
            .get("allowance_percent_of_weekly")
            .and_then(to_finite_number)
        else {
            continue;
        };
        if allowance <= 0.0 || allowance > 100.0 {
            continue;
        }
        let Some(&(is_display, win)) = scoped_rows.get(&idx) else {
            continue;
        };
        if conflicted.contains(&(is_display, win)) {
            continue;
        }
        let target = if is_display {
            display_only.get_mut(&win)
        } else {
            selected.get_mut(&win)
        };
        let Some(bucket) = target else {
            continue;
        };
        if let Some(prev) = bucket.weekly_allowance_percent
            && prev != allowance
        {
            bucket.weekly_allowance_percent = None;
            conflicted.insert((is_display, win));
            continue;
        }
        bucket.weekly_allowance_percent = Some(allowance);
    }
}

fn family_window(bucket: &AnthropicBucket<'_>) -> Option<ParsedQuotaWindow> {
    let label = bucket.window.family_label()?;
    let percent = bucket
        .row
        .get(bucket.percent_field)
        .and_then(normalize_percent)?;
    let reset_at = bucket.row.get("resets_at").and_then(normalize_reset_at);
    let mut win = ParsedQuotaWindow::new(label, percent, reset_at);
    win.scope = Some("model".to_string());
    win.weekly_allowance_percent = bucket.weekly_allowance_percent;
    Some(win)
}

/// Parse Anthropic `GET /api/oauth/usage`.
pub fn parse_anthropic_oauth_usage(
    payload: &Value,
    now_ms: u64,
    include_claude_extra_usage: bool,
) -> Result<VendorQuotaResponse, VendorQuotaParseError> {
    let body = as_object(payload).ok_or(VendorQuotaParseError::MalformedResponse)?;
    let mut selected: BTreeMap<AnthropicWindow, AnthropicBucket<'_>> = BTreeMap::new();
    let mut display_only: BTreeMap<AnthropicWindow, AnthropicBucket<'_>> = BTreeMap::new();
    let mut represented: BTreeSet<AnthropicWindow> = BTreeSet::new();
    let mut scoped_rows: BTreeMap<usize, (bool, AnthropicWindow)> = BTreeMap::new();
    let mut inactive_session: Option<&Map<String, Value>> = None;

    let limits_arr = body.get("limits").and_then(Value::as_array);
    let mut family_enumeration = limits_arr.is_some();

    if let Some(limits) = limits_arr {
        for (index, raw) in limits.iter().enumerate() {
            let Some(row) = as_object(raw) else {
                family_enumeration = false;
                continue;
            };
            let window = match row.get("kind").and_then(Value::as_str) {
                Some("session") => Some(AnthropicWindow::FiveHour),
                Some("weekly_all") => Some(AnthropicWindow::Weekly),
                Some("weekly_scoped") => scoped_family(row),
                _ => None,
            };
            let Some(window) = window else {
                family_enumeration = false;
                continue;
            };
            if !represented.insert(window) {
                family_enumeration = false;
                continue;
            }
            if matches!(window, AnthropicWindow::FiveHour | AnthropicWindow::Weekly) {
                let flag = row.get("is_active");
                let flag_bool = flag.and_then(Value::as_bool);
                if flag.is_some() && flag_bool.is_none() {
                    family_enumeration = false;
                }
                if row.get("percent").and_then(to_finite_number).is_none() {
                    family_enumeration = false;
                    continue;
                }
                let five_hour_is_null = matches!(body.get("five_hour"), Some(Value::Null));
                if window == AnthropicWindow::FiveHour && flag_bool == Some(false) {
                    if !five_hour_is_null {
                        inactive_session = Some(row);
                    }
                    continue;
                }
                if window == AnthropicWindow::FiveHour
                    && five_hour_is_null
                    && flag_bool != Some(true)
                {
                    continue;
                }
                selected.insert(
                    window,
                    AnthropicBucket {
                        window,
                        row,
                        percent_field: "percent",
                        weekly_allowance_percent: None,
                    },
                );
                continue;
            }
            let flag = row.get("is_active");
            let flag_bool = flag.and_then(Value::as_bool);
            if flag_bool == Some(false) {
                display_only.insert(
                    window,
                    AnthropicBucket {
                        window,
                        row,
                        percent_field: "percent",
                        weekly_allowance_percent: None,
                    },
                );
                scoped_rows.insert(index, (true, window));
                continue;
            }
            if flag.is_some() && flag_bool != Some(true) {
                family_enumeration = false;
                continue;
            }
            if row.get("percent").and_then(to_finite_number).is_none() {
                family_enumeration = false;
            }
            selected.insert(
                window,
                AnthropicBucket {
                    window,
                    row,
                    percent_field: "percent",
                    weekly_allowance_percent: None,
                },
            );
            scoped_rows.insert(index, (false, window));
        }
    }

    apply_weekly_shares(body, &mut selected, &mut display_only, &scoped_rows);

    for window in AnthropicWindow::ALL {
        if represented.contains(&window) {
            continue;
        }
        if let Some(row) = body.get(window.legacy_key()).and_then(as_object) {
            represented.insert(window);
            selected.insert(
                window,
                AnthropicBucket {
                    window,
                    row,
                    percent_field: "utilization",
                    weekly_allowance_percent: None,
                },
            );
        }
    }

    let has_plan_window = !represented.is_empty();
    let mut quota = ParsedVendorQuota::new(now_ms);
    for window in AnthropicWindow::ALL {
        let Some(bucket) = selected.get(&window) else {
            continue;
        };
        match window {
            AnthropicWindow::FiveHour => {
                let reset = bucket.row.get("resets_at").and_then(normalize_reset_at);
                if let Some(pct) = bucket
                    .row
                    .get(bucket.percent_field)
                    .and_then(normalize_percent)
                {
                    quota.set_five_hour(pct, reset);
                } else if reset.is_some() {
                    quota.five_hour_reset_at_ms = reset;
                }
            }
            AnthropicWindow::Weekly => {
                let reset = bucket.row.get("resets_at").and_then(normalize_reset_at);
                if let Some(pct) = bucket
                    .row
                    .get(bucket.percent_field)
                    .and_then(normalize_percent)
                {
                    quota.set_weekly(pct, reset);
                } else if reset.is_some() {
                    quota.weekly_reset_at_ms = reset;
                }
            }
            _ => {
                if let Some(win) = family_window(bucket) {
                    quota.push_custom(win);
                }
            }
        }
    }

    let inactive_session_percent =
        inactive_session.and_then(|row| row.get("percent").and_then(normalize_percent));
    let mut display_windows: Vec<ParsedQuotaWindow> = AnthropicWindow::ALL
        .iter()
        .filter_map(|w| display_only.get(w).and_then(family_window))
        .collect();
    if let Some(pct) = inactive_session_percent {
        let reset = inactive_session
            .and_then(|r| r.get("resets_at"))
            .and_then(normalize_reset_at);
        display_windows.insert(0, ParsedQuotaWindow::new("5h", pct, reset));
    }
    quota.display_windows = display_windows;

    let extra = parse_anthropic_extra_usage(body.get("extra_usage"));
    if include_claude_extra_usage && let Some((state, _)) = extra {
        quota.claude_extra_usage = Some(state.to_string());
    }
    if !has_plan_window && let Some((_, Some(monthly_pct))) = extra {
        quota.set_monthly(monthly_pct, None);
    }

    let has_rows = quota.five_hour_percent.is_some()
        || quota.weekly_percent.is_some()
        || quota.monthly_percent.is_some()
        || !quota.custom_windows.is_empty();
    if !has_rows {
        return Err(VendorQuotaParseError::NoQuotaWindows);
    }

    quota.finalize_windows();
    let mut res = VendorQuotaResponse::ok("anthropic:oauth-usage", quota, false);
    res.family_enumeration = Some(family_enumeration);
    res.inactive_session_percent = inactive_session_percent;
    Ok(res)
}
