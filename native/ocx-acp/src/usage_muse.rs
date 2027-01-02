//! Muse account quota, read through the official `muse serve` host.
//!
//! The probe opens a host without shell, writes or a session log and asks `usage/read`. No session
//! starts and no model is called. The host reports only what it has seen itself, and a new host
//! may not have seen anything yet. Reading the model catalog makes it contact the provider,
//! so the probe does that once before it gives up.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::{Value, json};

use crate::contracts::ids::ProviderInstanceId;
use crate::usage_cli::{
    CliLaunch, CliProbeSettings, JsonLines, ProbeFailure, account_quota, converse,
};
use crate::usage_wire::{epoch_ms, quota_groups};
use goat2_usage::muse::usage::parse_subscription_usage;
use goat2_usage::usage::ProviderUsageSnapshot;
use ocx_core_wasm::quota::{ModelFamily, QuotaGroup, QuotaSource, UnifiedAccountQuota};

pub const MUSE_PROVIDER: &str = "muse";

const CLI_NAME: &str = "Muse CLI";
/// The only envelope version this client speaks.
const MSP_SCHEMA_VERSION: u64 = 1;
/// Where Muse keeps its files when the user moved them. A profile replaces all of them.
const DATA_ENV_KEYS: [&str; 4] = [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
];

#[derive(Debug, Clone)]
pub struct MuseUsageProbe {
    /// A profile is a home directory, because Muse has no setting for its own directory.
    pub settings: CliProbeSettings,
}

impl MuseUsageProbe {
    pub fn new(binary: impl Into<PathBuf>, opencodex_home: impl Into<PathBuf>) -> Self {
        Self {
            settings: CliProbeSettings::new(binary, opencodex_home),
        }
    }

    /// Check the account once. Every failure is a status with a fixed detail text.
    pub async fn run(&self) -> UnifiedAccountQuota {
        let launch = CliLaunch {
            name: CLI_NAME,
            args: [
                "serve",
                "--disable-shell",
                "--disable-write",
                "--no-session-log",
            ]
            .map(str::to_string)
            .to_vec(),
            inherit: &DATA_ENV_KEYS,
            adjust: adjust_env,
        };
        let outcome = converse(&self.settings, launch, ask).await;
        let observed_at_ms = outcome.as_ref().ok().map(|usage| usage.observed_at_ms);
        let mut quota = account_quota(
            MUSE_PROVIDER,
            QuotaSource::MuseUsageRead,
            outcome.map(|usage| usage.groups),
        );
        // The numbers are as old as the observation, and never newer than this check.
        if let Some(observed) = observed_at_ms {
            quota.checked_at_ms = quota.checked_at_ms.min(observed);
        }
        quota
    }
}

fn adjust_env(env: &mut BTreeMap<String, String>, profile: Option<&str>) {
    env.insert("MUSE_NO_AUTO_UPDATE".to_string(), "1".to_string());
    if let Some(dir) = profile {
        for key in DATA_ENV_KEYS.iter().chain(&["APPDATA", "LOCALAPPDATA"]) {
            env.remove(*key);
        }
        for key in ["HOME", "USERPROFILE"] {
            env.insert(key.to_string(), dir.to_string());
        }
    }
}

async fn ask(cli: &mut JsonLines) -> Result<MuseUsage, ProbeFailure> {
    let client = json!({
        "clientInfo": {
            "name": "opencodex",
            "title": "OpenCodex",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "capabilities": { "requestedCapabilities": [] },
    });
    let host = cli
        .request(1, "initialize", Some(client))
        .await?
        .map_err(|_| ProbeFailure::error("the Muse host refused the connection"))?;
    if host.pointer("/schema/version").and_then(Value::as_u64) != Some(MSP_SCHEMA_VERSION) {
        return Err(ProbeFailure::unavailable(
            "this Muse CLI speaks an unsupported protocol version",
        ));
    }
    cli.send(&json!({ "jsonrpc": "2.0", "method": "initialized" }))
        .await?;

    if let Some(usage) = read_usage(cli, 2).await? {
        return Ok(usage);
    }
    // Only its side effect matters, so an error here is the same as no news.
    let _ = cli.request(3, "model/list", Some(json!({}))).await?;
    read_usage(cli, 4).await?.ok_or_else(|| {
        ProbeFailure::unavailable("the Muse CLI has not seen this account's usage yet")
    })
}

/// `None` when the host has no observation for the signed-in account.
async fn read_usage(cli: &mut JsonLines, id: u64) -> Result<Option<MuseUsage>, ProbeFailure> {
    let answer = cli
        .request(id, "usage/read", None)
        .await?
        .map_err(|_| ProbeFailure::unavailable("this Muse CLI does not answer usage requests"))?;
    match answer.get("usage") {
        None | Some(Value::Null) => Ok(None),
        Some(usage) => parse_muse_usage(usage)
            .map(Some)
            .ok_or_else(|| ProbeFailure::error("the Muse CLI returned no usage answer")),
    }
}

/// The subscription limits a Muse host has seen.
#[derive(Debug, Clone, PartialEq)]
pub struct MuseUsage {
    /// When the host saw them.
    pub observed_at_ms: u64,
    pub groups: Vec<QuotaGroup>,
}

/// Read the `usage` member of a `usage/read` result, or the params of a `usage/changed`
/// notification. `None` when any part of it is missing.
pub fn parse_muse_usage(usage: &Value) -> Option<MuseUsage> {
    let snapshot = parse_subscription_usage(usage, MUSE_PROVIDER)?;
    let snapshot: ProviderUsageSnapshot<ProviderInstanceId> =
        serde_json::from_value(snapshot).ok()?;
    Some(MuseUsage {
        observed_at_ms: epoch_ms(&snapshot.checked_at)?,
        groups: quota_groups(ModelFamily::Muse, &snapshot.windows, |_| {
            ("Muse subscription", false)
        }),
    })
}
