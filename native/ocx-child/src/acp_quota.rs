#![forbid(unsafe_code)]

//! Periodic 0-turn Antigravity ACP quota collection for Remote Link advertisement.
//!
//! Runs `ocx_acp::usage_antigravity::AntigravityUsageProbe` on a bounded timeout with a
//! TTL cache and opt-out switch (`OCX_CHILD_ACP_QUOTA_REPORT=0`, default ON). The hot relay
//! path only reads the cached snapshot and never blocks on subprocess execution. On daemon
//! shutdown, any in-flight probe is cancelled immediately so its child process group and
//! temporary workspace are cleaned up before `detach` completes.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use ocx_acp::ocx_core_wasm::quota::{
    QuotaBucket, QuotaGroup, QuotaSource, QuotaStatus, UnifiedAccountQuota,
};
use ocx_acp::process::ReapOptions;
use ocx_acp::usage_antigravity::{ANTIGRAVITY_PROVIDER, AntigravityUsageProbe};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

pub const ACP_QUOTA_ADVERT_SCHEMA: &str = "ocx.child.acp_quota/1";

pub const ENV_ACP_QUOTA_REPORT: &str = "OCX_CHILD_ACP_QUOTA_REPORT";
pub const ENV_ACP_BINARY: &str = "OCX_CHILD_ACP_BINARY";
pub const ENV_ACP_QUOTA_TTL_SECS: &str = "OCX_CHILD_ACP_QUOTA_TTL_SECS";
pub const ENV_ACP_QUOTA_TIMEOUT_MS: &str = "OCX_CHILD_ACP_QUOTA_TIMEOUT_MS";

pub const DEFAULT_QUOTA_TTL: Duration = Duration::from_secs(60);
pub const DEFAULT_QUOTA_TIMEOUT: Duration = Duration::from_secs(10);

const MIN_QUOTA_TTL: Duration = Duration::from_secs(5);
const MAX_QUOTA_TTL: Duration = Duration::from_secs(3600);
const MIN_QUOTA_TIMEOUT: Duration = Duration::from_millis(500);
const MAX_QUOTA_TIMEOUT: Duration = Duration::from_secs(30);
const INITIAL_COLLECT_DELAY: Duration = Duration::from_millis(500);
const STOP_JOIN_BUDGET: Duration = Duration::from_millis(800);

const MAX_ADVERT_GROUPS: usize = 8;
const MAX_ADVERT_BUCKETS_PER_GROUP: usize = 8;
const MAX_ADVERT_NAME_CHARS: usize = 80;
const MAX_ADVERT_DETAIL_CHARS: usize = 160;

/// Shared lazy multi-thread Tokio runtime used by `ocx-acp` calls inside synchronous `ocx-child`.
pub(crate) fn shared_runtime() -> Option<&'static tokio::runtime::Runtime> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("ocx-child-acp")
                .enable_all()
                .build()
                .ok()
        })
        .as_ref()
}

/// Configuration for periodic 0-turn Antigravity quota collection.
#[derive(Debug, Clone)]
pub struct AcpQuotaConfig {
    /// Default ON; set `OCX_CHILD_ACP_QUOTA_REPORT=0` (or `false`/`off`/`no`) to opt out.
    pub enabled: bool,
    pub binary: PathBuf,
    pub opencodex_home: PathBuf,
    pub temp_root: Option<PathBuf>,
    pub profile: Option<PathBuf>,
    pub ttl: Duration,
    pub timeout: Duration,
    pub host_env_override: Option<BTreeMap<String, String>>,
}

impl AcpQuotaConfig {
    pub fn new(opencodex_home: PathBuf) -> Self {
        Self {
            enabled: true,
            binary: PathBuf::from("agy"),
            opencodex_home,
            temp_root: None,
            profile: None,
            ttl: DEFAULT_QUOTA_TTL,
            timeout: DEFAULT_QUOTA_TIMEOUT,
            host_env_override: None,
        }
    }

