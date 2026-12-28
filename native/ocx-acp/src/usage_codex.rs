//! Codex account quota, read through the official `codex app-server`.
//!
//! The probe asks `account/read` for the kind of sign-in and `account/rateLimits/read` for the
//! limits. No thread is started, and no token leaves the CLI. [CodexRateLimits] can then follow the
//! `account/rateLimits/updated` notifications.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::contracts::ids::ProviderInstanceId;
use crate::contracts::usage::ProviderUsageWindow;
use crate::engine_codex::usage::{
    AccountUsage, RateLimitSnapshot, RateLimitWindow, RateLimitsRead, read_has_main_limit,
};
use crate::usage_cli::{
    CliLaunch, CliProbeSettings, JsonLines, ProbeFailure, account_quota, converse,
};
use crate::usage_types::{
    AccountRefusal, ModelFamily, QuotaGroup, QuotaSource, UnifiedAccountQuota,
};
use crate::usage_wire::{now_ms, quota_groups, reset_ms};

pub const CODEX_PROVIDER: &str = "codex";
/// The id of the workspace credit limit beside the plan windows.
const CREDIT_LIMIT: &str = "individual";

const CLI_NAME: &str = "Codex CLI";
const PROFILE_ENV: &str = "CODEX_HOME";

#[derive(Debug, Clone)]
pub struct CodexUsageProbe {
    /// A profile is a Codex home directory (`CODEX_HOME`).
    pub settings: CliProbeSettings,
}

impl CodexUsageProbe {
    pub fn new(binary: impl Into<PathBuf>, opencodex_home: impl Into<PathBuf>) -> Self {
        Self {
            settings: CliProbeSettings::new(binary, opencodex_home),
        }
    }

    /// Check the account once. Every failure is a status with a fixed detail text.
    pub async fn run(&self) -> UnifiedAccountQuota {
        let launch = CliLaunch {
            name: CLI_NAME,
            // The user's default provider can be a proxy, which has no ChatGPT limits.
            args: ["-c", "model_provider=\"openai\"", "app-server"]
                .map(str::to_string)
                .to_vec(),
            inherit: &[PROFILE_ENV],
            adjust: adjust_env,
        };
        let outcome = converse(&self.settings, launch, ask).await;
        let refused = outcome.as_ref().ok().and_then(CodexRateLimits::refusal);
        UnifiedAccountQuota {
            refused,
            ..account_quota(
                CODEX_PROVIDER,
                QuotaSource::CodexRateLimits,
                outcome.map(|limits| limits.groups()),
            )
        }
    }
}

fn adjust_env(env: &mut BTreeMap<String, String>, profile: Option<&str>) {
    // OpenCodex can have replaced the `codex` command with its own wrapper. This keeps the wrapper
    // from handing the proxy's access token to Codex and from starting the proxy.
    env.insert("OCX_SHIM_BYPASS".to_string(), "1".to_string());
    if let Some(dir) = profile {
        env.insert(PROFILE_ENV.to_string(), dir.to_string());
    }
}

async fn ask(cli: &mut JsonLines) -> Result<CodexRateLimits, ProbeFailure> {
    let client = json!({
        "clientInfo": {
            "name": "opencodex",
            "title": "OpenCodex",
            "version": env!("CARGO_PKG_VERSION"),
        }
    });
    cli.request(1, "initialize", Some(client))
        .await?
        .map_err(|_| ProbeFailure::error("the Codex app server refused the connection"))?;
    cli.send(&json!({ "jsonrpc": "2.0", "method": "initialized" }))
        .await?;

    let account = cli
        .request(2, "account/read", Some(json!({})))
        .await?
        .map_err(|_| ProbeFailure::error("the Codex account could not be read"))?;
    match account.pointer("/account/type").and_then(Value::as_str) {
        Some("chatgpt") => {}
        Some(_) => return Err(no_plan()),
        None if account.get("requiresOpenaiAuth").and_then(Value::as_bool) == Some(true) => {
            return Err(ProbeFailure::needs_login(
                "the Codex account is not signed in",
            ));
        }
        None => return Err(no_plan()),
    }

    let limits = cli
        .request(3, "account/rateLimits/read", None)
        .await?
        .map_err(|_| ProbeFailure::unavailable("Codex could not read the account limits"))?;
    let limits = CodexRateLimits::from_read(&limits, now_ms())
        .ok_or_else(|| ProbeFailure::error("Codex returned no usage answer"))?;
    if limits.groups().is_empty() && limits.refusal().is_none() {
        return Err(ProbeFailure::unavailable(
            "Codex reported no limits for this account",
        ));
    }
    Ok(limits)
}

/// An API key or a cloud backend can still serve requests, so the account stays usable.
fn no_plan() -> ProbeFailure {
    ProbeFailure::unavailable("this Codex sign-in is not a ChatGPT plan, so it has no plan limits")
}

/// The known rate limits of one Codex account. The engine module merges them, and this type adds
/// what account selection needs: whether Codex refuses the account, and until when.
#[derive(Debug, Default)]
pub struct CodexRateLimits {
    usage: AccountUsage,
    windows: Vec<ProviderUsageWindow>,
    /// Only the end of the refusal or a new read lifts it, because an update can leave the reason
    /// out without meaning a recovery.
    refused: Option<AccountRefusal>,
}

