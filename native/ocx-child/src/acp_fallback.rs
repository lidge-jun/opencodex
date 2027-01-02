#![forbid(unsafe_code)]

//! Home-unreachable local Antigravity ACP fallback for `ocx-child`.
//!
//! When Home OpenCodex is temporarily unreachable (`UpstreamError::HomeUnreachable`, e.g.
//! during a Home restart) and local fallback is explicitly enabled for this device
//! (`OCX_CHILD_ACP_LOCAL_FALLBACK=1`), `ocx-child` consults `ocx_acp::account_pool` and
//! routes eligible text-only Antigravity turns locally via `ocx_acp::AcpRuntime`.
//!
//! Never triggers on `RelayAuthFailed`, credential errors, tool-bearing turns, or
//! non-Antigravity models. Tracks active turns so daemon shutdown cancels and reaps every
//! spawned `agy` process tree before `detach` completes.

use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use ocx_acp::SessionOwnerKey;
use ocx_acp::account_pool::{
    DEFAULT_MAX_FAILOVERS, PoolAccount, PoolRequestError, PoolSelectionDecision,
    PoolSelectionRequest, QuotaTarget, SelectionReason, SelectionStrategy, fail_over_after_429,
    select_account,
};
use ocx_acp::policy::PolicySignals;
use ocx_acp::protocol::AcpFailureCode;
use ocx_acp::session::AcpRuntime;
use ocx_acp::types::{AcpClientConfig, AcpError, TurnOutcome, TurnRequest};
use ocx_acp::usage_types::{ModelFamily, UnifiedAccountQuota};
use tokio::sync::watch;

use crate::OCX_PROTOCOL_COMPAT_VERSION;
pub use crate::acp_fallback_wire::{
    ACP_FALLBACK_ACCOUNT_HEADER, ACP_FALLBACK_HEADER, EligibilityError, FallbackEndpoint,
    ParsedFallbackTurn, eligible_antigravity_model, parse_fallback_request,
    write_fallback_http_response,
};
use crate::acp_quota::{ENV_ACP_BINARY, current_active_quota, shared_runtime};
use crate::http_wire::{CALLER_CREDENTIAL_HEADERS, HttpRequestHead, write_json_response};
use crate::platform::now_epoch_ms;
use crate::relay::UpstreamError;
use crate::state::ChildPaths;

pub const ENV_ACP_LOCAL_FALLBACK: &str = "OCX_CHILD_ACP_LOCAL_FALLBACK";
pub const ENV_ACP_ACCOUNTS: &str = "OCX_CHILD_ACP_ACCOUNTS";
pub const ENV_ACP_POOL_STRATEGY: &str = "OCX_CHILD_ACP_POOL_STRATEGY";
pub const ENV_ACP_PINNED_ACCOUNT: &str = "OCX_CHILD_ACP_PINNED_ACCOUNT";
pub const ENV_ACP_FALLBACK_TIMEOUT_SECS: &str = "OCX_CHILD_ACP_FALLBACK_TIMEOUT_SECS";

pub const DEFAULT_LOCAL_ACCOUNT_ID: &str = "local-default";
pub const DEFAULT_FALLBACK_TIMEOUT: Duration = Duration::from_secs(120);
pub const DEFAULT_COOLDOWN_DURATION: Duration = Duration::from_secs(60);

const MIN_FALLBACK_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_FALLBACK_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_CONFIGURED_ACCOUNTS: usize = 16;
// Bounded cancel/kill/reap grace so active fallback turns finish cleaning up inside
// `daemon.rs`'s 3 s shutdown window.
const FALLBACK_CANCEL_GRACE: Duration = Duration::from_millis(400);
const FALLBACK_KILL_GRACE: Duration = Duration::from_millis(400);
const FALLBACK_REAP_TIMEOUT: Duration = Duration::from_millis(800);
const FALLBACK_HARD_CANCEL_GRACE: Duration = Duration::from_millis(1400);
const SHUTDOWN_DRAIN_BUDGET: Duration = Duration::from_millis(2000);

/// One local Antigravity account slot eligible for pool selection.
#[derive(Debug, Clone)]
pub struct AcpFallbackAccount {
    pub id: String,
    pub binary: PathBuf,
    pub quota: Option<UnifiedAccountQuota>,
    pub cooldown_until_ms: Option<u64>,
}

impl AcpFallbackAccount {
    pub fn new(id: impl Into<String>, binary: impl Into<PathBuf>) -> Self {
        Self {
            id: id.into(),
            binary: binary.into(),
            quota: None,
            cooldown_until_ms: None,
        }
    }
}