    /// Opt-out parser: enabled by default unless explicitly set to `0`, `false`, `off`, or `no`.
    pub fn enabled_from_env_value(raw: Option<&str>) -> bool {
        let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return true;
        };
        !matches!(
            val.to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        )
    }

    pub fn enabled_from_process_env() -> bool {
        let val = crate::config::var(ENV_ACP_QUOTA_REPORT).ok();
        Self::enabled_from_env_value(val.as_deref())
    }

    pub fn from_env(opencodex_home: PathBuf) -> Self {
        let enabled = Self::enabled_from_process_env();
        let binary = crate::config::var(ENV_ACP_BINARY)
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("agy"));
        let ttl = crate::config::var(ENV_ACP_QUOTA_TTL_SECS)
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .map(Duration::from_secs)
            .map(|d| d.clamp(MIN_QUOTA_TTL, MAX_QUOTA_TTL))
            .unwrap_or(DEFAULT_QUOTA_TTL);
        let timeout = crate::config::var(ENV_ACP_QUOTA_TIMEOUT_MS)
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .map(Duration::from_millis)
            .map(|d| d.clamp(MIN_QUOTA_TIMEOUT, MAX_QUOTA_TIMEOUT))
            .unwrap_or(DEFAULT_QUOTA_TIMEOUT);
        Self {
            enabled,
            binary,
            opencodex_home,
            temp_root: None,
            profile: None,
            ttl,
            timeout,
            host_env_override: None,
        }
    }
}

/// Compact, bounded quota advertisement payload attached to Remote Link preflight frames.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcpQuotaAdvertPayload {
    pub schema: String,
    pub provider: String,
    pub status: QuotaStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<QuotaSource>,
    pub checked_at_ms: u64,
    #[serde(default)]
    pub groups: Vec<QuotaGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

fn sanitize_bounded_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect()
}

impl AcpQuotaAdvertPayload {
    pub fn from_unified(quota: &UnifiedAccountQuota) -> Self {
        let provider = if quota.provider.trim().is_empty() {
            ANTIGRAVITY_PROVIDER.to_owned()
        } else {
            sanitize_bounded_text(quota.provider.trim(), 64)
        };
        let groups = if quota.status == QuotaStatus::Ok {
            quota
                .groups
                .iter()
                .take(MAX_ADVERT_GROUPS)
                .map(|g| QuotaGroup {
                    family: g.family,
                    name: sanitize_bounded_text(&g.name, MAX_ADVERT_NAME_CHARS),
                    informational: g.informational,
                    buckets: g
                        .buckets
                        .iter()
                        .take(MAX_ADVERT_BUCKETS_PER_GROUP)
                        .map(|b| QuotaBucket {
                            id: sanitize_bounded_text(&b.id, MAX_ADVERT_NAME_CHARS),
                            window: b.window,
                            remaining_fraction: if b.remaining_fraction.is_finite() {
                                b.remaining_fraction.clamp(0.0, 1.0)
                            } else {
                                0.0
                            },
                            reset_at_ms: b.reset_at_ms,
                        })
                        .collect(),
                })
                .collect()
        } else {
            Vec::new()
        };
        let detail = quota
            .detail
            .as_deref()
            .map(|d| sanitize_bounded_text(d, MAX_ADVERT_DETAIL_CHARS))
            .filter(|d| !d.is_empty());
        Self {
            schema: ACP_QUOTA_ADVERT_SCHEMA.to_owned(),
            provider,
            status: quota.status,
            source: quota.source,
            checked_at_ms: quota.checked_at_ms,
            groups,
            detail,
        }
    }

    pub fn to_unified(&self) -> UnifiedAccountQuota {
        UnifiedAccountQuota {
            provider: self.provider.clone(),
            status: self.status,
            source: self.source,
            checked_at_ms: self.checked_at_ms,
            groups: self.groups.clone(),
            // The advert has no field for a refusal, and Antigravity, its only source, reports none.
            refused: None,
            detail: self.detail.clone(),
            stale: false,
        }
    }

    pub fn validate(&self) -> bool {
        if self.schema != ACP_QUOTA_ADVERT_SCHEMA
            || self.provider.is_empty()
            || self.provider.chars().count() > 64
            || self.provider.chars().any(char::is_control)
            || self.groups.len() > MAX_ADVERT_GROUPS
            || (self.status != QuotaStatus::Ok && !self.groups.is_empty())
        {
            return false;
        }
        for group in &self.groups {
            if group.name.chars().count() > MAX_ADVERT_NAME_CHARS
                || group.name.chars().any(char::is_control)
                || group.buckets.len() > MAX_ADVERT_BUCKETS_PER_GROUP
            {
                return false;
            }
            for bucket in &group.buckets {
                if bucket.id.is_empty()
                    || bucket.id.chars().count() > MAX_ADVERT_NAME_CHARS
                    || bucket.id.chars().any(char::is_control)
                    || !bucket.remaining_fraction.is_finite()
                    || !(0.0..=1.0).contains(&bucket.remaining_fraction)
                {
                    return false;
                }
            }
        }
        !self.detail.as_deref().is_some_and(|detail| {
            detail.chars().count() > MAX_ADVERT_DETAIL_CHARS || detail.chars().any(char::is_control)
        })
    }
}

