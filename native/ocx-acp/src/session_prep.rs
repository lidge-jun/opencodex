//! Pre-turn workspace, scoped-environment, and live-process claim preparation for `AcpRuntime`.

use std::collections::BTreeMap;

use serde_json::Value;
use tokio::process::ChildStdout;
use tokio::sync::Mutex;

use crate::binary::{ExecutableIdentity, read_executable_identity};
use crate::env::agy_acp_network_env;
use crate::pool::{SessionPool, TakenSession};
use crate::process::{LaunchSpec, ManagedChild, TurnWorkspace};
use crate::protocol::AcpFailureCode;
use crate::stderr::StderrFailureAction;
use crate::types::{AGY_ACP_ARGS, AcpClientConfig, AcpError};

pub(crate) struct PreparedProcess {
    pub child: ManagedChild,
    pub stdout: ChildStdout,
    pub workspace: TurnWorkspace,
    pub profile_key: String,
    pub taken: Option<TakenSession>,
    pub reused_live: bool,
    pub initial_next_id: i64,
    pub initial_config_options: Option<Value>,
    pub initial_tail: Vec<u8>,
}

pub(crate) fn profile_key_of(
    env: &BTreeMap<String, String>,
    restrict_to_local_interactive: bool,
) -> String {
    let stable: BTreeMap<&str, &str> = env
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "TMPDIR" | "TEMP" | "TMP"))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    serde_json::to_string(&(restrict_to_local_interactive, stable)).unwrap_or_default()
}

fn invalid_proxy_err() -> AcpError {
    AcpError::InvalidRequest {
        status: 400,
        code: "agy_acp_invalid_proxy",
        message: "The Antigravity CLI (ACP) provider proxy configuration is invalid.",
    }
}

fn create_workspace(config: &AcpClientConfig) -> Result<TurnWorkspace, AcpError> {
    TurnWorkspace::create(&config.opencodex_home, config.temp_root.as_deref()).map_err(|_| {
        AcpError::failure(
            AcpFailureCode::Unavailable,
            Some("no private workspace could be created outside the OpenCodex home"),
        )
    })
}

