use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde::Deserialize;

use crate::config::HostConfig;
use crate::errors::HostError;
use crate::telemetry::scheduler::{
    should_spawn_env_opt_out_refresh_timer, should_spawn_telemetry_timer,
};
use crate::telemetry::state::{TelemetryEnv, read_telemetry_config_from_disk};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundTaskActivation {
    AlwaysOn,
    OptIn,
    Conditional,
}

impl BackgroundTaskActivation {
    pub const fn expected_trigger(self) -> &'static str {
        match self {
            Self::AlwaysOn => "always-on",
            Self::OptIn => "opt-in",
            Self::Conditional => "conditional",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundJobDisposition {
    RustTask {
        task_name: &'static str,
        activation: BackgroundTaskActivation,
    },
    UnportedBlocker {
        blocker_id: &'static str,
        reason: &'static str,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackgroundJobAuditEntry {
    pub name: &'static str,
    pub phase: &'static str,
    pub owner_task: &'static str,
    pub trigger: &'static str,
    pub disposition: BackgroundJobDisposition,
}

/// Authoritative Rust disposition for every job in `contracts/background-jobs.json`.
pub const BACKGROUND_JOB_AUDIT: &[BackgroundJobAuditEntry] = &[
    BackgroundJobAuditEntry {
        name: "memory-watchdog",
        phase: "13",
        owner_task: "P13-09",
        trigger: "always-on",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "memory-watchdog",
            reason: "Memory watchdog timer is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "state-store-sweeper",
        phase: "13",
        owner_task: "P13-09",
        trigger: "always-on",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "state-store-sweeper",
            reason: "State store sweeper timer is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "usage-index-maintenance",
        phase: "13",
        owner_task: "P13-36",
        trigger: "always-on",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "usage-index-maintenance",
            reason: "Usage filter index maintenance loop is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "request-history-maintenance",
        phase: "13",
        owner_task: "P13-36",
        trigger: "always-on",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "request-history-maintenance",
            reason: "Request history maintenance hook is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "storage-cleanup-scheduler",
        phase: "13",
        owner_task: "P13-36",
        trigger: "opt-in",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "storage-cleanup",
            reason: "Archived session cleanup scheduler is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "quota-reset-poller",
        phase: "15",
        owner_task: "P15-15",
        trigger: "opt-in",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "quota-reset-notify",
            reason: "Quota reset notification poller is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "quota-reset-activation",
        phase: "15",
        owner_task: "P15-15",
        trigger: "opt-in",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "quota-reset-notify",
            reason: "Quota reset delivery sink activation is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "catalog-auto-refresh",
        phase: "16",
        owner_task: "P16-19",
        trigger: "default-on",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "catalog-auto-refresh",
            reason: "Periodic provider catalog refresh is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "codex-update-record-cleanup",
        phase: "13",
        owner_task: "P13-39",
        trigger: "one-shot-delayed",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "codex-update-cleanup",
            reason: "Delayed Codex CLI update record cleanup is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "telemetry-scheduler",
        phase: "16",
        owner_task: "P16-23",
        trigger: "opt-in",
        disposition: BackgroundJobDisposition::RustTask {
            task_name: "ocx_host::telemetry::scheduler::run_telemetry_tick",
            activation: BackgroundTaskActivation::OptIn,
        },
    },
    BackgroundJobAuditEntry {
        name: "telemetry-env-opt-out-refresh",
        phase: "16",
        owner_task: "P16-23",
        trigger: "conditional",
        disposition: BackgroundJobDisposition::RustTask {
            task_name: "ocx_host::telemetry::scheduler::refresh_telemetry_env_opt_out",
            activation: BackgroundTaskActivation::Conditional,
        },
    },
    BackgroundJobAuditEntry {
        name: "telemetry-profile-scheduler",
        phase: "16",
        owner_task: "P16-23",
        trigger: "opt-in",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "telemetry-profile",
            reason: "Public telemetry profile sync scheduler is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "usage-ledger-compaction",
        phase: "13",
        owner_task: "P13-36",
        trigger: "opt-in",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "usage-ledger-compaction",
            reason: "Background usage ledger compaction is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "codex-low-quota-protection",
        phase: "15",
        owner_task: "P15-15",
        trigger: "per-lease",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "codex-low-quota",
            reason: "Codex low-quota protection listener is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
    BackgroundJobAuditEntry {
        name: "api-key-cooldown-persistence",
        phase: "15",
        owner_task: "P15-07",
        trigger: "per-lease",
        disposition: BackgroundJobDisposition::UnportedBlocker {
            blocker_id: "api-key-cooldown",
            reason: "API-key cooldown file persistence is not ported to ocx-host; remains on TypeScript engine.",
        },
    },
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundJobsLedger {
    schema_version: u32,
    jobs: Vec<BackgroundJobLedgerEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundJobLedgerEntry {
    name: String,
    phase: String,
    owner_task: String,
    trigger: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackgroundAuditReport {
    pub ledger_job_count: usize,
    pub rust_task_count: usize,
    pub unported_blocker_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MinimalHostZeroWorkAudit {
    pub optional_timers_spawned: usize,
    pub conditional_timers_spawned: usize,
    pub child_processes_spawned: usize,
    pub active_rust_tasks: Vec<&'static str>,
}

impl MinimalHostZeroWorkAudit {
    pub fn assert_zero_work(&self) -> Result<(), String> {
        if self.optional_timers_spawned != 0 {
            return Err(format!(
                "minimal host spawned {} optional timer(s): {:?}",
                self.optional_timers_spawned, self.active_rust_tasks
            ));
        }
        if self.conditional_timers_spawned != 0 {
            return Err(format!(
                "minimal host spawned {} conditional timer(s): {:?}",
                self.conditional_timers_spawned, self.active_rust_tasks
            ));
        }
        if self.child_processes_spawned != 0 {
            return Err(format!(
                "minimal host spawned {} child process(es)",
                self.child_processes_spawned
            ));
        }
        Ok(())
    }
}

fn is_valid_blocker_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 || !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub fn validate_background_jobs_ledger_json(
    ledger_json: &str,
) -> Result<BackgroundAuditReport, Vec<String>> {
    let mut errors = Vec::new();
    let ledger: BackgroundJobsLedger = serde_json::from_str(ledger_json)
        .map_err(|err| vec![format!("invalid contracts/background-jobs.json: {err}")])?;
    if ledger.schema_version != 1 {
        errors.push(format!(
            "unsupported background-jobs.json schemaVersion {}",
            ledger.schema_version
        ));
    }
    if ledger.jobs.is_empty() {
        errors.push("background-jobs.json must declare at least one job".to_owned());
    }

    let mut audit_by_name = BTreeMap::new();
    for entry in BACKGROUND_JOB_AUDIT {
        if audit_by_name.insert(entry.name, entry).is_some() {
            errors.push(format!(
                "duplicate background audit entry for job '{}'",
                entry.name
            ));
        }
        match entry.disposition {
            BackgroundJobDisposition::RustTask {
                task_name,
                activation,
            } => {
                if task_name.trim().is_empty() {
                    errors.push(format!(
                        "job '{}' RustTask disposition has empty task_name",
                        entry.name
                    ));
                }
                if activation.expected_trigger() != entry.trigger {
                    errors.push(format!(
                        "job '{}' activation {:?} mismatches trigger '{}'",
                        entry.name, activation, entry.trigger
                    ));
                }
            }
            BackgroundJobDisposition::UnportedBlocker { blocker_id, reason } => {
                if !is_valid_blocker_id(blocker_id) {
                    errors.push(format!(
                        "job '{}' UnportedBlocker has invalid blocker_id '{}'",
                        entry.name, blocker_id
                    ));
                }
                if reason.trim().is_empty() {
                    errors.push(format!(
                        "job '{}' UnportedBlocker has empty reason",
                        entry.name
                    ));
                }
            }
        }
    }

    let mut seen_ledger_names = BTreeSet::new();
    let mut rust_task_count = 0usize;
    let mut unported_blocker_count = 0usize;

    for job in &ledger.jobs {
        if !seen_ledger_names.insert(job.name.clone()) {
            errors.push(format!(
                "duplicate job '{}' in contracts/background-jobs.json",
                job.name
            ));
            continue;
        }
        match audit_by_name.get(job.name.as_str()) {
            None => errors.push(format!(
                "job '{}' in contracts/background-jobs.json has no Rust task or unported blocker mapping",
                job.name
            )),
            Some(entry) => {
                if entry.phase != job.phase
                    || entry.owner_task != job.owner_task
                    || entry.trigger != job.trigger
                {
                    errors.push(format!(
                        "job '{}' metadata drifted from contracts/background-jobs.json (audit: phase={} owner={} trigger={}; ledger: phase={} owner={} trigger={})",
                        job.name,
                        entry.phase,
                        entry.owner_task,
                        entry.trigger,
                        job.phase,
                        job.owner_task,
                        job.trigger
                    ));
                }
                match entry.disposition {
                    BackgroundJobDisposition::RustTask { .. } => rust_task_count += 1,
                    BackgroundJobDisposition::UnportedBlocker { .. } => {
                        unported_blocker_count += 1;
                    }
                }
            }
        }
    }

    for entry in BACKGROUND_JOB_AUDIT {
        if !seen_ledger_names.contains(entry.name) {
            errors.push(format!(
                "stale background audit entry '{}' is not present in contracts/background-jobs.json",
                entry.name
            ));
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(BackgroundAuditReport {
        ledger_job_count: ledger.jobs.len(),
        rust_task_count,
        unported_blocker_count,
    })
}

/// Evaluate which optional/conditional timers and child processes an `ocx-host` startup activates.
pub fn audit_minimal_host_zero_work(
    config: &HostConfig,
    env: &TelemetryEnv,
    home: &Path,
) -> Result<MinimalHostZeroWorkAudit, HostError> {
    config.validate_typed()?;
    let mut optional_timers_spawned = 0usize;
    let mut conditional_timers_spawned = 0usize;
    let mut active_rust_tasks = Vec::new();
    let telemetry_cfg = read_telemetry_config_from_disk(home);
    if should_spawn_telemetry_timer(telemetry_cfg.as_ref(), env, home) {
        optional_timers_spawned += 1;
        active_rust_tasks.push("ocx_host::telemetry::scheduler::run_telemetry_tick");
    }
    if should_spawn_env_opt_out_refresh_timer(env) {
        conditional_timers_spawned += 1;
        active_rust_tasks.push("ocx_host::telemetry::scheduler::refresh_telemetry_env_opt_out");
    }
    // `ocx-host` spawns zero child processes (std::process::Command::new is denied crate-wide).
    Ok(MinimalHostZeroWorkAudit {
        optional_timers_spawned,
        conditional_timers_spawned,
        child_processes_spawned: 0,
        active_rust_tasks,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use crate::config::HostConfig;
    use crate::listener::start_server;
    use crate::secret::SecretString;
    use crate::state::HostState;
    use crate::telemetry::state::TelemetryEnv;

    use super::{
        BACKGROUND_JOB_AUDIT, audit_minimal_host_zero_work, validate_background_jobs_ledger_json,
    };

    #[test]
    fn contracts_background_jobs_ledger_has_complete_1_to_1_mapping() {
        let ledger_path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../contracts/background-jobs.json");
        let ledger_json = fs::read_to_string(&ledger_path)
            .expect("contracts/background-jobs.json must be readable from repo root");
        let report = validate_background_jobs_ledger_json(&ledger_json)
            .expect("every job in contracts/background-jobs.json must map to a Rust task or unported blocker");
        assert_eq!(report.ledger_job_count, 15);
        assert_eq!(report.ledger_job_count, BACKGROUND_JOB_AUDIT.len());
        assert_eq!(
            report.rust_task_count + report.unported_blocker_count,
            report.ledger_job_count
        );
        assert_eq!(report.rust_task_count, 2);
        assert_eq!(report.unported_blocker_count, 13);
    }

    #[test]
    fn rejects_unmapped_or_drifted_background_jobs() {
        let bad = r#"{
            "schemaVersion": 1,
            "jobs": [
                {"name": "mystery-new-job", "phase": "16", "ownerTask": "P16-99", "trigger": "always-on"}
            ]
        }"#;
        let errs = validate_background_jobs_ledger_json(bad).unwrap_err();
        assert!(errs.iter().any(|e| e.contains("mystery-new-job")));
    }

    #[tokio::test]
    async fn minimal_opt_in_host_spawns_zero_optional_timers_and_zero_child_processes() {
        let tmp = std::env::temp_dir().join(format!(
            "ocx-host-zero-work-audit-{}-{}",
            std::process::id(),
            crate::security::generate_csprng_hex_token().unwrap()[..8].to_owned()
        ));
        fs::create_dir_all(&tmp).unwrap();

        let config = HostConfig::default();
        let env = TelemetryEnv::default();
        let audit = audit_minimal_host_zero_work(&config, &env, &tmp).unwrap();
        audit
            .assert_zero_work()
            .expect("minimal host with no opt-in features must spawn 0 optional timers and 0 child processes");

        // Non-vacuous check: env opt-out activates conditional refresh, and accepted telemetry activates scheduler.
        let env_opt_out = TelemetryEnv::new(Some("0"), None);
        let opt_out_audit = audit_minimal_host_zero_work(&config, &env_opt_out, &tmp).unwrap();
        assert_eq!(opt_out_audit.optional_timers_spawned, 0);
        assert_eq!(opt_out_audit.conditional_timers_spawned, 1);
        assert!(opt_out_audit.assert_zero_work().is_err());

        fs::write(
            tmp.join("config.json"),
            r#"{"telemetry":{"decision":"accepted","decidedAt":"2026-06-01T00:00:00.000Z"}}"#,
        )
        .unwrap();
        let opted_in_audit = audit_minimal_host_zero_work(&config, &env, &tmp).unwrap();
        assert_eq!(opted_in_audit.optional_timers_spawned, 1);
        assert_eq!(opted_in_audit.conditional_timers_spawned, 0);
        assert!(opted_in_audit.assert_zero_work().is_err());

        // Clear config.json back to minimal home and start a real minimal ocx-host server.
        fs::remove_file(tmp.join("config.json")).unwrap();
        let state = HostState::new(
            config,
            tmp.clone(),
            SecretString::new("test-token-123456"),
            0,
        );
        let server = start_server(state, "127.0.0.1", 0)
            .await
            .expect("minimal ocx-host must bind loopback");
        assert_eq!(server.state.active_turn_count(), 0);
        assert!(!server.state.is_draining());
        assert_eq!(server.state.usage_write_failures(), 0);
        server.shutdown().await;

        let _ = fs::remove_dir_all(&tmp);
    }
}