#[derive(Debug, Clone)]
struct CachedQuota {
    fetched_at: Instant,
    payload: AcpQuotaAdvertPayload,
}

struct RefreshGuard<'a>(&'a AtomicBool);

impl Drop for RefreshGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

/// TTL-cached, single-flight 0-turn quota collector backed by `ocx_acp::usage_antigravity`.
pub struct AcpQuotaCollector {
    config: AcpQuotaConfig,
    cache: Mutex<Option<CachedQuota>>,
    refreshing: AtomicBool,
}

impl AcpQuotaCollector {
    pub fn new(config: AcpQuotaConfig) -> Self {
        Self {
            config,
            cache: Mutex::new(None),
            refreshing: AtomicBool::new(false),
        }
    }

    pub fn config(&self) -> &AcpQuotaConfig {
        &self.config
    }

    pub fn fresh_payload(&self) -> Option<AcpQuotaAdvertPayload> {
        self.cached_within(self.config.ttl)
    }

    pub fn cached_payload(&self) -> Option<AcpQuotaAdvertPayload> {
        self.cached_within(self.config.ttl.saturating_mul(2))
    }

    fn cached_within(&self, max_age: Duration) -> Option<AcpQuotaAdvertPayload> {
        if !self.config.enabled {
            return None;
        }
        let guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .filter(|entry| entry.fetched_at.elapsed() <= max_age)
            .map(|entry| entry.payload.clone())
    }

    pub fn record_snapshot(&self, payload: AcpQuotaAdvertPayload) {
        if !self.config.enabled || !payload.validate() {
            return;
        }
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(CachedQuota {
            fetched_at: Instant::now(),
            payload,
        });
    }

    pub fn clear_cache(&self) {
        *self.cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// Run one bounded 0-turn usage probe via `ocx_acp::usage_antigravity`.
    pub fn probe_once(&self) -> Option<AcpQuotaAdvertPayload> {
        self.probe_once_cancellable(None)
    }

    /// Run one bounded 0-turn usage probe that aborts immediately when `cancel_rx` becomes true,
    /// dropping `AntigravityUsageProbe::run()` so `ManagedChild` kills its process group and
    /// `WorkspaceGuard` removes its temporary workspace.
    pub fn probe_once_cancellable(
        &self,
        cancel_rx: Option<watch::Receiver<bool>>,
    ) -> Option<AcpQuotaAdvertPayload> {
        if !self.config.enabled {
            self.clear_cache();
            return None;
        }
        if cancel_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
            return None;
        }
        if self
            .refreshing
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return self.cached_payload();
        }
        let _guard = RefreshGuard(&self.refreshing);
        let runtime = shared_runtime()?;
        let mut probe = AntigravityUsageProbe::new(
            self.config.binary.clone(),
            self.config.opencodex_home.clone(),
        );
        probe.temp_root = self.config.temp_root.clone();
        probe.profile = self.config.profile.clone();
        probe.host_env_override = self.config.host_env_override.clone();
        probe.budget = self.config.timeout;
        probe.reap = ReapOptions {
            grace: Duration::from_millis(300),
            timeout: Duration::from_millis(800),
        };
        let unified = runtime.block_on(async move {
            match cancel_rx {
                Some(mut rx) => {
                    tokio::select! {
                        biased;
                        () = wait_cancelled(&mut rx) => None,
                        res = probe.run() => Some(res),
                    }
                }
                None => Some(probe.run().await),
            }
        })?;
        let payload = AcpQuotaAdvertPayload::from_unified(&unified);
        self.record_snapshot(payload.clone());
        Some(payload)
    }

    pub fn get_or_probe(&self) -> Option<AcpQuotaAdvertPayload> {
        if !self.config.enabled {
            return None;
        }
        if let Some(fresh) = self.fresh_payload() {
            return Some(fresh);
        }
        self.probe_once()
    }
}

#[derive(Debug, Clone)]
struct ActiveQuotaEntry {
    fetched_at: Instant,
    max_age: Duration,
    payload: AcpQuotaAdvertPayload,
}

