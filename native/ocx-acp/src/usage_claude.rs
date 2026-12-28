//! Claude account quota, read through the Claude Code CLI's own control protocol.
//!
//! The probe starts `claude` without a prompt, tools, settings files or MCP servers and sends two
//! control requests, `initialize` and `get_usage`. No model turn runs and no token leaves the CLI.
//! [ClaudeRateLimits] can then follow the `rate_limit_event` frames of running turns.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::{Value, json};

use crate::contracts::ids::ProviderInstanceId;
use crate::contracts::usage::ProviderUsageWindow;
use crate::engine_api::time::rfc3339_ms;
use crate::engine_claude::usage::{
    ClaudeScopedLimitNames, ClaudeUsageProbeOutcome, claude_rate_limit_event_to_window,
    claude_usage_response_to_outcome, merge_usage_window,
};
use crate::usage_cli::{
    CliLaunch, CliProbeSettings, JsonLines, ProbeFailure, account_quota, converse,
};
use crate::usage_types::{ModelFamily, QuotaGroup, QuotaSource, UnifiedAccountQuota};
use crate::usage_wire::{now_ms, quota_groups, reset_ms};

pub const CLAUDE_PROVIDER: &str = "claude";

const CLI_NAME: &str = "Claude Code CLI";
const PROFILE_ENV: &str = "CLAUDE_CONFIG_DIR";

/// Keep the CLI quiet. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is left out on purpose: the CLI
/// counts the usage request among that traffic and then answers without limits.
const QUIET_ENV: [&str; 5] = [
    "DISABLE_AUTOUPDATER",
    "DISABLE_TELEMETRY",
    "DISABLE_ERROR_REPORTING",
    "DISABLE_INSTALLATION_CHECKS",
    "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL",
];

#[derive(Debug, Clone)]
pub struct ClaudeUsageProbe {
    /// A profile is a Claude configuration directory (`CLAUDE_CONFIG_DIR`).
    pub settings: CliProbeSettings,
}

impl ClaudeUsageProbe {
    pub fn new(binary: impl Into<PathBuf>, opencodex_home: impl Into<PathBuf>) -> Self {
        Self {
            settings: CliProbeSettings::new(binary, opencodex_home),
        }
    }

    /// Check the account once. Every failure is a status with a fixed detail text.
    pub async fn run(&self) -> UnifiedAccountQuota {
        let launch = CliLaunch {
            name: CLI_NAME,
            args: usage_args(),
            inherit: &[PROFILE_ENV],
            adjust: adjust_env,
        };
        let outcome = converse(&self.settings, launch, ask).await;
        account_quota(CLAUDE_PROVIDER, QuotaSource::ClaudeGetUsage, outcome)
    }
}

fn usage_args() -> Vec<String> {
    [
        "-p",
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--tools",
        "",
        "--setting-sources",
        "",
        "--settings",
        "{\"disableAllHooks\":true}",
    ]
    .map(str::to_string)
    .to_vec()
}

fn adjust_env(env: &mut BTreeMap<String, String>, profile: Option<&str>) {
    for key in QUIET_ENV {
        env.insert(key.to_string(), "1".to_string());
    }
    if let Some(dir) = profile {
        env.insert(PROFILE_ENV.to_string(), dir.to_string());
    }
}

async fn ask(cli: &mut JsonLines) -> Result<Vec<QuotaGroup>, ProbeFailure> {
    let session = control(cli, "ocx_init", json!({ "subtype": "initialize" }))
        .await?
        .ok_or_else(|| ProbeFailure::error("the Claude Code CLI refused to start a session"))?;
    let usage = control(
        cli,
        "ocx_usage",
        json!({ "subtype": "get_usage", "skip_behaviors": true }),
    )
    .await?
    .ok_or_else(|| {
        ProbeFailure::unavailable("this Claude Code CLI does not answer usage requests")
    })?;
    let limits = ClaudeRateLimits::from_answer(&usage, now_ms()).map_err(|err| match err {
        ClaudeUsageError::NoPlan if is_signed_out(&session) => {
            ProbeFailure::needs_login("the Claude account is not signed in")
        }
        // An API key or a cloud backend can still serve requests, so the account stays usable.
        ClaudeUsageError::NoPlan => ProbeFailure::unavailable(
            "this Claude sign-in is not a subscription, so it has no plan limits",
        ),
        ClaudeUsageError::NoLimits => {
            ProbeFailure::unavailable("the Claude Code CLI could not read the plan limits")
        }
        ClaudeUsageError::NotUsage => {
            ProbeFailure::error("the Claude Code CLI returned no usage answer")
        }
    })?;
    Ok(limits.groups())
}

/// Why a `get_usage` answer holds no limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaudeUsageError {
    /// Not a `get_usage` answer.
    NotUsage,
    /// The CLI states that this sign-in has no plan limits.
    NoPlan,
    /// The plan has limits, but the CLI could not read them now.
    NoLimits,
}

/// The known limits of one Claude account.
#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeRateLimits {
    windows: Vec<ProviderUsageWindow>,
    names: ClaudeScopedLimitNames,
    answered_at_ms: u64,
    /// When each limit was last named by a frame. Turns run side by side, so a frame about one
    /// limit says nothing about the age of another.
    observed_at_ms: BTreeMap<String, u64>,
}

