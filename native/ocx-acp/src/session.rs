//! ACP runtime orchestration: zero-trust policy gate, cached version probe,
//! keyed/keyless session isolation, and clean process-group teardown.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{Mutex, watch};

use crate::binary::{
    AGY_ACP_MIN_VERSION, ExecutableIdentity, VersionProbeResult, read_executable_identity,
    run_version_probe,
};
use crate::env::{agy_acp_network_env, current_host_env};
use crate::options::{effort_labels, is_requested_model_supported_family};
use crate::policy::agy_acp_policy_refusal;
use crate::pool::{
    ChatMessage, KeptSession, LiveProcess, SessionPool, end_turn_session_key, retire_kept_sessions,
    system_key_of,
};
use crate::process::{LaunchSpec, ManagedChild, TurnWorkspace};
use crate::protocol::{AcpFailureCode, TurnEvent};
use crate::turn_io::{TurnRunError, TurnRunInput, drive_rpc_turn};
use crate::types::{
    AGY_ACP_ARGS, AcpClientConfig, AcpError, TurnOutcome, TurnRequest, TurnStopReason,
};

/// Runtime managing version cache, keyed session pool, and clean process-group shutdown.
pub struct AcpRuntime {
    config: AcpClientConfig,
    version_cache: Mutex<BTreeMap<PathBuf, (String, VersionProbeResult)>>,
    pool: Mutex<SessionPool>,
}

impl AcpRuntime {
    pub fn new(config: AcpClientConfig) -> Self {
        let limits = config.pool_limits;
        Self {
            config,
            version_cache: Mutex::new(BTreeMap::new()),
            pool: Mutex::new(SessionPool::new(limits)),
        }
    }

    pub async fn kept_session_count(&self) -> usize {
        self.pool.lock().await.kept_count()
    }

    pub async fn live_process_count(&self) -> usize {
        self.pool.lock().await.live_count()
    }

    /// Reclaim idle live child processes cleanly while keeping workspaces for `session/resume`.
    pub async fn reclaim_idle_live(&self, force_all: bool) -> Vec<u32> {
        let items = self
            .pool
            .lock()
            .await
            .drain_idle_live(Instant::now(), force_all);
        let mut reaped_pids = Vec::with_capacity(items.len());
        for (profile_key, session_id, mut live) in items {
            let pid = live.child.pid();
            let stderr_fail = live.child.drain_stderr_failure();
            let was_healthy = !live.child.has_leader_exited() && stderr_fail.is_none();
            let ok = live
                .child
                .reap_process_tree(self.config.reap_options())
                .await
                .is_ok();
            let mut pool = self.pool.lock().await;
            if stderr_fail == Some(crate::stderr::StderrFailureAction::FailAndRetire) {
                pool.retired.retire(&session_id);
            }
            if ok && was_healthy {
                pool.idle_reclaimed.record(&profile_key, &session_id);
            } else {
                pool.idle_reclaimed.remove(&profile_key, &session_id);
            }
            reaped_pids.push(pid);
        }
        reaped_pids
    }

    /// Reap every live process and remove every kept workspace.
    pub async fn shutdown(&self) {
        let sessions = self.pool.lock().await.drain_all();
        retire_kept_sessions(sessions, self.config.reap_options()).await;
    }