static ACTIVE_QUOTA: Mutex<Option<ActiveQuotaEntry>> = Mutex::new(None);

pub fn publish_active_quota(payload: AcpQuotaAdvertPayload, max_age: Duration) {
    if !payload.validate() {
        return;
    }
    let mut guard = ACTIVE_QUOTA.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(ActiveQuotaEntry {
        fetched_at: Instant::now(),
        max_age,
        payload,
    });
}

pub fn clear_active_quota() {
    *ACTIVE_QUOTA.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

pub fn current_active_quota() -> Option<AcpQuotaAdvertPayload> {
    if !AcpQuotaConfig::enabled_from_process_env() {
        return None;
    }
    let guard = ACTIVE_QUOTA.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .as_ref()
        .filter(|entry| entry.fetched_at.elapsed() <= entry.max_age)
        .map(|entry| entry.payload.clone())
}

pub fn current_preflight_headers(
    fingerprint_hex: &str,
    key_id: &str,
    link_id: &str,
    nonce: &str,
) -> String {
    let Some(payload) = current_active_quota() else {
        return String::new();
    };
    crate::link_ws_advert::format_acp_quota_preflight_headers(
        fingerprint_hex,
        key_id,
        link_id,
        nonce,
        &payload,
    )
    .unwrap_or_default()
}

pub(crate) fn append_preflight(
    out: &mut String,
    creds: &crate::relay::RelayCredentials,
    nonce: &str,
) {
    out.push_str(&current_preflight_headers(
        &creds.token_fingerprint,
        &creds.api_key_id,
        &creds.link_id,
        nonce,
    ));
}

struct DoneSignal(Arc<(Mutex<bool>, Condvar)>);

impl Drop for DoneSignal {
    fn drop(&mut self) {
        let (lock, cv) = &*self.0;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cv.notify_all();
        }
    }
}

/// Background periodic collector handle owned by the running relay daemon.
pub struct BackgroundQuotaCollector {
    stop_flag: Arc<AtomicBool>,
    stop_cv: Arc<(Mutex<bool>, Condvar)>,
    cancel_tx: watch::Sender<bool>,
    done_cv: Arc<(Mutex<bool>, Condvar)>,
    handle: Option<JoinHandle<()>>,
}

impl BackgroundQuotaCollector {
    /// Cancel any in-flight quota probe, clean up its child process group & workspace,
    /// and shut down any local ACP fallback runtimes within `daemon.rs`'s 3 s budget.
    pub fn stop(mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.cancel_tx.send_replace(true);
        if let Ok(mut stopped) = self.stop_cv.0.lock() {
            *stopped = true;
            self.stop_cv.1.notify_all();
        }
        clear_active_quota();
        if let Some(handle) = self.handle.take() {
            let (lock, cv) = &*self.done_cv;
            let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let (guard, _) = cv
                .wait_timeout_while(guard, STOP_JOIN_BUDGET, |done| !*done)
                .unwrap_or_else(|e| e.into_inner());
            let finished = *guard;
            drop(guard);
            if finished || handle.is_finished() {
                let _ = handle.join();
            }
        }
        crate::acp_fallback::shutdown_shared_fallback();
    }
}

fn wait_or_stopped(
    stop_cv: &(Mutex<bool>, Condvar),
    stop_flag: &AtomicBool,
    wait: Duration,
) -> bool {
    if stop_flag.load(Ordering::SeqCst) {
        return true;
    }
    let (lock, cv) = stop_cv;
    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    if *guard || stop_flag.load(Ordering::SeqCst) {
        return true;
    }
    let (guard, _) = cv
        .wait_timeout(guard, wait)
        .unwrap_or_else(|e| e.into_inner());
    *guard || stop_flag.load(Ordering::SeqCst)
}

pub(crate) fn start_collector(opencodex_home: &Path) -> BackgroundQuotaCollector {
    crate::acp_fallback::prepare_shared_fallback();
    start_background_collector(opencodex_home.to_path_buf())
}