impl ClaudeRateLimits {
    /// Read the payload of a successful `get_usage` control response that arrived at
    /// `answered_at_ms`.
    pub fn from_answer(answer: &Value, answered_at_ms: u64) -> Result<Self, ClaudeUsageError> {
        let available = answer.get("rate_limits_available");
        if !available.is_some_and(Value::is_boolean) {
            return Err(ClaudeUsageError::NotUsage);
        }
        let at = rfc3339_ms(i64::try_from(answered_at_ms).unwrap_or(0));
        let instance = ProviderInstanceId::new(CLAUDE_PROVIDER);
        let ClaudeUsageProbeOutcome::Snapshot { snapshot, names } =
            claude_usage_response_to_outcome(instance, &with_precise_shares(answer), at)
        else {
            return Err(ClaudeUsageError::NoPlan);
        };
        if !snapshot.windows.iter().any(is_plan_limit) {
            return Err(ClaudeUsageError::NoLimits);
        }
        Ok(Self {
            windows: snapshot.windows,
            names,
            answered_at_ms,
            observed_at_ms: BTreeMap::new(),
        })
    }

    /// Apply a frame that arrived at `observed_at_ms`. Returns whether it named a limit and is not
    /// older than what is known about that limit.
    pub fn apply(&mut self, frame: &Value, observed_at_ms: u64) -> bool {
        if frame.get("type").and_then(Value::as_str) != Some("rate_limit_event") {
            return false;
        }
        let mut info = frame.get("rate_limit_info").cloned().unwrap_or_default();
        // A refused request proves that the limit is used up, even without a number.
        if info.get("status").and_then(Value::as_str) == Some("rejected") {
            info["utilization"] = json!(1.0);
        }
        let Some(mut update) = claude_rate_limit_event_to_window(&info, &self.names) else {
            return false;
        };
        let known_at_ms = self.observed_at_ms.get(&update.id);
        if observed_at_ms < known_at_ms.copied().unwrap_or(self.answered_at_ms) {
            return false;
        }
        self.observed_at_ms
            .insert(update.id.clone(), observed_at_ms);
        // A reset that has passed belongs to the window before this one. Keeping it would make a
        // used-up limit count as full.
        let known = self.windows.iter_mut().find(|known| known.id == update.id);
        for window in known.into_iter().chain([&mut update]) {
            if reset_ms(window).is_some_and(|reset| reset <= observed_at_ms) {
                window.resets_at = None;
            }
        }
        merge_usage_window(&mut self.windows, update);
        true
    }

    /// The limits as quota groups. Only the plan limits decide whether the account can be used.
    pub fn groups(&self) -> Vec<QuotaGroup> {
        quota_groups(
            ModelFamily::ClaudeGpt,
            &self.windows,
            |window| match window.id.as_str() {
                _ if is_plan_limit(window) => ("Claude plan", false),
                "monthly_spend" => ("Claude extra usage", true),
                _ => ("Claude model limits", true),
            },
        )
    }
}

/// The CLI also states the used share before rounding. A rounded 100 percent would exclude an
/// account that still has something left.
fn with_precise_shares(answer: &Value) -> Value {
    fn refine(limit: &mut Value) {
        let precise = limit.get("utilization_precise").cloned();
        if let Some(precise) = precise.filter(Value::is_number) {
            limit["utilization"] = precise;
        }
    }
    let mut answer = answer.clone();
    if let Some(limits) = answer.get_mut("rate_limits").and_then(Value::as_object_mut) {
        for limit in limits.values_mut() {
            match limit {
                Value::Array(scoped) => scoped.iter_mut().for_each(refine),
                limit => refine(limit),
            }
        }
    }
    answer
}

fn is_plan_limit(window: &ProviderUsageWindow) -> bool {
    ["five_hour", "seven_day"].contains(&window.id.as_str())
}

/// Send one control request. `None` when the CLI answers with an error.
async fn control(
    cli: &mut JsonLines,
    id: &str,
    request: Value,
) -> Result<Option<Value>, ProbeFailure> {
    cli.send(&json!({ "type": "control_request", "request_id": id, "request": request }))
        .await?;
    cli.wait_for(|mut frame| {
        if frame.get("type").and_then(Value::as_str) != Some("control_response") {
            return None;
        }
        let response = frame.get_mut("response")?;
        if response.get("request_id").and_then(Value::as_str) != Some(id) {
            return None;
        }
        let success = response.get("subtype").and_then(Value::as_str) == Some("success");
        Some(success.then(|| {
            response
                .get_mut("response")
                .map(Value::take)
                .unwrap_or_default()
        }))
    })
    .await
}

/// The session names its token source `none` when there is no sign-in at all.
fn is_signed_out(session: &Value) -> bool {
    let account = session.get("account").unwrap_or(&Value::Null);
    let field = |key: &str| account.get(key).and_then(Value::as_str);
    let first_party = field("apiProvider").is_none_or(|provider| provider == "firstParty");
    let key = field("apiKeySource").is_some_and(|source| source != "none");
    field("tokenSource") == Some("none") && first_party && !key
}