impl CodexRateLimits {
    /// Read the result of `account/rateLimits/read` that arrived at `observed_at_ms`. `None` when
    /// it is not such a result.
    pub fn from_read(result: &Value, observed_at_ms: u64) -> Option<Self> {
        ["/rateLimitsByLimitId/codex", "/rateLimits"]
            .iter()
            .find(|limits| result.pointer(limits).is_some_and(Value::is_object))?;
        let read: RateLimitsRead = serde_json::from_value(result.clone()).ok()?;
        let by_id = read.rate_limits_by_limit_id.as_ref();
        let main = by_id
            .and_then(|limits| limits.get("codex"))
            .or(read.rate_limits.as_ref())?;
        // Codex's word on the plan counts more than a reached limit.
        let open = read
            .ordinary_usage_allowed
            .unwrap_or(!(read_has_main_limit(&read) && is_reached(main)));
        let mut limits = Self::default();
        limits.usage.on_read(limits.usage.generation(), read);
        limits.observe(observed_at_ms);
        if !open {
            limits.refuse(observed_at_ms);
        }
        Some(limits)
    }

    /// Apply the params of an `account/rateLimits/updated` notification that arrived at
    /// `observed_at_ms`. Returns whether it was about the main allowance and could be read.
    pub fn apply_update(&mut self, params: &Value, observed_at_ms: u64) -> bool {
        let limits = params.get("rateLimits").filter(|limits| limits.is_object());
        let Some(mut update) =
            limits.and_then(|limits| RateLimitSnapshot::deserialize(limits).ok())
        else {
            return false;
        };
        if !is_main(&update) {
            return false;
        }
        // Codex's schema says that `null` in a rolling update can mean "not known" and then does
        // not clear the plan, or the reset and the length of a window.
        update.plan_type = update.plan_type.filter(Option::is_some);
        for (id, window) in [
            ("primary", &mut update.primary),
            ("secondary", &mut update.secondary),
        ] {
            let known = self.windows.iter().find(|known| known.id == id);
            if let (Some(Some(window)), Some(known)) = (window, known) {
                complete(window, known, observed_at_ms);
            }
        }
        let refused = is_reached(&update);
        self.usage.on_update(update);
        self.observe(observed_at_ms);
        if refused {
            self.refuse(observed_at_ms);
        }
        true
    }

    /// The last refusal of the account, which may have ended since.
    pub fn refusal(&self) -> Option<AccountRefusal> {
        self.refused
    }

    /// The limits as quota groups. Empty when Codex reported none.
    pub fn groups(&self) -> Vec<QuotaGroup> {
        // Spent credits do not close an account whose plan windows remain.
        let has_plan = self.windows.iter().any(|window| window.id != CREDIT_LIMIT);
        quota_groups(ModelFamily::ClaudeGpt, &self.windows, |window| {
            if window.id == CREDIT_LIMIT {
                ("Codex credit limit", has_plan)
            } else {
                ("Codex plan", false)
            }
        })
    }

    fn observe(&mut self, now_ms: u64) {
        let instance = ProviderInstanceId::new(CODEX_PROVIDER);
        let now_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
        // Nothing comes back when nothing changed.
        if let Some(snapshot) = self.usage.changed(&instance, now_ms) {
            self.windows = snapshot.windows;
        }
    }

    /// Note a refusal, which lasts until the fullest plan window resets.
    fn refuse(&mut self, observed_at_ms: u64) {
        let plan = self.windows.iter().filter(|w| w.id != CREDIT_LIMIT);
        let fullest = plan.max_by(|a, b| {
            let by_use = a.used_percent.total_cmp(&b.used_percent);
            by_use.then_with(|| reset_ms(a).cmp(&reset_ms(b)))
        });
        self.refused = Some(AccountRefusal {
            // A reset before the refusal did not reopen the account.
            until_ms: fullest
                .and_then(reset_ms)
                .filter(|reset| *reset > observed_at_ms),
        });
    }
}

/// Keep what a newer window leaves open. A reset that has passed belongs to the window before it.
fn complete(window: &mut RateLimitWindow, known: &ProviderUsageWindow, observed_at_ms: u64) {
    let seconds = reset_ms(known)
        .filter(|reset| *reset > observed_at_ms)
        .and_then(|reset| i64::try_from(reset / 1000).ok());
    window.resets_at = window.resets_at.or(seconds);
    let mins = known.window_duration_mins;
    let mins = mins.and_then(|mins| i64::try_from(mins).ok());
    window.window_duration_mins = window.window_duration_mins.or(mins);
}

/// An absent or empty id is the main allowance too.
fn is_main(limits: &RateLimitSnapshot) -> bool {
    match &limits.limit_id {
        Some(Some(id)) => id.is_empty() || id == "codex",
        _ => true,
    }
}

fn is_reached(limits: &RateLimitSnapshot) -> bool {
    matches!(limits.rate_limit_reached_type, Some(Some(_)))
}