/// Configuration for Home-unreachable local ACP fallback.
#[derive(Debug, Clone)]
pub struct AcpFallbackConfig {
    /// Opt-in per device (`OCX_CHILD_ACP_LOCAL_FALLBACK=1`). Default `false`.
    pub enabled: bool,
    pub opencodex_home: PathBuf,
    pub temp_root: Option<PathBuf>,
    pub accounts: Vec<AcpFallbackAccount>,
    pub strategy: SelectionStrategy,
    pub pinned_account_id: Option<String>,
    pub max_failovers: u32,
    pub turn_timeout: Duration,
    pub cooldown_duration: Duration,
    pub restrict_to_local_interactive: bool,
    pub host_env_override: Option<BTreeMap<String, String>>,
}

impl AcpFallbackConfig {
    pub fn disabled(opencodex_home: PathBuf) -> Self {
        Self {
            enabled: false,
            opencodex_home,
            temp_root: None,
            accounts: vec![AcpFallbackAccount::new(DEFAULT_LOCAL_ACCOUNT_ID, "agy")],
            strategy: SelectionStrategy::StickyCache,
            pinned_account_id: None,
            max_failovers: DEFAULT_MAX_FAILOVERS,
            turn_timeout: DEFAULT_FALLBACK_TIMEOUT,
            cooldown_duration: DEFAULT_COOLDOWN_DURATION,
            restrict_to_local_interactive: false,
            host_env_override: None,
        }
    }

    pub fn enabled_from_env_value(raw: Option<&str>) -> bool {
        let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        matches!(
            val.to_ascii_lowercase().as_str(),
            "1" | "true" | "on" | "yes"
        )
    }

    pub fn enabled_from_process_env() -> bool {
        let val = crate::config::var(ENV_ACP_LOCAL_FALLBACK).ok();
        Self::enabled_from_env_value(val.as_deref())
    }

    pub fn strategy_from_env_value(raw: Option<&str>) -> SelectionStrategy {
        match raw
            .map(str::trim)
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "round_robin" | "round-robin" => SelectionStrategy::RoundRobin,
            "least_used" | "least-used" => SelectionStrategy::LeastUsed,
            "pinned" => SelectionStrategy::Pinned,
            _ => SelectionStrategy::StickyCache,
        }
    }

    pub fn from_env(opencodex_home: PathBuf) -> Self {
        let enabled = Self::enabled_from_process_env();
        let default_binary = crate::config::var(ENV_ACP_BINARY)
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("agy"));
        let accounts = parse_accounts_env(
            crate::config::var(ENV_ACP_ACCOUNTS).ok().as_deref(),
            &default_binary,
        );
        let strategy = Self::strategy_from_env_value(
            crate::config::var(ENV_ACP_POOL_STRATEGY).ok().as_deref(),
        );
        let pinned_account_id = crate::config::var(ENV_ACP_PINNED_ACCOUNT)
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let turn_timeout = crate::config::var(ENV_ACP_FALLBACK_TIMEOUT_SECS)
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .map(Duration::from_secs)
            .map(|d| d.clamp(MIN_FALLBACK_TIMEOUT, MAX_FALLBACK_TIMEOUT))
            .unwrap_or(DEFAULT_FALLBACK_TIMEOUT);
        Self {
            enabled,
            opencodex_home,
            temp_root: None,
            accounts,
            strategy,
            pinned_account_id,
            max_failovers: DEFAULT_MAX_FAILOVERS,
            turn_timeout,
            cooldown_duration: DEFAULT_COOLDOWN_DURATION,
            restrict_to_local_interactive: false,
            host_env_override: None,
        }
    }
}

fn is_valid_account_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'@'))
}