    /// Execute one ACP turn, streaming events to `on_event`.
    pub async fn run_turn<F>(
        &self,
        request: TurnRequest,
        cancel_rx: Option<watch::Receiver<bool>>,
        on_event: F,
    ) -> Result<TurnOutcome, AcpError>
    where
        F: FnMut(&TurnEvent),
    {
        // 1. ZERO-TRUST POLICY GATE FIRST — before binary check, version probe, or spawn.
        // Single authoritative delegation flag coupled to both policy admission and builtin restriction.
        let delegation_opt_in = self.config.delegation_opt_in || request.policy.delegation_opt_in;
        let mut effective_policy = request.policy.clone();
        effective_policy.delegation_opt_in = delegation_opt_in;
        if let Some(refusal) = agy_acp_policy_refusal(&effective_policy) {
            return Err(AcpError::PolicyRefusal(refusal));
        }
        if is_cancelled(&cancel_rx) {
            return Err(AcpError::Cancelled { child_pid: None });
        }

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

        // 3. Binary identity + cached `--version` probe.
        let identity = read_executable_identity(&self.config.binary)
            .ok_or_else(|| AcpError::failure(AcpFailureCode::Unavailable, Some("binary not found")))?;
        let host_env = self
            .config
            .host_env_override
            .clone()
            .unwrap_or_else(current_host_env);
        self.ensure_version_ok(&identity, &host_env).await?;
        if is_cancelled(&cancel_rx) {
            return Err(AcpError::Cancelled { child_pid: None });
        }

        // 4. Keyed session lookup ONLY when `session_owner` is `Some`.
        let mut taken = if let Some(owner) = &request.session_owner {
            let (found, evicted, stale_live) = self.pool.lock().await.take_for_turn(
                owner,
                &requested_model,
                request.system_prompt.as_deref(),
                &request.messages,
                Instant::now(),
            );
            retire_kept_sessions(evicted, self.config.reap_options()).await;
            for mut lv in stale_live {
                let _ = lv.child.reap_process_tree(self.config.reap_options()).await;
            }
            found
        } else {
            None
        };

        if let Some(ref mut t) = taken
            && let Some(ref lv) = t.live
            && lv.executable_identity != identity.fingerprint
            && let Some(mut old) = t.live.take()
            && old
                .child
                .reap_process_tree(self.config.reap_options())
                .await
                .is_err()
        {
            taken = None;
        }

        let mut workspace = self.prepare_workspace(taken.as_ref().map(|t| &t.workspace))?;
        let mut child_env = match agy_acp_network_env(&workspace.tmp, &self.config.proxy, &host_env)
        {
            Ok(env) => env,
            Err(_) => {
                let reap_ok = if let Some(mut t) = taken
                    && let Some(mut lv) = t.live.take()
                {
                    lv.child.reap_process_tree(self.config.reap_options()).await.is_ok()
                } else {
                    true
                };
                if reap_ok {
                    let _ = workspace.remove();
                }
                return Err(AcpError::InvalidRequest {
                    status: 400,
                    code: "agy_acp_invalid_proxy",
                    message: "The Antigravity CLI (ACP) provider proxy configuration is invalid.",
                });
            }
        };
        let profile_key = profile_key_of(&child_env);

        if let Some(ref mut t) = taken
            && (t.profile_key != profile_key
                || t.live.as_ref().is_some_and(|lv| lv.profile_key != profile_key))
        {
            let reap_ok = if let Some(mut lv) = t.live.take() {
                lv.child.reap_process_tree(self.config.reap_options()).await.is_ok()
            } else {
                true
            };
            if reap_ok {
                let _ = t.workspace.remove();
            }
            taken = None;
            workspace = self.prepare_workspace(None)?;
            child_env = agy_acp_network_env(&workspace.tmp, &self.config.proxy, &host_env)
                .map_err(|_| AcpError::InvalidRequest {
                    status: 400,
                    code: "agy_acp_invalid_proxy",
                    message: "The Antigravity CLI (ACP) provider proxy configuration is invalid.",
                })?;
        }

        // 5. Reuse live child or spawn a fresh isolated child process group.
        let reused_live = taken.as_ref().is_some_and(|t| t.live.is_some());
        let (mut child, initial_next_id, initial_config_options, initial_tail) =
            if let Some(mut live) = taken.as_mut().and_then(|t| t.live.take()) {
                let tail = std::mem::take(&mut live.leftover_tail);
                (live.child, live.next_id, Some(live.config_options), tail)
            } else {
                let spec = LaunchSpec {
                    program: identity.path.clone(),
                    args: AGY_ACP_ARGS.iter().map(|s| (*s).to_string()).collect(),
                    cwd: workspace.dir.clone(),
                    env: child_env.clone(),
                };
                match ManagedChild::spawn(&spec) {
                    Ok(child) => (child, 1i64, None, Vec::new()),
                    Err(_) => {
                        let _ = workspace.remove();
                        return Err(AcpError::failure(AcpFailureCode::Unavailable, None));
                    }
                }
            };

        let child_pid = child.pid();
        let (Some(mut stdin), Some(mut stdout), Some(mut stderr_rx)) = (
            child.take_stdin(),
            child.take_stdout(),
            child.take_stderr_rx(),
        ) else {
            self.teardown_child(child, &workspace, true, true).await;
            return Err(AcpError::failure(
                AcpFailureCode::Protocol,
                Some("missing stdio pipes"),
            ));
        };

        let run_input = TurnRunInput {
            request: &request,
            requested_model: &requested_model,
            thought_wanted,
            client_version: &self.config.client_version,
            workspace_dir: &workspace.dir,
            delegation_opt_in,
            child_pid,
            reused_live,
            resume_session_id: taken.as_ref().map(|t| t.session_id.clone()),
            delta_messages: taken.as_ref().map(|t| t.delta_messages.clone()),
            was_idle_reclaimed: taken.as_ref().is_some_and(|t| t.was_idle_reclaimed),
            initial_next_id,
            initial_config_options,
            initial_tail,
            turn_deadline: tokio::time::Instant::now() + self.config.turn_timeout,
            cancel_grace: self.config.cancel_grace,
        };

        let run_res = drive_rpc_turn(
            run_input,
            &mut stdin,
            &mut stdout,
            &mut stderr_rx,
            cancel_rx,
            on_event,
        )
        .await;

        let output = match run_res {
            Ok(out) => out,
            Err(TurnRunError::Acp {
                error,
                retire_session_id,
            }) => {
                if let Some(sid) = retire_session_id {
                    let mut pool = self.pool.lock().await;
                    pool.retired.retire(&sid);
                    pool.idle_reclaimed.remove(&profile_key, &sid);
                }
                drop(stdin);
                drop(stdout);
                let immediate = matches!(error, AcpError::Cancelled { .. });
                let _ = self.teardown_child(child, &workspace, immediate, true).await;
                return Err(error);
            }
        };

        if output.stop_reason == TurnStopReason::EndTurn
            && output.refused_builtin_permission
            && output.text.trim().is_empty()
        {
            drop(stdin);
            drop(stdout);
            let _ = self.teardown_child(child, &workspace, false, true).await;
            return Err(AcpError::failure(
                AcpFailureCode::Cancelled,
                Some("built-in tool permission refused"),
            ));
        }

        // Check any last-moment fatal stderr event before keeping a live process.
        if let Ok(action) = stderr_rx.try_recv() {
            if action == crate::stderr::StderrFailureAction::FailAndRetire
                && !output.session_id.is_empty()
            {
                let mut pool = self.pool.lock().await;
                pool.retired.retire(&output.session_id);
                pool.idle_reclaimed.remove(&profile_key, &output.session_id);
            }
            drop(stdin);
            drop(stdout);
            let _ = self.teardown_child(child, &workspace, false, true).await;
            return Err(AcpError::failure(AcpFailureCode::HarnessFailed, None));
        }

        let workspace_dir = workspace.dir.clone();
        let can_keep = request.session_owner.is_some()
            && output.supports_resume
            && output.stop_reason == TurnStopReason::EndTurn
            && !output.session_id.is_empty()
            && !child.has_leader_exited()
            && output.last_config_options.is_some();

        let stderr_stats = if can_keep
            && let Some(owner) = &request.session_owner
            && let Some(end_key) = {
                let mut history = request.messages.clone();
                history.push(ChatMessage::assistant(&output.text));
                end_turn_session_key(&requested_model, &history)
            }
        {
            let stats = child.stderr_stats();
            child.put_stdin(stdin);
            child.put_stdout(stdout);
            child.put_stderr_rx(stderr_rx);
            let live = LiveProcess {
                child,
                next_id: output.next_id,
                config_options: output.last_config_options.unwrap_or(Value::Null),
                executable_identity: identity.fingerprint,
                profile_key: profile_key.clone(),
                last_used: Instant::now(),
                leftover_tail: output.leftover_tail,
            };
            let entry = KeptSession {
                session_id: output.session_id.clone(),
                workspace,
                model: requested_model,
                system_key: system_key_of(request.system_prompt.as_deref()),
                profile_key,
                kept_at: Instant::now(),
                live: Some(live),
            };
            let (retired_entries, reclaimed_live) =
                self.pool.lock().await.keep(owner, &end_key, entry);
            retire_kept_sessions(retired_entries, self.config.reap_options()).await;
            for (pk, sid, mut lv) in reclaimed_live {
                let stderr_fail = lv.child.drain_stderr_failure();
                let healthy = !lv.child.has_leader_exited() && stderr_fail.is_none();
                let ok = lv
                    .child
                    .reap_process_tree(self.config.reap_options())
                    .await
                    .is_ok();
                let mut pool = self.pool.lock().await;
                if stderr_fail == Some(crate::stderr::StderrFailureAction::FailAndRetire) {
                    pool.retired.retire(&sid);
                }
                if ok && healthy {
                    pool.idle_reclaimed.record(&pk, &sid);
                } else {
                    pool.idle_reclaimed.remove(&pk, &sid);
                }
            }
            stats
        } else {
            drop(stdin);
            drop(stdout);
            let stats = self.teardown_child(child, &workspace, false, true).await;
            if let Ok(action) = stderr_rx.try_recv() {
                if action == crate::stderr::StderrFailureAction::FailAndRetire
                    && !output.session_id.is_empty()
                {
                    let mut pool = self.pool.lock().await;
                    pool.retired.retire(&output.session_id);
                    pool.idle_reclaimed.remove(&profile_key, &output.session_id);
                }
                return Err(AcpError::failure(AcpFailureCode::HarnessFailed, None));
            }
            stats
        };

        Ok(TurnOutcome {
            session_id: output.session_id,
            stop_reason: output.stop_reason,
            text: output.text,
            thinking: output.thinking,
            events: output.events,
            usage: output.usage,
            permission_refusals: output.permission_refusals,
            rejected_requests: output.rejected_requests,
            reused_live_process: reused_live,
            resumed_cold_session: output.resumed_cold_session,
            suppressed_false_restart_notice: output.suppressed_false_restart_notice,
            child_pid,
            workspace_dir,
            stderr_stats,
        })
    }