/// Start periodic 0-turn Antigravity quota collection for the relay daemon.
/// Spawns no thread when opted out (`OCX_CHILD_ACP_QUOTA_REPORT=0`).
pub fn start_background_collector(opencodex_home: PathBuf) -> BackgroundQuotaCollector {
    let config = AcpQuotaConfig::from_env(opencodex_home);
    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_cv = Arc::new((Mutex::new(false), Condvar::new()));
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let done_cv = Arc::new((Mutex::new(false), Condvar::new()));
    if !config.enabled {
        clear_active_quota();
        if let Ok(mut done) = done_cv.0.lock() {
            *done = true;
        }
        return BackgroundQuotaCollector {
            stop_flag,
            stop_cv,
            cancel_tx,
            done_cv,
            handle: None,
        };
    }
    let ttl = config.ttl;
    let max_age = ttl.saturating_mul(2);
    let collector = AcpQuotaCollector::new(config);
    let flag_clone = Arc::clone(&stop_flag);
    let cv_clone = Arc::clone(&stop_cv);
    let done_clone = Arc::clone(&done_cv);
    let handle = thread::Builder::new()
        .name("ocx-child-acp-quota".to_owned())
        .spawn(move || {
            let _done = DoneSignal(done_clone);
            let mut delay = INITIAL_COLLECT_DELAY;
            loop {
                if wait_or_stopped(&cv_clone, &flag_clone, delay) {
                    return;
                }
                if let Some(payload) = collector.probe_once_cancellable(Some(cancel_rx.clone())) {
                    if flag_clone.load(Ordering::SeqCst) {
                        return;
                    }
                    publish_active_quota(payload, max_age);
                }
                delay = ttl;
            }
        })
        .ok();
    BackgroundQuotaCollector {
        stop_flag,
        stop_cv,
        cancel_tx,
        done_cv,
        handle,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ocx_acp::ocx_core_wasm::quota::{ModelFamily, QuotaWindow};

    fn sample_unified() -> UnifiedAccountQuota {
        UnifiedAccountQuota {
            provider: ANTIGRAVITY_PROVIDER.to_owned(),
            status: QuotaStatus::Ok,
            source: Some(QuotaSource::AgyUsageJson),
            checked_at_ms: 1_796_000_000_000,
            groups: vec![QuotaGroup {
                family: ModelFamily::Gemini,
                name: "Gemini Models".to_owned(),
                informational: false,
                buckets: vec![QuotaBucket {
                    id: "gemini-5h".to_owned(),
                    window: QuotaWindow::FiveHour,
                    remaining_fraction: 0.75,
                    reset_at_ms: Some(1_796_003_600_000),
                }],
            }],
            refused: None,
            detail: None,
            stale: false,
        }
    }

    #[test]
    fn opt_out_defaults_on_and_honors_disable_values() {
        assert!(AcpQuotaConfig::enabled_from_env_value(None));
        assert!(AcpQuotaConfig::enabled_from_env_value(Some("")));
        assert!(AcpQuotaConfig::enabled_from_env_value(Some("1")));
        for off in ["0", "false", "FALSE", "off", "no", " 0 "] {
            assert!(
                !AcpQuotaConfig::enabled_from_env_value(Some(off)),
                "{off:?}"
            );
        }
    }

    #[test]
    fn payload_sanitizes_and_validates_bounds() {
        let mut q = sample_unified();
        q.groups[0].buckets[0].remaining_fraction = 1.5;
        q.detail = Some("ok\r\ninjected".to_owned());
        let advert = AcpQuotaAdvertPayload::from_unified(&q);
        assert!(advert.validate());
        assert_eq!(advert.groups[0].buckets[0].remaining_fraction, 1.0);
        assert_eq!(advert.detail.as_deref(), Some("okinjected"));

        let mut bad = advert.clone();
        bad.schema = "wrong".to_owned();
        assert!(!bad.validate());
    }

    #[test]
    fn opt_out_collector_never_probes_or_returns_cache() {
        let mut cfg = AcpQuotaConfig::new(std::env::temp_dir());
        cfg.enabled = false;
        let collector = AcpQuotaCollector::new(cfg);
        collector.record_snapshot(AcpQuotaAdvertPayload::from_unified(&sample_unified()));
        assert!(collector.cached_payload().is_none());
        assert!(collector.probe_once().is_none());
    }

    #[test]
    fn ttl_cache_returns_recorded_snapshot_without_probing() {
        let mut cfg = AcpQuotaConfig::new(std::env::temp_dir());
        cfg.binary = PathBuf::from("/nonexistent/agy-should-not-run");
        cfg.ttl = Duration::from_secs(60);
        let collector = AcpQuotaCollector::new(cfg);
        let expected = AcpQuotaAdvertPayload::from_unified(&sample_unified());
        collector.record_snapshot(expected.clone());
        assert_eq!(collector.get_or_probe(), Some(expected));
    }
}