fn parse_accounts_env(raw: Option<&str>, default_binary: &Path) -> Vec<AcpFallbackAccount> {
    let mut out = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    if let Some(list) = raw {
        for part in list.split(',').take(MAX_CONFIGURED_ACCOUNTS) {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (id, bin) = match trimmed.split_once('=') {
                Some((id, path)) if !id.trim().is_empty() && !path.trim().is_empty() => {
                    (id.trim(), PathBuf::from(path.trim()))
                }
                _ => (trimmed, default_binary.to_path_buf()),
            };
            if is_valid_account_id(id) && seen.insert(id.to_owned()) {
                out.push(AcpFallbackAccount::new(id, bin));
            }
        }
    }
    if out.is_empty() {
        out.push(AcpFallbackAccount::new(
            DEFAULT_LOCAL_ACCOUNT_ID,
            default_binary,
        ));
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FallbackDeclineReason {
    Disabled,
    ShuttingDown,
    Ineligible(EligibilityError),
    NoUsableAccount {
        reason: SelectionReason,
        retry_at_ms: Option<u64>,
    },
    PolicyRefused {
        status: u16,
        code: &'static str,
        message: &'static str,
    },
    RuntimeUnavailable,
    TurnFailed {
        status: u16,
        code: &'static str,
    },
}

#[derive(Debug)]
pub enum FallbackDecision {
    Executed {
        account_id: String,
        selection_reason: SelectionReason,
        endpoint: FallbackEndpoint,
        stream: bool,
        include_usage: bool,
        requested_model: String,
        outcome: Box<TurnOutcome>,
    },
    Declined(FallbackDeclineReason),
}

struct FallbackPoolState {
    accounts: Vec<AcpFallbackAccount>,
    sticky_account_id: Option<String>,
    last_account_id: Option<String>,
}

struct ActiveTurnGuard<'a>(&'a (Mutex<usize>, Condvar));

impl Drop for ActiveTurnGuard<'_> {
    fn drop(&mut self) {
        let (lock, cv) = self.0;
        let mut count = lock.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_sub(1);
        if *count == 0 {
            cv.notify_all();
        }
    }
}

/// Stateful local ACP fallback router backed by `ocx_acp::account_pool` and `ocx_acp::AcpRuntime`.
pub struct AcpFallbackRouter {
    config: AcpFallbackConfig,
    pool_state: Mutex<FallbackPoolState>,
    runtimes: Mutex<BTreeMap<String, Arc<AcpRuntime>>>,
    shutting_down: AtomicBool,
    shutdown_tx: watch::Sender<bool>,
    active_turns: (Mutex<usize>, Condvar),
}

impl AcpFallbackRouter {
    pub fn new(config: AcpFallbackConfig) -> Self {
        let (shutdown_tx, _) = watch::channel(false);
        let accounts = config.accounts.clone();
        Self {
            config,
            pool_state: Mutex::new(FallbackPoolState {
                accounts,
                sticky_account_id: None,
                last_account_id: None,
            }),
            runtimes: Mutex::new(BTreeMap::new()),
            shutting_down: AtomicBool::new(false),
            shutdown_tx,
            active_turns: (Mutex::new(0), Condvar::new()),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.config.enabled && !self.shutting_down.load(Ordering::SeqCst)
    }

    /// Update the quota snapshot for one account in the local fallback pool.
    pub fn update_account_quota(&self, account_id: &str, quota: UnifiedAccountQuota) {
        let mut state = self.pool_state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(account) = state.accounts.iter_mut().find(|a| a.id == account_id) {
            account.quota = Some(quota);
        }
    }

    fn admit_active_turn(&self) -> Option<ActiveTurnGuard<'_>> {
        let (lock, _) = &self.active_turns;
        let mut count = lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.shutting_down.load(Ordering::SeqCst) {
            return None;
        }
        *count += 1;
        Some(ActiveTurnGuard(&self.active_turns))
    }

    fn build_pool_request(
        &self,
        state: &mut FallbackPoolState,
        bare_model: &str,
        now_ms: u64,
        attempted_account_ids: Vec<String>,
    ) -> PoolSelectionRequest {
        if let Some(active) = current_active_quota()
            && let Some(default_acct) = state
                .accounts
                .iter_mut()
                .find(|a| a.id == DEFAULT_LOCAL_ACCOUNT_ID)
        {
            let should_update = default_acct
                .quota
                .as_ref()
                .is_none_or(|existing| active.checked_at_ms >= existing.checked_at_ms);
            if should_update {
                default_acct.quota = Some(active.to_unified());
            }
        }
        let accounts = state
            .accounts
            .iter()
            .map(|a| PoolAccount {
                id: a.id.clone(),
                quota: a.quota.clone(),
                cooldown_until_ms: a.cooldown_until_ms,
            })
            .collect();
        PoolSelectionRequest {
            strategy: self.config.strategy,
            now_ms,
            target: QuotaTarget {
                family: ModelFamily::classify(bare_model),
                window: None,
            },
            accounts,
            sticky_account_id: state.sticky_account_id.clone(),
            last_account_id: state.last_account_id.clone(),
            pinned_account_id: self.config.pinned_account_id.clone(),
            attempted_account_ids,
            max_failovers: self.config.max_failovers,
        }
    }

    pub fn select_account_for_model(
        &self,
        bare_model: &str,
        now_ms: u64,
        attempted: &[String],
    ) -> Result<PoolSelectionDecision, PoolRequestError> {
        let mut state = self.pool_state.lock().unwrap_or_else(|e| e.into_inner());
        let req = self.build_pool_request(&mut state, bare_model, now_ms, attempted.to_vec());
        select_account(&req)
    }