    fn prepare_workspace(&self, existing: Option<&TurnWorkspace>) -> Result<TurnWorkspace, AcpError> {
        if let Some(ws) = existing {
            return Ok(ws.clone());
        }
        TurnWorkspace::create(
            &self.config.opencodex_home,
            self.config.temp_root.as_deref(),
        )
        .map_err(|_| {
            AcpError::failure(
                AcpFailureCode::Unavailable,
                Some("no private workspace could be created outside the OpenCodex home"),
            )
        })
    }

    async fn teardown_child(
        &self,
        mut child: ManagedChild,
        workspace: &TurnWorkspace,
        immediate: bool,
        remove_workspace: bool,
    ) -> crate::stderr::StderrStats {
        let mut opts = self.config.reap_options();
        if immediate {
            opts.grace = Duration::ZERO;
        }
        if child.reap_process_tree(opts).await.is_ok() && remove_workspace {
            let _ = workspace.remove();
        }
        child.stderr_stats()
    }

    async fn ensure_version_ok(
        &self,
        identity: &ExecutableIdentity,
        host_env: &BTreeMap<String, String>,
    ) -> Result<(), AcpError> {
        {
            let cache = self.version_cache.lock().await;
            if let Some((fp, verdict)) = cache.get(&identity.path)
                && fp == &identity.fingerprint
            {
                return map_version_verdict(verdict);
            }
        }
        let verdict = run_version_probe(
            &identity.path,
            &self.config.opencodex_home,
            self.config.temp_root.as_deref(),
            host_env,
            self.config.version_timeout,
            self.config.reap_options(),
        )
        .await;
        if verdict != VersionProbeResult::Unreadable {
            self.version_cache
                .lock()
                .await
                .insert(identity.path.clone(), (identity.fingerprint.clone(), verdict.clone()));
        }
        map_version_verdict(&verdict)
    }
}

