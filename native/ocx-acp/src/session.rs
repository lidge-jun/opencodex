//! ACP runtime orchestration: zero-trust policy gate, cached version probe,
//! keyed/keyless session isolation, idle stdout refresh, and clean process-group teardown.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{Mutex, watch};

use crate::binary::{
    AGY_ACP_MIN_VERSION, ExecutableIdentity, VersionProbeResult, read_executable_identity,
    run_version_probe,
};
use crate::env::current_host_env;
use crate::idle::{IdleStdoutMonitor, ReclaimOutcome, wait_reclaim};
use crate::options::{effort_labels, is_requested_model_supported_family};
use crate::policy::agy_acp_policy_refusal;
use crate::pool::{
    ChatMessage, KeptSession, LiveProcess, ReclaimTicket, SessionLiveState, SessionPool,
    TakeOutcome, TakenSession, end_turn_session_key, retire_kept_sessions, system_key_of,
};
use crate::process::{ManagedChild, TurnWorkspace};
use crate::protocol::{AcpFailureCode, TurnEvent};
use crate::session_prep::{PreparedProcess, prepare_turn_process};
use crate::stderr::{StderrFailureAction, StderrStats};
use crate::turn_io::{TurnRunError, TurnRunInput, drive_rpc_turn};
use crate::types::{
    AcpClientConfig, AcpError, CleanupStatus, TurnOutcome, TurnRequest, TurnStopReason,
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
    /// Returns ONLY PIDs whose process-tree cleanup was confirmed.
    pub async fn reclaim_idle_live(&self, force_all: bool) -> Vec<u32> {
        let tickets = self
            .pool
            .lock()
            .await
            .begin_idle_reclaim(Instant::now(), force_all);
        let mut confirmed_pids = Vec::with_capacity(tickets.len());
        for ticket in tickets {
            if let Some(pid) = self.execute_reclaim_ticket(ticket).await {
                confirmed_pids.push(pid);
            }
        }
        confirmed_pids
    }

    /// Reap every live process (awaiting any in-progress reclaims) and remove kept workspaces.
    pub async fn shutdown(&self) {
        let sessions = self.pool.lock().await.drain_all();
        retire_kept_sessions(sessions, self.config.reap_options()).await;
    }

    async fn execute_reclaim_ticket(&self, mut ticket: ReclaimTicket) -> Option<u32> {
        let pid = ticket.live.child.pid();
        drop(ticket.live.stdout_monitor.take());
        let was_alive = !ticket.live.child.has_leader_exited();
        let reap_ok = ticket
            .live
            .child
            .reap_process_tree(self.config.reap_options())
            .await
            .is_ok();
        // Sample stderr AFTER reap_process_tree finishes draining stderr_task (#15).
        let post_reap_stderr = ticket.live.child.stderr_failure();
        let ws_to_remove = self.pool.lock().await.finish_reclaim(
            &ticket.pool_key,
            &ticket.profile_key,
            &ticket.session_id,
            reap_ok,
            was_alive,
            post_reap_stderr,
            ticket.tx,
        );
        if let Some(ws) = ws_to_remove {
            let _ = ws.remove();
        }
        reap_ok.then_some(pid)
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
        let identity = read_executable_identity(&self.config.binary).ok_or_else(|| {
            AcpError::failure(AcpFailureCode::Unavailable, Some("binary not found"))
        })?;
        let host_env = self
            .config
            .host_env_override
            .clone()
            .unwrap_or_else(current_host_env);
        self.ensure_version_ok(&identity, &host_env).await?;
        if is_cancelled(&cancel_rx) {
            return Err(AcpError::Cancelled { child_pid: None });
        }

        // 4. Keyed session checkout & process preparation.
        let taken = self
            .checkout_keyed_session(&request, delegation_opt_in, &requested_model)
            .await;
        let PreparedProcess {
            mut child,
            mut stdout,
            workspace,
            profile_key,
            taken,
            reused_live,
            initial_next_id,
            initial_config_options,
            initial_tail,
        } = prepare_turn_process(
            &self.config,
            &self.pool,
            &identity,
            &host_env,
            delegation_opt_in,
            taken,
        )
        .await?;

        let child_pid = child.pid();
        let Some(mut stdin) = child.take_stdin() else {
            drop(stdout);
            let _ = self.teardown_child(child, &workspace, true, true).await;
            return Err(AcpError::failure(
                AcpFailureCode::Protocol,
                Some("missing stdin pipe"),
            ));
        };
        let mut stderr_rx = child.stderr_receiver();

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

        // Check strongest pending stderr failure before keeping a live process.
        if let Some(action) = stderr_rx.current() {
            if action == StderrFailureAction::FailAndRetire && !output.session_id.is_empty() {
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

        let (stderr_stats, cleanup_status) = if can_keep
            && let Some(owner) = &request.session_owner
            && let Some(end_key) = {
                let mut history = request.messages.clone();
                history.push(ChatMessage::assistant(&output.text));
                end_turn_session_key(&requested_model, &history)
            }
        {
            let stats = child.stderr_stats();
            let config_opts = output.last_config_options.unwrap_or(Value::Null);
            let monitor = IdleStdoutMonitor::start(
                stdout,
                output.leftover_tail,
                output.post_terminal_frames,
                output.session_id.clone(),
                config_opts,
            );
            child.put_stdin(stdin);
            let live = LiveProcess {
                child,
                stdout_monitor: Some(monitor),
                next_id: output.next_id,
                executable_identity: identity.fingerprint,
                profile_key: profile_key.clone(),
                delegation_opt_in,
                last_used: Instant::now(),
            };
            let entry = KeptSession {
                session_id: output.session_id.clone(),
                workspace,
                model: requested_model,
                system_key: system_key_of(request.system_prompt.as_deref()),
                profile_key,
                delegation_opt_in,
                kept_at: Instant::now(),
                state: SessionLiveState::Live(live),
            };
            let (retired_entries, tickets) = self.pool.lock().await.keep(owner, &end_key, entry);
            let retained = self.config.pool_limits.max_kept_sessions > 0;
            retire_kept_sessions(retired_entries, self.config.reap_options()).await;
            for ticket in tickets {
                let _ = self.execute_reclaim_ticket(ticket).await;
            }
            (
                stats,
                if retained {
                    CleanupStatus::RetainedInPool
                } else {
                    CleanupStatus::Clean
                },
            )
        } else {
            drop(stdin);
            drop(stdout);
            let (stats, status) = self.teardown_child(child, &workspace, false, true).await;
            if let Some(action) = stderr_rx.current() {
                if action == StderrFailureAction::FailAndRetire && !output.session_id.is_empty() {
                    let mut pool = self.pool.lock().await;
                    pool.retired.retire(&output.session_id);
                    pool.idle_reclaimed.remove(&profile_key, &output.session_id);
                }
                return Err(AcpError::failure(AcpFailureCode::HarnessFailed, None));
            }
            (stats, status)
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
            cleanup_status,
        })
    }

    async fn checkout_keyed_session(
        &self,
        request: &TurnRequest,
        delegation_opt_in: bool,
        requested_model: &str,
    ) -> Option<TakenSession> {
        let owner = request.session_owner.as_ref()?;
        for _ in 0..2 {
            let (outcome, evicted) = self.pool.lock().await.take_for_turn(
                owner,
                delegation_opt_in,
                requested_model,
                request.system_prompt.as_deref(),
                &request.messages,
                Instant::now(),
            );
            retire_kept_sessions(evicted, self.config.reap_options()).await;
            match outcome {
                TakeOutcome::Found(found) => return Some(found),
                TakeOutcome::Miss => return None,
                TakeOutcome::WaitReclaim(mut rx) => {
                    if wait_reclaim(&mut rx).await != ReclaimOutcome::ColdReady {
                        return None;
                    }
                }
            }
        }
        None
    }

    async fn teardown_child(
        &self,
        mut child: ManagedChild,
        workspace: &TurnWorkspace,
        immediate: bool,
        remove_workspace: bool,
    ) -> (StderrStats, CleanupStatus) {
        let mut opts = self.config.reap_options();
        if immediate {
            opts.grace = Duration::ZERO;
        }
        let reap_ok = child.reap_process_tree(opts).await.is_ok();
        let status = if !reap_ok {
            CleanupStatus::UnconfirmedReap
        } else if remove_workspace && workspace.remove().is_err() {
            CleanupStatus::WorkspaceRemovalFailed
        } else {
            CleanupStatus::Clean
        };
        (child.stderr_stats(), status)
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

fn wire_model_id(model: &str) -> &str {
    model.rsplit_once('/').map(|(_, bare)| bare).unwrap_or(model)
}

fn is_cancelled(rx: &Option<watch::Receiver<bool>>) -> bool {
    rx.as_ref().is_some_and(|r| *r.borrow())
}