    pub fn record_429_and_failover(
        &self,
        bare_model: &str,
        failed_account_id: &str,
        now_ms: u64,
        attempted: &mut Vec<String>,
    ) -> Result<PoolSelectionDecision, PoolRequestError> {
        let mut state = self.pool_state.lock().unwrap_or_else(|e| e.into_inner());
        let mut req = self.build_pool_request(&mut state, bare_model, now_ms, attempted.clone());
        let cooldown_ms =
            u64::try_from(self.config.cooldown_duration.as_millis()).unwrap_or(60_000);
        let decision = fail_over_after_429(
            &mut req,
            failed_account_id,
            now_ms.saturating_add(cooldown_ms),
        )?;
        for updated in &req.accounts {
            if let Some(acct) = state.accounts.iter_mut().find(|a| a.id == updated.id) {
                acct.cooldown_until_ms = updated.cooldown_until_ms;
            }
        }
        *attempted = req.attempted_account_ids;
        Ok(decision)
    }

    fn runtime_for_account(&self, account_id: &str) -> Option<Arc<AcpRuntime>> {
        let mut runtimes = self.runtimes.lock().unwrap_or_else(|e| e.into_inner());
        if self.shutting_down.load(Ordering::SeqCst) {
            return None;
        }
        if let Some(rt) = runtimes.get(account_id) {
            return Some(Arc::clone(rt));
        }
        let binary = {
            let state = self.pool_state.lock().unwrap_or_else(|e| e.into_inner());
            state
                .accounts
                .iter()
                .find(|a| a.id == account_id)?
                .binary
                .clone()
        };
        let mut cfg = AcpClientConfig::new(binary, self.config.opencodex_home.clone());
        cfg.temp_root = self.config.temp_root.clone();
        cfg.client_version = OCX_PROTOCOL_COMPAT_VERSION.to_owned();
        cfg.restrict_to_local_interactive = self.config.restrict_to_local_interactive;
        cfg.host_env_override = self.config.host_env_override.clone();
        cfg.turn_timeout = self.config.turn_timeout;
        cfg.cancel_grace = FALLBACK_CANCEL_GRACE;
        cfg.kill_grace = FALLBACK_KILL_GRACE;
        cfg.reap_timeout = FALLBACK_REAP_TIMEOUT;
        let rt = Arc::new(AcpRuntime::new(cfg));
        runtimes.insert(account_id.to_owned(), Arc::clone(&rt));
        Some(rt)
    }

    fn record_success(&self, account_id: &str) {
        let mut state = self.pool_state.lock().unwrap_or_else(|e| e.into_inner());
        state.sticky_account_id = Some(account_id.to_owned());
        state.last_account_id = Some(account_id.to_owned());
    }

    /// Evaluate eligibility, consult `ocx_acp::account_pool`, and execute an eligible turn locally.
    pub fn try_execute_http_turn(&self, req: &HttpRequestHead, body: &[u8]) -> FallbackDecision {
        self.execute_for_owner(req, body, None)
    }