fn map_version_verdict(verdict: &VersionProbeResult) -> Result<(), AcpError> {
    match verdict {
        VersionProbeResult::Ok { .. } => Ok(()),
        VersionProbeResult::TooOld { version } => Err(AcpError::failure(
            AcpFailureCode::Unavailable,
            Some(&format!(
                "Antigravity CLI {}.{}.{} or newer is required for ACP; found {version}",
                AGY_ACP_MIN_VERSION.0, AGY_ACP_MIN_VERSION.1, AGY_ACP_MIN_VERSION.2
            )),
        )),
        VersionProbeResult::Unreadable => Err(AcpError::failure(
            AcpFailureCode::Unavailable,
            Some("the Antigravity CLI version could not be read"),
        )),
    }
}

fn profile_key_of(env: &BTreeMap<String, String>) -> String {
    let stable: BTreeMap<&str, &str> = env
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "TMPDIR" | "TEMP" | "TMP"))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    serde_json::to_string(&stable).unwrap_or_default()
}

fn wire_model_id(model: &str) -> &str {
    model
        .rsplit_once('/')
        .map(|(_, bare)| bare)
        .unwrap_or(model)
}

fn is_cancelled(rx: &Option<watch::Receiver<bool>>) -> bool {
    rx.as_ref().is_some_and(|r| *r.borrow())
}
