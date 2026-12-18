use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::sync::Notify;

use crate::config::HostConfig;

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

impl UsageTotals {
    pub fn from_counts(input: u64, output: u64, total: Option<u64>) -> Self {
        let total_tokens = total.unwrap_or_else(|| input.saturating_add(output));
        Self {
            input_tokens: input,
            output_tokens: output,
            total_tokens,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptLog {
    pub ordinal: usize,
    pub provider: String,
    pub model: String,
    pub adapter: String,
    pub status: u16,
    pub duration_ms: u64,
    pub send_count: u32,
    pub usage_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageTotals>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    pub stream_aborted: bool,
    pub error_code: Option<String>,
    #[serde(skip_serializing)]
    pub settled: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendSummary {
    pub sends: u64,
    pub settled: u64,
    pub unresolved: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLogEntry {
    pub request_id: String,
    pub logical_request_id: String,
    pub timestamp: String,
    pub provider: String,
    pub model: String,
    pub requested_model: String,
    pub status: u16,
    pub terminal_status: Option<String>,
    pub close_reason: String,
    pub error_code: Option<String>,
    pub terminal_source: Option<String>,
    pub usage_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageTotals>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    pub attempts: Vec<AttemptLog>,
    pub spend: SpendSummary,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub requests: u64,
    pub attempt_count: u64,
    pub sends: u64,
    pub settled_sends: u64,
    pub unresolved_sends: u64,
    pub measured_requests: u64,
    pub reported_requests: u64,
    pub unreported_requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

pub struct HostState {
    pub config: HostConfig,
    pub home_dir: PathBuf,
    pub admin_token: String,
    pub bound_port: AtomicUsize,
    pub draining: AtomicBool,
    active_turns: AtomicUsize,
    drain_notify: Notify,
    next_request_seq: AtomicU64,
    logs: Mutex<Vec<RequestLogEntry>>,
    usage_file_lock: Mutex<()>,
}

impl HostState {
    pub fn new(config: HostConfig, home_dir: PathBuf, admin_token: String, port: u16) -> Arc<Self> {
        Arc::new(Self {
            config,
            home_dir,
            admin_token,
            bound_port: AtomicUsize::new(port as usize),
            draining: AtomicBool::new(false),
            active_turns: AtomicUsize::new(0),
            drain_notify: Notify::new(),
            next_request_seq: AtomicU64::new(1),
            logs: Mutex::new(Vec::new()),
            usage_file_lock: Mutex::new(()),
        })
    }

    pub fn port(&self) -> u16 {
        self.bound_port.load(Ordering::Acquire) as u16
    }

    pub fn set_port(&self, port: u16) {
        self.bound_port.store(port as usize, Ordering::Release);
    }

    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::Acquire)
    }

    pub fn start_draining(&self) {
        self.draining.store(true, Ordering::Release);
        if self.active_turn_count() == 0 {
            self.drain_notify.notify_waiters();
        }
    }

    pub fn active_turn_count(&self) -> usize {
        self.active_turns.load(Ordering::Acquire)
    }

    pub fn enter_turn(self: &Arc<Self>) -> ActiveTurnGuard {
        self.active_turns.fetch_add(1, Ordering::AcqRel);
        ActiveTurnGuard {
            state: Arc::clone(self),
        }
    }

    pub async fn wait_until_drained(&self) {
        loop {
            let notified = self.drain_notify.notified();
            if self.active_turn_count() == 0 {
                return;
            }
            notified.await;
        }
    }

    pub fn next_request_id(&self) -> String {
        let seq = self.next_request_seq.fetch_add(1, Ordering::Relaxed);
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        format!("req_{}_{}_{}", std::process::id(), millis, seq)
    }

    pub fn record_request(&self, entry: RequestLogEntry) {
        let json_line = serde_json::to_string(&entry).ok();
        {
            let mut guard = self.logs.lock().unwrap_or_else(|e| e.into_inner());
            guard.push(entry);
        }
        if let Some(line) = json_line {
            let _lock = self
                .usage_file_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if fs::create_dir_all(&self.home_dir).is_ok() {
                let path = self.home_dir.join("usage.jsonl");
                if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
                    let _ = writeln!(file, "{line}");
                }
            }
        }
    }

    pub fn snapshot_logs(&self) -> Vec<RequestLogEntry> {
        let guard = self.logs.lock().unwrap_or_else(|e| e.into_inner());
        guard.clone()
    }

    pub fn summarize_usage(&self) -> UsageSummary {
        let guard = self.logs.lock().unwrap_or_else(|e| e.into_inner());
        let mut summary = UsageSummary::default();
        for entry in guard.iter() {
            summary.requests = summary.requests.saturating_add(1);
            summary.attempt_count = summary
                .attempt_count
                .saturating_add(entry.attempts.len() as u64);
            summary.sends = summary.sends.saturating_add(entry.spend.sends);
            summary.settled_sends = summary.settled_sends.saturating_add(entry.spend.settled);
            summary.unresolved_sends = summary
                .unresolved_sends
                .saturating_add(entry.spend.unresolved);
            if entry.usage_status == "reported" {
                summary.reported_requests = summary.reported_requests.saturating_add(1);
                summary.measured_requests = summary.measured_requests.saturating_add(1);
                if let Some(usage) = &entry.usage {
                    summary.input_tokens = summary
                        .input_tokens
                        .saturating_add(usage.input_tokens);
                    summary.output_tokens = summary
                        .output_tokens
                        .saturating_add(usage.output_tokens);
                    summary.total_tokens = summary
                        .total_tokens
                        .saturating_add(usage.total_tokens);
                }
            } else {
                summary.unreported_requests = summary.unreported_requests.saturating_add(1);
            }
        }
        summary
    }
}

pub struct ActiveTurnGuard {
    state: Arc<HostState>,
}

impl Drop for ActiveTurnGuard {
    fn drop(&mut self) {
        let prev = self.state.active_turns.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 {
            self.state.drain_notify.notify_waiters();
        }
    }
}

pub fn compute_spend(attempts: &[AttemptLog]) -> SpendSummary {
    let mut sends = 0u64;
    let mut settled = 0u64;
    let mut unresolved = 0u64;
    for attempt in attempts {
        let count = attempt.send_count as u64;
        sends = sends.saturating_add(count);
        if attempt.settled || attempt.status >= 100 {
            settled = settled.saturating_add(count);
        } else {
            unresolved = unresolved.saturating_add(count);
        }
    }
    SpendSummary {
        sends,
        settled,
        unresolved,
    }
}

pub fn now_iso8601_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Howard Hinnant's civil-from-days algorithm (UTC Gregorian calendar).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::{civil_from_days, now_iso8601_utc};

    #[test]
    fn formats_iso8601_utc_cleanly() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_000), (2024, 10, 4));
        let ts = now_iso8601_utc();
        assert!(ts.ends_with('Z'));
        assert_eq!(ts.len(), 24);
    }
}