    fn execute_for_owner(
        &self,
        req: &HttpRequestHead,
        body: &[u8],
        owner: Option<SessionOwnerKey>,
    ) -> FallbackDecision {
        if !self.config.enabled {
            return FallbackDecision::Declined(FallbackDeclineReason::Disabled);
        }
        let Some(_active_turn) = self.admit_active_turn() else {
            return FallbackDecision::Declined(FallbackDeclineReason::ShuttingDown);
        };
        let parsed = match parse_fallback_request(&req.method, &req.path, body) {
            Ok(p) => p,
            Err(err) => return FallbackDecision::Declined(FallbackDeclineReason::Ineligible(err)),
        };
        if parsed.requires_persistent_home(req) {
            return FallbackDecision::Declined(FallbackDeclineReason::Ineligible(
                EligibilityError::UnsupportedOption,
            ));
        }
        let Some(rt) = shared_runtime() else {
            return FallbackDecision::Declined(FallbackDeclineReason::RuntimeUnavailable);
        };

        let policy = build_policy_signals(req, parsed.raw_body.clone());
        let mut attempted: Vec<String> = Vec::new();
        let mut decision =
            match self.select_account_for_model(&parsed.bare_model, now_epoch_ms(), &attempted) {
                Ok(d) => d,
                Err(_) => {
                    return FallbackDecision::Declined(FallbackDeclineReason::NoUsableAccount {
                        reason: SelectionReason::NoUsableAccount,
                        retry_at_ms: None,
                    });
                }
            };

        loop {
            if self.shutting_down.load(Ordering::SeqCst) {
                return FallbackDecision::Declined(FallbackDeclineReason::ShuttingDown);
            }
            let Some(account_id) = decision.account_id.clone() else {
                return FallbackDecision::Declined(FallbackDeclineReason::NoUsableAccount {
                    reason: decision.reason,
                    retry_at_ms: decision.retry_at_ms,
                });
            };
            let Some(acp_runtime) = self.runtime_for_account(&account_id) else {
                return FallbackDecision::Declined(FallbackDeclineReason::RuntimeUnavailable);
            };
            let turn_req = TurnRequest {
                model: parsed.bare_model.clone(),
                reasoning_effort: parsed.reasoning_effort.clone(),
                system_prompt: parsed.system_prompt.clone(),
                messages: parsed.messages.clone(),
                policy: policy.clone(),
                session_owner: owner.clone(),
            };
            let cancel_rx = self.shutdown_tx.subscribe();
            let mut abort_rx = self.shutdown_tx.subscribe();
            let mut emitted = false;
            let on_event = |event: &ocx_acp::TurnEvent| {
                emitted |= !matches!(event, ocx_acp::TurnEvent::Heartbeat);
            };
            let turn_res = rt.block_on(async move {
                let hard_abort = async move {
                    let _ = abort_rx.wait_for(|cancelled| *cancelled).await;
                    tokio::time::sleep(FALLBACK_HARD_CANCEL_GRACE).await;
                };
                tokio::select! {
                    res = acp_runtime.run_turn(turn_req, Some(cancel_rx), on_event) => res,
                    () = hard_abort => Err(AcpError::Cancelled { child_pid: None }),
                }
            });
            match turn_res {
                Ok(outcome) => {
                    self.record_success(&account_id);
                    return FallbackDecision::Executed {
                        account_id,
                        selection_reason: decision.reason,
                        endpoint: parsed.endpoint,
                        stream: parsed.stream,
                        include_usage: parsed.include_usage,
                        requested_model: parsed.requested_model,
                        outcome: Box::new(outcome),
                    };
                }
                Err(AcpError::PolicyRefusal(refusal)) => {
                    return FallbackDecision::Declined(FallbackDeclineReason::PolicyRefused {
                        status: refusal.status,
                        code: refusal.code,
                        message: refusal.message,
                    });
                }
                Err(AcpError::Failure {
                    code:
                        code @ (AcpFailureCode::QuotaExhausted
                        | AcpFailureCode::LoginRequired
                        | AcpFailureCode::TurnLimit
                        | AcpFailureCode::Unavailable
                        | AcpFailureCode::HarnessFailed),
                    status,
                    replay_unsafe,
                    ..
                }) => {
                    // Use bounded cooldown failover (including on LoginRequired) so the turn moves
                    // to another account immediately while still recovering once the user signs in.
                    let now = now_epoch_ms();
                    match self.record_429_and_failover(
                        &parsed.bare_model,
                        &account_id,
                        now,
                        &mut attempted,
                    ) {
                        Ok(next) if !replay_unsafe && !emitted && next.account_id.is_some() => {
                            decision = next
                        }
                        _ => {
                            return FallbackDecision::Declined(FallbackDeclineReason::TurnFailed {
                                status,
                                code: code.as_str(),
                            });
                        }
                    }
                }
                Err(other) => {
                    return FallbackDecision::Declined(FallbackDeclineReason::TurnFailed {
                        status: other.status(),
                        code: other.code(),
                    });
                }
            }
        }
    }

