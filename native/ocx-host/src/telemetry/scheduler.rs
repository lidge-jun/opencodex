use std::io;
use std::path::Path;

use crate::telemetry::install_id::{
    compute_install_day_hash, ensure_telemetry_install_id_at, mark_telemetry_first_report_sent,
};
use crate::telemetry::state::{
    TelemetryConfig, TelemetryConsentStatus, TelemetryEnv, TelemetryEnvOptOutOwner, TelemetryState,
    default_is_owner_alive, end_telemetry_env_opt_out_with, is_telemetry_env_opt_out,
    read_telemetry_config_from_disk, read_telemetry_state_file, record_telemetry_env_opt_out,
    record_telemetry_env_opt_out_with, resolve_telemetry_status, with_pending_telemetry_decision,
    write_telemetry_state,
};
use crate::telemetry::{
    DAY_MS, format_iso_utc_ms, format_utc_day, parse_iso_timestamp_ms, utc_midnight_ms,
};

pub const TELEMETRY_TICK_INTERVAL_MS: u64 = 6 * 60 * 60 * 1000;
pub const TELEMETRY_STARTUP_BASE_DELAY_MS: u64 = 30_000;
pub const TELEMETRY_STARTUP_JITTER_MS: u64 = 60_000;
pub const TELEMETRY_INTERVAL_JITTER_MS: u64 = 15 * 60 * 1000;
pub const MAX_BACKLOG_DAYS: i64 = 7;
pub const MAX_RETRY_AFTER_MS: i64 = 7 * DAY_MS;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetryEligibility {
    pub day: Option<String>,
    pub reason: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetrySendRequest {
    pub day: String,
    pub install_day_hash: String,
    pub new_install: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TelemetrySendOutcome {
    Sent { status: u16 },
    RetryAfter { status: u16, retry_after_ms: i64 },
    Failed { status: Option<u16>, error: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetryTickResult {
    pub sent: bool,
    pub day: Option<String>,
    pub reason: String,
    pub install_day_hash: Option<String>,
    pub new_install: Option<bool>,
}

pub fn latest_completed_utc_day(now_ms: i64) -> String {
    format_utc_day(utc_midnight_ms(now_ms) - DAY_MS)
}

pub fn resolve_next_eligible_telemetry_day(
    status: &TelemetryConsentStatus,
    state: &TelemetryState,
    now_ms: i64,
) -> TelemetryEligibility {
    if !status.effective {
        return TelemetryEligibility {
            day: None,
            reason: status.reason.as_str(),
        };
    }
    if state.env_opt_out_active_since.is_some() || !state.env_opt_out_owners.is_empty() {
        return TelemetryEligibility {
            day: None,
            reason: "env-opt-out-pending",
        };
    }
    let Some(consent_ts) = status
        .decided_at
        .as_deref()
        .or(status.notice_shown_at.as_deref())
    else {
        return TelemetryEligibility {
            day: None,
            reason: "missing-consent-timestamp",
        };
    };
    let Some(consent_ms) = parse_iso_timestamp_ms(consent_ts) else {
        return TelemetryEligibility {
            day: None,
            reason: "invalid-consent-timestamp",
        };
    };
    let consent_day = format_utc_day(consent_ms);
    let today_ms = utc_midnight_ms(now_ms);

    for offset in (1..=MAX_BACKLOG_DAYS).rev() {
        let candidate_day = format_utc_day(today_ms - offset * DAY_MS);
        if candidate_day.as_str() <= consent_day.as_str() {
            continue;
        }
        if let Some(ineligible) = state.ineligible_through_day.as_deref()
            && candidate_day.as_str() <= ineligible
        {
            continue;
        }
        if state.sent_days.contains_key(&candidate_day) {
            continue;
        }
        return TelemetryEligibility {
            day: Some(candidate_day),
            reason: "eligible",
        };
    }
    TelemetryEligibility {
        day: None,
        reason: "up-to-date",
    }
}

pub fn should_spawn_telemetry_timer(
    config: Option<&TelemetryConfig>,
    env: &TelemetryEnv,
    config_dir: &Path,
) -> bool {
    if is_telemetry_env_opt_out(env).is_some() {
        return false;
    }
    let effective_cfg = resolve_effective_config(config, config_dir, env);
    let status = resolve_telemetry_status(effective_cfg.as_ref(), env);
    status.effective
}

pub fn should_spawn_env_opt_out_refresh_timer(env: &TelemetryEnv) -> bool {
    is_telemetry_env_opt_out(env).is_some()
}

pub fn refresh_telemetry_env_opt_out(
    config_dir: &Path,
    now_ms: i64,
    owner_pid: u32,
) -> io::Result<()> {
    record_telemetry_env_opt_out(config_dir, now_ms, Some(owner_pid))
}

fn resolve_effective_config(
    explicit: Option<&TelemetryConfig>,
    config_dir: &Path,
    env: &TelemetryEnv,
) -> Option<TelemetryConfig> {
    let disk_cfg = read_telemetry_config_from_disk(config_dir);
    let merged = match (explicit, disk_cfg) {
        (Some(opt), Some(disk)) => {
            let opt_status = resolve_telemetry_status(Some(opt), env);
            let disk_status = resolve_telemetry_status(Some(&disk), env);
            if !opt_status.effective {
                Some(opt.clone())
            } else if !disk_status.effective {
                Some(disk)
            } else {
                Some(opt.clone())
            }
        }
        (Some(opt), None) => Some(opt.clone()),
        (None, disk) => disk,
    };
    with_pending_telemetry_decision(merged.as_ref(), config_dir)
}

fn update_readable_telemetry_state<F>(config_dir: &Path, now_ms: i64, update: F)
where
    F: FnOnce(&mut TelemetryState),
{
    let mut read = read_telemetry_state_file(config_dir);
    if read.unreadable {
        return;
    }
    update(&mut read.state);
    let _ = write_telemetry_state(&read.state, config_dir, now_ms);
}

pub fn run_telemetry_tick<S>(
    config_dir: &Path,
    config: Option<&TelemetryConfig>,
    env: &TelemetryEnv,
    now_ms: i64,
    sender: S,
) -> TelemetryTickResult
where
    S: FnMut(&TelemetrySendRequest) -> TelemetrySendOutcome,
{
    run_telemetry_tick_with(
        config_dir,
        config,
        env,
        now_ms,
        |owner| default_is_owner_alive(owner, now_ms),
        sender,
    )
}

pub fn run_telemetry_tick_with<P, S>(
    config_dir: &Path,
    config: Option<&TelemetryConfig>,
    env: &TelemetryEnv,
    now_ms: i64,
    mut is_owner_alive: P,
    mut sender: S,
) -> TelemetryTickResult
where
    P: FnMut(&TelemetryEnvOptOutOwner) -> bool,
    S: FnMut(&TelemetrySendRequest) -> TelemetrySendOutcome,
{
    if is_telemetry_env_opt_out(env).is_some() {
        let _ = record_telemetry_env_opt_out_with(config_dir, now_ms, None, &mut is_owner_alive);
        let current_cfg = resolve_effective_config(config, config_dir, env);
        let status = resolve_telemetry_status(current_cfg.as_ref(), env);
        return TelemetryTickResult {
            sent: false,
            day: None,
            reason: status.reason.as_str().to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }

    let current_cfg = resolve_effective_config(config, config_dir, env);
    let status = resolve_telemetry_status(current_cfg.as_ref(), env);
    if !status.effective {
        return TelemetryTickResult {
            sent: false,
            day: None,
            reason: status.reason.as_str().to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }

    let initial_read = read_telemetry_state_file(config_dir);
    if initial_read.unreadable {
        return TelemetryTickResult {
            sent: false,
            day: None,
            reason: "state-unreadable".to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }
    if initial_read.state.env_opt_out_active_since.is_some()
        || !initial_read.state.env_opt_out_owners.is_empty()
    {
        let _ = end_telemetry_env_opt_out_with(config_dir, now_ms, None, &mut is_owner_alive);
    }

    let current_read = read_telemetry_state_file(config_dir);
    if current_read.unreadable {
        return TelemetryTickResult {
            sent: false,
            day: None,
            reason: "state-unreadable".to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }
    let state = current_read.state;
    if let Some(retry_until) = state.retry_after_until.as_deref()
        && let Some(retry_ms) = parse_iso_timestamp_ms(retry_until)
        && now_ms < retry_ms
    {
        return TelemetryTickResult {
            sent: false,
            day: None,
            reason: "retry-after-backoff".to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }

    let eligibility = resolve_next_eligible_telemetry_day(&status, &state, now_ms);
    let Some(target_day) = eligibility.day else {
        return TelemetryTickResult {
            sent: false,
            day: None,
            reason: eligibility.reason.to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    };

    // Re-check consent, env, state readability, and eligibility immediately before minting/sending.
    if is_telemetry_env_opt_out(env).is_some() {
        let _ = record_telemetry_env_opt_out_with(config_dir, now_ms, None, &mut is_owner_alive);
        let latest_cfg = resolve_effective_config(config, config_dir, env);
        let latest_status = resolve_telemetry_status(latest_cfg.as_ref(), env);
        return TelemetryTickResult {
            sent: false,
            day: Some(target_day),
            reason: latest_status.reason.as_str().to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }
    let pre_send_cfg = resolve_effective_config(config, config_dir, env);
    let pre_send_status = resolve_telemetry_status(pre_send_cfg.as_ref(), env);
    if !pre_send_status.effective {
        return TelemetryTickResult {
            sent: false,
            day: Some(target_day),
            reason: pre_send_status.reason.as_str().to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }
    let pre_send_read = read_telemetry_state_file(config_dir);
    if pre_send_read.unreadable {
        return TelemetryTickResult {
            sent: false,
            day: Some(target_day),
            reason: "state-unreadable".to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }
    let recheck =
        resolve_next_eligible_telemetry_day(&pre_send_status, &pre_send_read.state, now_ms);
    if recheck.day.as_deref() != Some(target_day.as_str()) {
        return TelemetryTickResult {
            sent: false,
            day: Some(target_day),
            reason: recheck.reason.to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    }

    let Ok(ensured) = ensure_telemetry_install_id_at(config_dir, now_ms) else {
        return TelemetryTickResult {
            sent: false,
            day: Some(target_day),
            reason: "install-id-unavailable".to_owned(),
            install_day_hash: None,
            new_install: None,
        };
    };
    let new_install = !ensured.identity.first_report_sent && !pre_send_read.state.ever_reported;
    let install_day_hash = compute_install_day_hash(&ensured.identity.install_id, &target_day);
    let request = TelemetrySendRequest {
        day: target_day.clone(),
        install_day_hash: install_day_hash.clone(),
        new_install,
    };

    match sender(&request) {
        TelemetrySendOutcome::Sent { .. } => {
            let _ = mark_telemetry_first_report_sent(config_dir);
            let now_iso = format_iso_utc_ms(now_ms);
            let sent_day = target_day.clone();
            update_readable_telemetry_state(config_dir, now_ms, |st| {
                st.sent_days.insert(sent_day.clone(), now_iso.clone());
                st.ever_reported = true;
                st.last_sent_day = Some(sent_day);
                st.last_sent_at = Some(now_iso);
                st.retry_after_until = None;
            });
            TelemetryTickResult {
                sent: true,
                day: Some(target_day),
                reason: "sent".to_owned(),
                install_day_hash: Some(install_day_hash),
                new_install: Some(new_install),
            }
        }
        TelemetrySendOutcome::RetryAfter { retry_after_ms, .. } if retry_after_ms > 0 => {
            let clamped_ms = retry_after_ms.min(MAX_RETRY_AFTER_MS);
            let retry_iso = format_iso_utc_ms(now_ms.saturating_add(clamped_ms));
            update_readable_telemetry_state(config_dir, now_ms, |st| {
                st.retry_after_until = Some(retry_iso);
            });
            TelemetryTickResult {
                sent: false,
                day: Some(target_day),
                reason: "retry-after-backoff".to_owned(),
                install_day_hash: Some(install_day_hash),
                new_install: Some(new_install),
            }
        }
        TelemetrySendOutcome::RetryAfter { .. } | TelemetrySendOutcome::Failed { .. } => {
            TelemetryTickResult {
                sent: false,
                day: Some(target_day),
                reason: "send-failed".to_owned(),
                install_day_hash: Some(install_day_hash),
                new_install: Some(new_install),
            }
        }
    }
}
