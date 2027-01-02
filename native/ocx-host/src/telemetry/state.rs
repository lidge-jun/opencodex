use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::telemetry::install_id::delete_telemetry_install_id;
use crate::telemetry::{
    DAY_MS, atomic_write_no_follow, format_iso_utc_ms, format_utc_day, parse_calendar_utc_day_ms,
    parse_iso_timestamp_ms, read_regular_file_no_follow, system_time_to_epoch_ms, utc_midnight_ms,
};

pub const TELEMETRY_STATE_FILE: &str = "telemetry-state.json";
pub const MAX_TELEMETRY_STATE_BYTES: u64 = 64 * 1024;
const MAX_CONFIG_JSON_BYTES: u64 = 2 * 1024 * 1024;
pub const STATE_RETENTION_DAYS: i64 = 30;
pub const TELEMETRY_ENV_OPT_OUT_REFRESH_MS: i64 = 6 * 60 * 60 * 1000;
/// Two missed 6-hour refreshes mark an owner lease stale on platforms without procfs.
pub const TELEMETRY_ENV_OPT_OUT_OWNER_STALE_MS: i64 = 2 * TELEMETRY_ENV_OPT_OUT_REFRESH_MS;
const MAX_ENV_OPT_OUT_OWNERS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TelemetryDecision {
    Accepted,
    Declined,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<TelemetryDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice_shown_at: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TelemetryEnv {
    pub ocx_telemetry: Option<String>,
    pub do_not_track: Option<String>,
}

impl TelemetryEnv {
    pub fn new(ocx_telemetry: Option<&str>, do_not_track: Option<&str>) -> Self {
        Self {
            ocx_telemetry: ocx_telemetry.map(str::to_owned),
            do_not_track: do_not_track.map(str::to_owned),
        }
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "Read telemetry opt-out flags at the configuration boundary"
    )]
    pub fn from_process_env() -> Self {
        Self {
            ocx_telemetry: std::env::var("OCX_TELEMETRY").ok(),
            do_not_track: std::env::var("DO_NOT_TRACK").ok(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TelemetryEnvOverride {
    OcxTelemetry,
    DoNotTrack,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TelemetryStatusReason {
    EnvOcxTelemetry,
    EnvDoNotTrack,
    Declined,
    Accepted,
    DefaultOn,
    AwaitingNotice,
}

impl TelemetryStatusReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::EnvOcxTelemetry => "env-ocx-telemetry",
            Self::EnvDoNotTrack => "env-do-not-track",
            Self::Declined => "declined",
            Self::Accepted => "accepted",
            Self::DefaultOn => "default-on",
            Self::AwaitingNotice => "awaiting-notice",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetryConsentStatus {
    pub effective: bool,
    pub reason: TelemetryStatusReason,
    pub decision: Option<TelemetryDecision>,
    pub decided_at: Option<String>,
    pub notice_shown_at: Option<String>,
    pub env_override: Option<TelemetryEnvOverride>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEnvOptOutOwner {
    pub pid: u32,
    pub since: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetryState {
    pub version: u32,
    pub sent_days: BTreeMap<String, String>,
    pub last_sent_day: Option<String>,
    pub last_sent_at: Option<String>,
    pub ineligible_through_day: Option<String>,
    pub retry_after_until: Option<String>,
    pub env_opt_out_active_since: Option<String>,
    pub env_opt_out_owners: Vec<TelemetryEnvOptOutOwner>,
    pub pending_decision: Option<TelemetryConfig>,
    pub ever_reported: bool,
}

impl Default for TelemetryState {
    fn default() -> Self {
        Self::empty()
    }
}

impl TelemetryState {
    pub fn empty() -> Self {
        Self {
            version: 1,
            sent_days: BTreeMap::new(),
            last_sent_day: None,
            last_sent_at: None,
            ineligible_through_day: None,
            retry_after_until: None,
            env_opt_out_active_since: None,
            env_opt_out_owners: Vec::new(),
            pending_decision: None,
            ever_reported: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetryStateRead {
    pub state: TelemetryState,
    pub unreadable: bool,
}

pub fn telemetry_state_path(config_dir: &Path) -> PathBuf {
    config_dir.join(TELEMETRY_STATE_FILE)
}

fn valid_iso_string(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || parse_iso_timestamp_ms(trimmed).is_none() {
        return None;
    }
    Some(trimmed.to_owned())
}

pub fn is_telemetry_env_opt_out(env: &TelemetryEnv) -> Option<TelemetryEnvOverride> {
    if let Some(raw) = env.ocx_telemetry.as_deref() {
        let lower = raw.trim().to_ascii_lowercase();
        if matches!(lower.as_str(), "0" | "false" | "off" | "no") {
            return Some(TelemetryEnvOverride::OcxTelemetry);
        }
    }
    if let Some(raw) = env.do_not_track.as_deref() {
        let lower = raw.trim().to_ascii_lowercase();
        if matches!(lower.as_str(), "1" | "true" | "yes") {
            return Some(TelemetryEnvOverride::DoNotTrack);
        }
    }
    None
}

pub fn resolve_telemetry_status(
    config: Option<&TelemetryConfig>,
    env: &TelemetryEnv,
) -> TelemetryConsentStatus {
    let decision = config.and_then(|c| c.decision);
    let decided_at = valid_iso_string(config.and_then(|c| c.decided_at.as_deref()));
    let notice_shown_at = valid_iso_string(config.and_then(|c| c.notice_shown_at.as_deref()));
    let env_override = is_telemetry_env_opt_out(env);

    if env_override == Some(TelemetryEnvOverride::OcxTelemetry) {
        return TelemetryConsentStatus {
            effective: false,
            reason: TelemetryStatusReason::EnvOcxTelemetry,
            decision,
            decided_at,
            notice_shown_at,
            env_override,
        };
    }
    if env_override == Some(TelemetryEnvOverride::DoNotTrack) {
        return TelemetryConsentStatus {
            effective: false,
            reason: TelemetryStatusReason::EnvDoNotTrack,
            decision,
            decided_at,
            notice_shown_at,
            env_override,
        };
    }
    if decision == Some(TelemetryDecision::Declined) {
        return TelemetryConsentStatus {
            effective: false,
            reason: TelemetryStatusReason::Declined,
            decision,
            decided_at,
            notice_shown_at,
            env_override: None,
        };
    }
    if decision == Some(TelemetryDecision::Accepted) {
        return TelemetryConsentStatus {
            effective: true,
            reason: TelemetryStatusReason::Accepted,
            decision,
            decided_at,
            notice_shown_at,
            env_override: None,
        };
    }
    if notice_shown_at.is_some() {
        return TelemetryConsentStatus {
            effective: true,
            reason: TelemetryStatusReason::DefaultOn,
            decision: None,
            decided_at,
            notice_shown_at,
            env_override: None,
        };
    }
    TelemetryConsentStatus {
        effective: false,
        reason: TelemetryStatusReason::AwaitingNotice,
        decision: None,
        decided_at,
        notice_shown_at: None,
        env_override: None,
    }
}

fn is_day_shape(day: &str) -> bool {
    let bytes = day.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit)
}

fn parse_valid_owners(raw: &Value) -> Option<Vec<TelemetryEnvOptOutOwner>> {
    let arr = raw.as_array()?;
    if arr.len() > MAX_ENV_OPT_OUT_OWNERS {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let obj = entry.as_object()?;
        let pid_u64 = obj.get("pid").and_then(Value::as_u64)?;
        if pid_u64 == 0 {
            return None;
        }
        let pid = u32::try_from(pid_u64).ok()?;
        let since = obj.get("since").and_then(Value::as_str)?;
        parse_iso_timestamp_ms(since)?;
        out.push(TelemetryEnvOptOutOwner {
            pid,
            since: since.to_owned(),
        });
    }
    Some(out)
}

fn parse_pending_decision(
    raw: Option<&Value>,
    file_mtime_ms: i64,
) -> Result<Option<TelemetryConfig>, ()> {
    let Some(value) = raw else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let obj = value.as_object().ok_or(())?;
    let decision = match obj.get("decision").and_then(Value::as_str) {
        Some("accepted") => TelemetryDecision::Accepted,
        Some("declined") => TelemetryDecision::Declined,
        _ => return Err(()),
    };
    let stamp = |key: &str| -> Option<String> {
        let s = obj.get(key).and_then(Value::as_str)?;
        parse_iso_timestamp_ms(s)?;
        Some(s.to_owned())
    };
    let decided_at = stamp("decidedAt");
    if let Some(decided) = decided_at {
        let notice = stamp("noticeShownAt").unwrap_or_else(|| decided.clone());
        return Ok(Some(TelemetryConfig {
            decision: Some(decision),
            decided_at: Some(decided),
            notice_shown_at: Some(notice),
        }));
    }
    if decision != TelemetryDecision::Declined {
        return Err(());
    }
    let at = stamp("noticeShownAt").unwrap_or_else(|| format_iso_utc_ms(file_mtime_ms));
    Ok(Some(TelemetryConfig {
        decision: Some(TelemetryDecision::Declined),
        decided_at: Some(at.clone()),
        notice_shown_at: Some(at),
    }))
}

pub fn read_telemetry_state_file(config_dir: &Path) -> TelemetryStateRead {
    let path = telemetry_state_path(config_dir);
    let (text, mtime) = match read_regular_file_no_follow(&path, MAX_TELEMETRY_STATE_BYTES) {
        Ok(Some(pair)) => pair,
        Ok(None) => {
            return TelemetryStateRead {
                state: TelemetryState::empty(),
                unreadable: false,
            };
        }
        Err(_) => {
            return TelemetryStateRead {
                state: TelemetryState::empty(),
                unreadable: true,
            };
        }
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return TelemetryStateRead {
            state: TelemetryState::empty(),
            unreadable: true,
        };
    };
    let Some(obj) = parsed.as_object() else {
        return TelemetryStateRead {
            state: TelemetryState::empty(),
            unreadable: true,
        };
    };
    if obj.get("version").and_then(Value::as_u64) != Some(1) {
        return TelemetryStateRead {
            state: TelemetryState::empty(),
            unreadable: true,
        };
    }
    let Some(sent_days_obj) = obj.get("sentDays").and_then(Value::as_object) else {
        return TelemetryStateRead {
            state: TelemetryState::empty(),
            unreadable: true,
        };
    };
    let mut sent_days = BTreeMap::new();
    for (day, at) in sent_days_obj {
        if is_day_shape(day)
            && let Some(at_str) = at.as_str()
        {
            sent_days.insert(day.clone(), at_str.to_owned());
        }
    }

    let ineligible_through_day = match obj.get("ineligibleThroughDay") {
        None | Some(Value::Null) => None,
        Some(Value::String(day)) if parse_calendar_utc_day_ms(day).is_some() => Some(day.clone()),
        _ => {
            return TelemetryStateRead {
                state: TelemetryState::empty(),
                unreadable: true,
            };
        }
    };
    let env_opt_out_active_since = match obj.get("envOptOutActiveSince") {
        None | Some(Value::Null) => None,
        Some(Value::String(ts)) if parse_iso_timestamp_ms(ts).is_some() => Some(ts.clone()),
        _ => {
            return TelemetryStateRead {
                state: TelemetryState::empty(),
                unreadable: true,
            };
        }
    };
    let env_opt_out_owners = match obj.get("envOptOutOwners") {
        None | Some(Value::Null) => Vec::new(),
        Some(val) => match parse_valid_owners(val) {
            Some(owners) => owners,
            None => {
                return TelemetryStateRead {
                    state: TelemetryState::empty(),
                    unreadable: true,
                };
            }
        },
    };
    let pending_decision =
        match parse_pending_decision(obj.get("pendingDecision"), system_time_to_epoch_ms(mtime)) {
            Ok(pending) => pending,
            Err(()) => {
                return TelemetryStateRead {
                    state: TelemetryState::empty(),
                    unreadable: true,
                };
            }
        };

    let last_sent_day = obj
        .get("lastSentDay")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let last_sent_at = obj
        .get("lastSentAt")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let retry_after_until = obj
        .get("retryAfterUntil")
        .and_then(Value::as_str)
        .filter(|s| parse_iso_timestamp_ms(s).is_some())
        .map(str::to_owned);
    let ever_reported = obj.get("everReported").and_then(Value::as_bool) == Some(true);

    TelemetryStateRead {
        state: TelemetryState {
            version: 1,
            sent_days,
            last_sent_day,
            last_sent_at,
            ineligible_through_day,
            retry_after_until,
            env_opt_out_active_since,
            env_opt_out_owners,
            pending_decision,
            ever_reported,
        },
        unreadable: false,
    }
}

pub fn read_telemetry_config_from_disk(config_dir: &Path) -> Option<TelemetryConfig> {
    let path = config_dir.join("config.json");
    let (text, _) = read_regular_file_no_follow(&path, MAX_CONFIG_JSON_BYTES).ok()??;
    let parsed: Value = serde_json::from_str(&text).ok()?;
    let telemetry = parsed.as_object()?.get("telemetry")?.as_object()?;
    let decision = match telemetry.get("decision").and_then(Value::as_str) {
        Some("accepted") => Some(TelemetryDecision::Accepted),
        Some("declined") => Some(TelemetryDecision::Declined),
        _ => None,
    };
    let decided_at = valid_iso_string(telemetry.get("decidedAt").and_then(Value::as_str));
    let notice_shown_at = valid_iso_string(telemetry.get("noticeShownAt").and_then(Value::as_str));
    Some(TelemetryConfig {
        decision,
        decided_at,
        notice_shown_at,
    })
}

fn extend_ineligible_through_today(state: &mut TelemetryState, now_ms: i64) {
    let today = format_utc_day(utc_midnight_ms(now_ms));
    let should_extend = state
        .ineligible_through_day
        .as_deref()
        .is_none_or(|existing| existing < today.as_str());
    if should_extend {
        state.ineligible_through_day = Some(today);
    }
}

fn read_telemetry_state_for_write(config_dir: &Path, now_ms: i64) -> TelemetryState {
    let mut read = read_telemetry_state_file(config_dir);
    if read.unreadable {
        extend_ineligible_through_today(
            &mut read.state,
            now_ms.saturating_add(TELEMETRY_ENV_OPT_OUT_REFRESH_MS),
        );
    }
    read.state
}

fn serialize_state_value(state: &TelemetryState, now_ms: i64) -> Value {
    let min_keep_day = format_utc_day(utc_midnight_ms(now_ms) - STATE_RETENTION_DAYS * DAY_MS);
    let mut pruned_sent_days = Map::new();
    for (day, at) in &state.sent_days {
        if day.as_str() >= min_keep_day.as_str() {
            pruned_sent_days.insert(day.clone(), Value::String(at.clone()));
        }
    }
    let owners = state
        .env_opt_out_owners
        .iter()
        .map(|owner| {
            let mut m = Map::new();
            m.insert("pid".to_owned(), Value::Number(owner.pid.into()));
            m.insert("since".to_owned(), Value::String(owner.since.clone()));
            Value::Object(m)
        })
        .collect();
    let pending = match &state.pending_decision {
        Some(p) => serde_json::to_value(p).unwrap_or(Value::Null),
        None => Value::Null,
    };

    let mut root = Map::new();
    root.insert("version".to_owned(), Value::Number(1u32.into()));
    root.insert("sentDays".to_owned(), Value::Object(pruned_sent_days));
    root.insert(
        "lastSentDay".to_owned(),
        state
            .last_sent_day
            .as_ref()
            .map_or(Value::Null, |v| Value::String(v.clone())),
    );
    root.insert(
        "lastSentAt".to_owned(),
        state
            .last_sent_at
            .as_ref()
            .map_or(Value::Null, |v| Value::String(v.clone())),
    );
    root.insert(
        "ineligibleThroughDay".to_owned(),
        state
            .ineligible_through_day
            .as_ref()
            .map_or(Value::Null, |v| Value::String(v.clone())),
    );
    root.insert(
        "retryAfterUntil".to_owned(),
        state
            .retry_after_until
            .as_ref()
            .map_or(Value::Null, |v| Value::String(v.clone())),
    );
    root.insert(
        "envOptOutActiveSince".to_owned(),
        state
            .env_opt_out_active_since
            .as_ref()
            .map_or(Value::Null, |v| Value::String(v.clone())),
    );
    root.insert("envOptOutOwners".to_owned(), Value::Array(owners));
    root.insert("pendingDecision".to_owned(), pending);
    root.insert("everReported".to_owned(), Value::Bool(state.ever_reported));
    Value::Object(root)
}

pub fn write_telemetry_state(
    state: &TelemetryState,
    config_dir: &Path,
    now_ms: i64,
) -> io::Result<()> {
    let payload = serialize_state_value(state, now_ms);
    let mut text = serde_json::to_string_pretty(&payload)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    text.push('\n');
    let path = telemetry_state_path(config_dir);
    atomic_write_no_follow(config_dir, &path, &text)
}

pub fn record_pending_telemetry_decision(
    decision: TelemetryConfig,
    config_dir: &Path,
    now_ms: i64,
) -> io::Result<()> {
    let mut state = read_telemetry_state_for_write(config_dir, now_ms);
    state.pending_decision = Some(decision);
    write_telemetry_state(&state, config_dir, now_ms)
}

pub fn clear_pending_telemetry_decision(config_dir: &Path, now_ms: i64) {
    let mut current = read_telemetry_state_file(config_dir);
    if current.unreadable {
        let mut rebuilt = read_telemetry_state_for_write(config_dir, now_ms);
        rebuilt.pending_decision = None;
        let _ = write_telemetry_state(&rebuilt, config_dir, now_ms);
        return;
    }
    if current.state.pending_decision.is_none() {
        return;
    }
    current.state.pending_decision = None;
    let _ = write_telemetry_state(&current.state, config_dir, now_ms);
}

pub fn with_pending_telemetry_decision(
    config: Option<&TelemetryConfig>,
    config_dir: &Path,
) -> Option<TelemetryConfig> {
    if config.and_then(|c| c.decision).is_some() {
        return config.cloned();
    }
    if let Some(pending) = read_telemetry_state_file(config_dir).state.pending_decision {
        return Some(pending);
    }
    config.cloned()
}

/// Fallback lease check for platforms without procfs: active while refreshed within 2 refresh intervals.
pub fn is_owner_alive_by_lease(owner: &TelemetryEnvOptOutOwner, now_ms: i64) -> bool {
    if owner.pid == 0 {
        return false;
    }
    if owner.pid == std::process::id() {
        return true;
    }
    let Some(since_ms) = parse_iso_timestamp_ms(&owner.since) else {
        return false;
    };
    now_ms.saturating_sub(since_ms) <= TELEMETRY_ENV_OPT_OUT_OWNER_STALE_MS
}

// Safe without unsafe_code: Linux probes /proc/<pid>; other platforms use bounded refresh leases
// so a crashed opted-out proxy recovers automatically without permanently wedging telemetry.
pub fn default_is_owner_alive(owner: &TelemetryEnvOptOutOwner, now_ms: i64) -> bool {
    if owner.pid == 0 {
        return false;
    }
    if owner.pid == std::process::id() {
        return true;
    }
    #[cfg(target_os = "linux")]
    {
        let _ = now_ms;
        Path::new("/proc").join(owner.pid.to_string()).exists()
    }
    #[cfg(not(target_os = "linux"))]
    {
        is_owner_alive_by_lease(owner, now_ms)
    }
}

pub fn record_telemetry_env_opt_out(
    config_dir: &Path,
    now_ms: i64,
    owner: Option<u32>,
) -> io::Result<()> {
    record_telemetry_env_opt_out_with(config_dir, now_ms, owner, |entry| {
        default_is_owner_alive(entry, now_ms)
    })
}

pub fn record_telemetry_env_opt_out_with<F>(
    config_dir: &Path,
    now_ms: i64,
    owner: Option<u32>,
    mut is_owner_alive: F,
) -> io::Result<()>
where
    F: FnMut(&TelemetryEnvOptOutOwner) -> bool,
{
    let mut state = read_telemetry_state_for_write(config_dir, now_ms);
    extend_ineligible_through_today(&mut state, now_ms);
    let now_iso = format_iso_utc_ms(now_ms);
    match owner {
        None => {
            if state.env_opt_out_active_since.is_none() {
                state.env_opt_out_active_since = Some(now_iso);
            }
        }
        Some(pid) => {
            let mut filtered: Vec<TelemetryEnvOptOutOwner> = state
                .env_opt_out_owners
                .into_iter()
                .filter(|entry| entry.pid != pid && is_owner_alive(entry))
                .collect();
            if filtered.len() > MAX_ENV_OPT_OUT_OWNERS - 1 {
                let drop_count = filtered.len() - (MAX_ENV_OPT_OUT_OWNERS - 1);
                filtered.drain(0..drop_count);
            }
            filtered.push(TelemetryEnvOptOutOwner {
                pid,
                since: now_iso,
            });
            state.env_opt_out_owners = filtered;
        }
    }
    write_telemetry_state(&state, config_dir, now_ms)?;
    let _ = delete_telemetry_install_id(config_dir);
    Ok(())
}

pub fn end_telemetry_env_opt_out(
    config_dir: &Path,
    now_ms: i64,
    owner: Option<u32>,
) -> io::Result<bool> {
    end_telemetry_env_opt_out_with(config_dir, now_ms, owner, |entry| {
        default_is_owner_alive(entry, now_ms)
    })
}

pub fn end_telemetry_env_opt_out_with<F>(
    config_dir: &Path,
    now_ms: i64,
    owner: Option<u32>,
    mut is_owner_alive: F,
) -> io::Result<bool>
where
    F: FnMut(&TelemetryEnvOptOutOwner) -> bool,
{
    let mut state = read_telemetry_state_for_write(config_dir, now_ms);
    let recorded_empty = state.env_opt_out_owners.is_empty();
    if owner.is_none() && state.env_opt_out_active_since.is_none() && recorded_empty {
        return Ok(false);
    }
    let running: Vec<TelemetryEnvOptOutOwner> = std::mem::take(&mut state.env_opt_out_owners)
        .into_iter()
        .filter(|entry| owner.is_none_or(|o| entry.pid != o) && is_owner_alive(entry))
        .collect();
    extend_ineligible_through_today(&mut state, now_ms);
    let still_running = !running.is_empty();
    state.env_opt_out_owners = running;
    if !still_running {
        state.env_opt_out_active_since = None;
    }
    write_telemetry_state(&state, config_dir, now_ms)?;
    let _ = delete_telemetry_install_id(config_dir);
    Ok(still_running)
}