    /// Cancel all in-flight fallback turns, wait for their child process trees to be reaped
    /// within the daemon shutdown budget, and shut down any cached runtimes.
    pub fn shutdown(&self) {
        let started = std::time::Instant::now();
        let (lock, cv) = &self.active_turns;
        {
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            self.shutting_down.store(true, Ordering::SeqCst);
            self.shutdown_tx.send_replace(true);
        }
        let runtimes = {
            let mut guard = self.runtimes.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        if !runtimes.is_empty()
            && let Some(rt) = shared_runtime()
        {
            rt.block_on(async move {
                let mut retiring = tokio::task::JoinSet::new();
                for runtime in runtimes.into_values() {
                    retiring.spawn(async move { runtime.shutdown().await });
                }
                retiring.join_all().await;
            });
        }
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let remaining = SHUTDOWN_DRAIN_BUDGET.saturating_sub(started.elapsed());
        let _ = cv.wait_timeout_while(guard, remaining, |count| *count > 0);
    }
}

fn build_policy_signals(req: &HttpRequestHead, body: serde_json::Value) -> PolicySignals {
    let safe_headers = req.headers.iter().filter_map(|(k, v)| {
        let lower = k.to_ascii_lowercase();
        if CALLER_CREDENTIAL_HEADERS.contains(&lower.as_str()) {
            None
        } else {
            Some((lower, v.clone()))
        }
    });
    PolicySignals::local_interactive()
        .with_headers(safe_headers)
        .with_body(body)
}

enum SharedFallbackSlot {
    Uninitialized,
    Active(PathBuf, Arc<AcpFallbackRouter>),
    ShutDown,
}

static SHARED_FALLBACK: Mutex<SharedFallbackSlot> = Mutex::new(SharedFallbackSlot::Uninitialized);

pub(crate) fn prepare_shared_fallback() {
    let mut guard = SHARED_FALLBACK.lock().unwrap_or_else(|e| e.into_inner());
    if matches!(*guard, SharedFallbackSlot::ShutDown) {
        *guard = SharedFallbackSlot::Uninitialized;
    }
}

fn shared_router_for(opencodex_home: &Path) -> Option<Arc<AcpFallbackRouter>> {
    if !AcpFallbackConfig::enabled_from_process_env() {
        return None;
    }
    let mut guard = SHARED_FALLBACK.lock().unwrap_or_else(|e| e.into_inner());
    match &*guard {
        SharedFallbackSlot::ShutDown => return None,
        SharedFallbackSlot::Active(home, router) if home == opencodex_home => {
            return Some(Arc::clone(router));
        }
        _ => {}
    }
    let router = Arc::new(AcpFallbackRouter::new(AcpFallbackConfig::from_env(
        opencodex_home.to_path_buf(),
    )));
    *guard = SharedFallbackSlot::Active(opencodex_home.to_path_buf(), Arc::clone(&router));
    Some(router)
}

// The relay authenticates itself upstream. Only proof of the same link on the
// incoming request permits this caller to check out a retained process.
pub(crate) fn verified_owner(
    req: &HttpRequestHead,
    sanitized: &[(String, String)],
    creds: &crate::relay::RelayCredentials,
) -> Option<SessionOwnerKey> {
    use crate::relay_auth::{is_valid_key_id, is_valid_link_id};
    if !is_valid_key_id(&creds.api_key_id) || !is_valid_link_id(&creds.link_id) {
        return None;
    }
    let mut credentials = req.headers.iter().filter(|(name, _)| {
        CALLER_CREDENTIAL_HEADERS
            .iter()
            .any(|key| name.eq_ignore_ascii_case(key))
    });
    let (name, value) = credentials.next()?;
    if credentials.next().is_some() {
        return None;
    }
    let candidate = match name.to_ascii_lowercase().as_str() {
        "authorization" => {
            let (scheme, value) = value.split_once(' ')?;
            if !scheme.eq_ignore_ascii_case("bearer") {
                return None;
            }
            value
        }
        "x-opencodex-api-key" | "x-api-key" | "api-key" => value,
        _ => return None,
    };
    if candidate.is_empty()
        || !crate::platform::constant_time_eq(candidate.as_bytes(), creds.raw_token.as_slice())
    {
        return None;
    }
    let mut headers = sanitized.iter().filter(|(key, _)| {
        matches!(
            key.as_str(),
            "thread-id"
                | "session-id"
                | "session_id"
                | "x-session-id"
                | "x-conversation-id"
                | "x-claude-code-session-id"
                | "x-opencode-session"
        )
    });
    let (_, thread) = headers.next()?;
    if headers.next().is_some()
        || thread.len() > 256
        || thread.chars().any(char::is_control)
        || thread.contains(',')
    {
        return None;
    }
    let scope =
        serde_json::to_string(&("child-link", &creds.link_id, &creds.api_key_id, &req.path))
            .ok()?;
    SessionOwnerKey::http(&scope, Some(thread))
}

/// Relay hook called when `open_authenticated_upstream` fails.
///
/// Only handles `UpstreamError::HomeUnreachable`; returns `Ok(false)` for `RelayAuthFailed`,
/// disabled fallback, shutting-down daemon, or ineligible requests.
pub(crate) fn try_err<W: Write>(
    err: &UpstreamError,
    writer: &mut W,
    req: &HttpRequestHead,
    body: &[u8],
    paths: &ChildPaths,
    owner: Option<SessionOwnerKey>,
) -> io::Result<bool> {
    if !matches!(err, UpstreamError::HomeUnreachable(_)) {
        return Ok(false);
    }
    let Some(router) = shared_router_for(&paths.opencodex_home) else {
        return Ok(false);
    };
    match router.execute_for_owner(req, body, owner) {
        FallbackDecision::Executed {
            account_id,
            endpoint,
            stream,
            include_usage,
            requested_model,
            outcome,
            ..
        } => {
            write_fallback_http_response(
                writer,
                endpoint,
                stream,
                include_usage,
                &requested_model,
                &account_id,
                &outcome,
            )?;
            Ok(true)
        }
        FallbackDecision::Declined(FallbackDeclineReason::PolicyRefused {
            status,
            code,
            message,
        }) => {
            let body = serde_json::to_vec(&serde_json::json!({
                "error": {
                    "message": message,
                    "type": "permission_error",
                    "code": code,
                }
            }))
            .unwrap_or_default();
            write_json_response(writer, status, "Forbidden", &[], &body)?;
            Ok(true)
        }
        FallbackDecision::Declined(_) => Ok(false),
    }
}

/// Cancel and shut down any initialized shared fallback runtimes on daemon exit, and block new ones.
pub fn shutdown_shared_fallback() {
    let existing = {
        let mut guard = SHARED_FALLBACK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::mem::replace(&mut *guard, SharedFallbackSlot::ShutDown);
        match prev {
            SharedFallbackSlot::Active(_, router) => Some(router),
            SharedFallbackSlot::Uninitialized | SharedFallbackSlot::ShutDown => None,
        }
    };
    if let Some(router) = existing {
        router.shutdown();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    fn request() -> HttpRequestHead {
        HttpRequestHead {
            method: "POST".into(),
            path: "/v1/responses".into(),
            target: "/v1/responses".into(),
            query: String::new(),
            headers: vec![("session-id".into(), "thread".into())],
        }
    }

    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn fallback() -> (Fixture, AcpFallbackRouter) {
        let root = std::env::temp_dir().join(format!(
            "ocx-acp-local-{}",
            crate::platform::random_hex(12).unwrap()
        ));
        fs::create_dir(&root).unwrap();
        let mut cfg = AcpFallbackConfig::disabled(root.join("home"));
        cfg.enabled = true;
        cfg.accounts.clear();
        cfg.temp_root = Some(root.clone());
        cfg.host_env_override = Some(BTreeMap::new());
        cfg.turn_timeout = Duration::from_secs(5);
        for name in ["primary", "secondary"] {
            let path = root.join(name);
            fs::write(&path,r#"#!/bin/sh
if [ "$1" = --version ]; then echo 2.0.0; exit 0; fi
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | /usr/bin/sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) echo "{\"id\":$id,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{\"sessionCapabilities\":{\"resume\":{}}}}}" ;;
    *'"method":"session/new"'*) printf '{"id":%s,"result":{"sessionId":"one","configOptions":[{"id":"model","type":"select","currentValue":"gemini-4-argon","options":[{"value":"gemini-4-argon","name":"Gemini"}]}]}}\n' "$id" ;;
    *'"method":"session/prompt"'*)
      case "$0:$line" in
        */primary:*charged*) printf '{"id":%s,"result":{"stopReason":"max_turn_requests","usage":{"inputTokens":25}}}\n' "$id" ;;
        *:*stubborn*) trap '' TERM
           echo '{"method":"session/update","params":{"sessionId":"one","update":{"sessionUpdate":"agent_message_chunk","content":"ready"}}}'
           printf '{"id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
           exec /bin/sleep 60 ;;
        */primary:*partial*)
           echo '{"method":"session/update","params":{"sessionId":"one","update":{"sessionUpdate":"agent_message_chunk","content":"a partial."}}}'
           printf '{"id":%s,"error":{"code":429,"message":"quota exceeded"}}\n' "$id" ;;
        */primary:*quota*) printf '{"id":%s,"error":{"code":-32603,"message":"RESOURCE_EXHAUSTED"}}\n' "$id" ;;
        *) echo '{"method":"session/update","params":{"sessionId":"one","update":{"sessionUpdate":"agent_message_chunk","content":"ready"}}}'
           printf '{"id":%s,"result":{"stopReason":"end_turn"}}\n' "$id" ;;
      esac ;;
  esac