/// Reap stale children, validate identity/admission mode/profile, claim live stdout monitor, or spawn fresh.
pub(crate) async fn prepare_turn_process(
    config: &AcpClientConfig,
    pool: &Mutex<SessionPool>,
    identity: &ExecutableIdentity,
    host_env: &BTreeMap<String, String>,
    restrict_to_local_interactive: bool,
    mut taken: Option<TakenSession>,
    cancel_rx: &mut Option<tokio::sync::watch::Receiver<bool>>,
) -> Result<PreparedProcess, AcpError> {
    let reap_opts = config.reap_options();

    // 1. Reap any expired/stale live child BEFORE reusing its workspace; invalidate on failure (#17).
    if let Some(ref mut t) = taken
        && let Some(mut stale) = t.stale_live_to_reap.take()
    {
        drop(stale.stdout_monitor.take());
        let reap_ok = stale.child.reap_process_tree(reap_opts).await.is_ok();
        if stale.child.stderr_failure() == Some(StderrFailureAction::FailAndRetire) {
            let mut guard = pool.lock().await;
            guard.retired.retire(&t.session_id);
            guard.idle_reclaimed.remove(&t.profile_key, &t.session_id);
            if reap_ok {
                let _ = t.workspace.remove();
            }
            taken = None;
        } else if !reap_ok {
            taken = None;
        }
    }

    // 2. Validate live executable identity & admission mode before reuse (#18, #9).
    if let Some(ref mut t) = taken
        && let Some(ref lv) = t.live
        && (lv.executable_identity != identity.fingerprint
            || lv.restrict_to_local_interactive != restrict_to_local_interactive)
        && let Some(mut old) = t.live.take()
    {
        drop(old.stdout_monitor.take());
        let reap_ok = old.child.reap_process_tree(reap_opts).await.is_ok();
        if old.child.stderr_failure() == Some(StderrFailureAction::FailAndRetire) {
            let mut guard = pool.lock().await;
            guard.retired.retire(&t.session_id);
            guard.idle_reclaimed.remove(&t.profile_key, &t.session_id);
            if reap_ok {
                let _ = t.workspace.remove();
            }
            taken = None;
        } else if !reap_ok {
            taken = None;
        }
    }

    let mut workspace = match taken.as_ref() {
        Some(t) => t.workspace.clone(),
        None => create_workspace(config)?,
    };
    let mut child_env = match agy_acp_network_env(&workspace.tmp, &config.proxy, host_env) {
        Ok(env) => env,
        Err(_) => {
            let reap_ok = if let Some(mut t) = taken
                && let Some(mut lv) = t.live.take()
            {
                drop(lv.stdout_monitor.take());
                lv.child.reap_process_tree(reap_opts).await.is_ok()
            } else {
                true
            };
            if reap_ok {
                let _ = workspace.remove();
            }
            return Err(invalid_proxy_err());
        }
    };
    let profile_key = profile_key_of(&child_env, restrict_to_local_interactive);

    // 3. Drop mismatched profile (gate workspace removal on reap_ok & rebuild child_env).
    if let Some(ref mut t) = taken
        && (t.profile_key != profile_key
            || t.live
                .as_ref()
                .is_some_and(|lv| lv.profile_key != profile_key))
    {
        let reap_ok = if let Some(mut lv) = t.live.take() {
            drop(lv.stdout_monitor.take());
            lv.child.reap_process_tree(reap_opts).await.is_ok()
        } else {
            true
        };
        if reap_ok {
            let _ = t.workspace.remove();
        }
        taken = None;
        workspace = create_workspace(config)?;
        child_env = agy_acp_network_env(&workspace.tmp, &config.proxy, host_env)
            .map_err(|_| invalid_proxy_err())?;
    }

    // 4. Claim idle stdout monitor (refreshes post-terminal & idle config_option_update, #22).
    let mut claimed_live: Option<(ManagedChild, ChildStdout, i64, Value, Vec<u8>)> = None;
    if let Some(ref mut t) = taken
        && let Some(mut live) = t.live.take()
    {
        let claimed = match live.stdout_monitor.take() {
            Some(mon) => tokio::select! {
                biased;
                ()=crate::turn_io::wait_cancelled(cancel_rx)=>None,
                claimed=mon.claim()=>Some(claimed),
            },
            None => None,
        };
        let post_claim_stderr = live.child.stderr_failure();
        match claimed {
            Some(c)
                if !c.poisoned
                    && post_claim_stderr.is_none()
                    && !live.child.has_leader_exited()
                    && c.stdin.is_some()
                    && c.stdout.is_some() =>
            {
                if let (Some(stdin), Some(stdout)) = (c.stdin, c.stdout) {
                    live.child.put_stdin(stdin);
                    claimed_live = Some((
                        live.child,
                        stdout,
                        live.next_id,
                        c.config_options,
                        c.leftover_tail,
                    ));
                }
            }
            _ => {
                let reap_ok = live.child.reap_process_tree(reap_opts).await.is_ok();
                let should_retire =
                    live.child.stderr_failure() == Some(StderrFailureAction::FailAndRetire);
                if should_retire {
                    let mut guard = pool.lock().await;
                    guard.retired.retire(&t.session_id);
                    guard.idle_reclaimed.remove(&t.profile_key, &t.session_id);
                    if reap_ok {
                        let _ = t.workspace.remove();
                    }
                }
                if should_retire || !reap_ok {
                    taken = None;
                    workspace = create_workspace(config)?;
                    child_env = agy_acp_network_env(&workspace.tmp, &config.proxy, host_env)
                        .map_err(|_| invalid_proxy_err())?;
                }
            }
        }
    }

    if cancel_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
        if let Some((mut child, ..)) = claimed_live {
            let pid = child.pid();
            if child.reap_process_tree(reap_opts).await.is_ok() {
                let _ = workspace.remove();
            }
            return Err(AcpError::Cancelled {
                child_pid: Some(pid),
            });
        }
        let _ = workspace.remove();
        return Err(AcpError::Cancelled { child_pid: None });
    }

    // 5. Return live process or verify fingerprint immediately before spawning fresh (#25).
    if let Some((child, stdout, initial_next_id, opts, initial_tail)) = claimed_live {
        return Ok(PreparedProcess {
            child,
            stdout,
            workspace,
            profile_key,
            taken,
            reused_live: true,
            initial_next_id,
            initial_config_options: Some(opts),
            initial_tail,
        });
    }

    let current_id = read_executable_identity(&config.binary);
    if current_id.as_ref().map(|i| &i.fingerprint) != Some(&identity.fingerprint) {
        let _ = workspace.remove();
        return Err(AcpError::failure(
            AcpFailureCode::Unavailable,
            Some("the Antigravity CLI changed during startup"),
        ));
    }

    let spec = LaunchSpec {
        program: identity.path.clone(),
        args: AGY_ACP_ARGS.iter().map(|s| (*s).to_string()).collect(),
        cwd: workspace.dir.clone(),
        env: child_env,
    };
    let mut child = match ManagedChild::spawn(&spec) {
        Ok(c) => c,
        Err(_) => {
            let detail = workspace
                .remove_after_spawn_error()
                .await
                .err()
                .map(|_| "workspace cleanup could not be confirmed after launch failed");
            return Err(AcpError::failure(AcpFailureCode::Unavailable, detail));
        }
    };
    let Some(stdout) = child.take_stdout() else {
        let _ = child.reap_process_tree(reap_opts).await;
        let _ = workspace.remove();
        return Err(AcpError::failure(
            AcpFailureCode::Protocol,
            Some("missing stdout pipe"),
        ));
    };

    Ok(PreparedProcess {
        child,
        stdout,
        workspace,
        profile_key,
        taken,
        reused_live: false,
        initial_next_id: 1,
        initial_config_options: None,
        initial_tail: Vec::new(),
    })
}

fn wire_model_id(model: &str) -> &str {
    model
        .rsplit_once('/')
        .map(|(_, bare)| bare)
        .unwrap_or(model)
}

pub(crate) fn selection(
    request: &crate::TurnRequest,
) -> Result<(String, Option<&'static [&'static str]>), AcpError> {
    use crate::options::{effort_labels, is_requested_model_supported_family};
    // 2. Validate model family and reasoning effort before any spawn.
    let requested_model = wire_model_id(&request.model).to_string();
    if !is_requested_model_supported_family(&requested_model) {
        return Err(AcpError::InvalidRequest {
            status: 400,
            code: "agy_acp_model_not_gemini",
            message: "The Antigravity CLI (ACP) provider serves Gemini and Claude models only.",
        });
    }
    let thought_wanted = match request.reasoning_effort.as_deref() {
        None | Some("none") | Some("") => None,
        Some(effort) => match effort_labels(effort) {
            Some(labels) => Some(labels),
            None => {
                return Err(AcpError::InvalidRequest {
                    status: 400,
                    code: "agy_acp_effort_not_offered",
                    message: "This reasoning effort has no Antigravity CLI thinking level.",
                });
            }
        },
    };

    Ok((requested_model, thought_wanted))
}