done
"#).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            cfg.accounts.push(AcpFallbackAccount::new(name, path));
        }
        (Fixture(root), AcpFallbackRouter::new(cfg))
    }

    #[test]
    fn quota_rpc_cools_the_selected_account_and_uses_a_different_one() {
        let (_root, router) = fallback();
        let body = br#"{"model":"gemini-4-argon","input":"quota"}"#;
        let decision = router.try_execute_http_turn(&request(), body);
        router.shutdown();
        assert!(
            matches!(decision,FallbackDecision::Executed{ref account_id, ref outcome,..} if account_id=="secondary" && outcome.text=="ready"),
            "{decision:?}"
        );
        assert!(
            router.pool_state.lock().unwrap().accounts[0]
                .cooldown_until_ms
                .is_some()
        );
    }

    #[test]
    fn buffered_output_vetoes_replay_even_before_the_first_callback() {
        let (_root, router) = fallback();
        let decision = router.try_execute_http_turn(
            &request(),
            br#"{"model":"gemini-4-argon","input":"partial"}"#,
        );
        router.shutdown();
        assert!(matches!(
            decision,
            FallbackDecision::Declined(FallbackDeclineReason::TurnFailed { status: 429, .. })
        ));
        assert!(
            router.pool_state.lock().unwrap().accounts[0]
                .cooldown_until_ms
                .is_some()
        );
    }

    #[test]
    fn only_verified_callers_reuse_the_same_link_and_thread() {
        let (_root, router) = fallback();
        let mut req = request();
        let mut creds = crate::relay::RelayCredentials {
            link_id: "lnk_1234567890abcdef".into(),
            api_key_id: "key-a".into(),
            raw_token: crate::platform::SecretBytes::new(b"fixture".to_vec()),
            token_fingerprint: String::new(),
        };
        let owner = |req: &HttpRequestHead, creds: &crate::relay::RelayCredentials| {
            let headers =
                crate::http_wire::validate_and_sanitize_request_headers(&req.headers).unwrap();
            verified_owner(req, &headers.sanitized, creds)
        };
        assert!(owner(&req, &creds).is_none());
        req.headers
            .push(("Authorization".into(), "Bearer wrong".into()));
        assert!(owner(&req, &creds).is_none());
        req.headers[1].1 = "Bearer fixture".into();
        let key = owner(&req, &creds).unwrap();
        req.headers.push(("thread-id".into(), "other".into()));
        assert!(owner(&req, &creds).is_none());
        req.headers.pop();
        req.headers[0].1 = "other".into();
        assert_ne!(owner(&req, &creds), Some(key.clone()));
        req.headers[0].1 = "thread".into();
        creds.api_key_id = "key-b".into();
        assert_ne!(owner(&req, &creds), Some(key.clone()));
        creds.api_key_id = "key-a".into();
        let first = br#"{"model":"gemini-4-argon","input":"hello"}"#;
        let next=br#"{"model":"gemini-4-argon","input":[{"role":"user","content":"hello"},{"role":"assistant","content":"ready"},{"role":"user","content":"again"}]}"#;
        let run = |body: &[u8]| match router.execute_for_owner(&req, body, owner(&req, &creds)) {
            FallbackDecision::Executed { outcome, .. } => outcome,
            _ => panic!("expected fallback"),
        };
        let a = run(first);
        let b = run(next);
        router.shutdown();
        assert!(b.reused_live_process);
        assert_eq!(a.child_pid, b.child_pid);
        assert!(!ocx_acp::is_pid_alive(a.child_pid));
    }

    #[test]
    fn terminal_usage_alone_prevents_a_second_charge() {
        let (_root, router) = fallback();
        let result = router.try_execute_http_turn(
            &request(),
            br#"{"model":"gemini-4-argon","input":"charged"}"#,
        );
        let attempts = router.runtimes.lock().unwrap().len();
        router.shutdown();
        assert_eq!(attempts, 1);
        assert!(matches!(
            result,
            FallbackDecision::Declined(FallbackDeclineReason::TurnFailed {
                code: "agy_acp_turn_limit",
                ..
            })
        ));
    }

    #[test]
    fn shutdown_reaps_retained_processes_within_one_drain_budget() {
        let (_root, router) = fallback();
        let mut kept = vec![];
        for i in 0..8 {
            let owner = SessionOwnerKey::http("caller", Some(&format!("thread-{i}")));
            let result = router.execute_for_owner(
                &request(),
                br#"{"model":"gemini-4-argon","input":"stubborn"}"#,
                owner,
            );
            let FallbackDecision::Executed { outcome, .. } = result else {
                panic!("no fallback")
            };
            kept.push(outcome);
        }
        let start = std::time::Instant::now();
        router.shutdown();
        let elapsed = start.elapsed();
        for turn in kept {
            assert_eq!(turn.cleanup_status, ocx_acp::CleanupStatus::RetainedInPool);
            assert!(!ocx_acp::is_pid_alive(turn.child_pid));
            assert!(!turn.workspace_dir.exists());
        }
        assert!(elapsed < SHUTDOWN_DRAIN_BUDGET, "{elapsed:?}");
    }
}
