//! ACP runtime orchestration: admission policy gate, cached version probe,
//! keyed/keyless session isolation, idle stdout refresh, and clean process-group teardown.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{Mutex, watch};

use crate::binary::{
    AGY_ACP_MIN_VERSION, ExecutableIdentity, VersionProbeResult, read_executable_identity,
    run_version_probe,
};
use crate::env::current_host_env;
use crate::idle::{IdleStdoutMonitor, ReclaimOutcome, wait_reclaim};
use crate::policy::{
    AGY_ACP_DELEGATION_ENV, agy_acp_policy_refusal, restricted_from_env_value,
    restricted_from_process_env,
};
use crate::pool::{
    ChatMessage, KeptSession, LiveProcess, ReclaimTicket, SessionLiveState, SessionPool,
    TakeOutcome, TakenSession, end_turn_session_key, retire_kept_sessions, system_key_of,
};
use crate::process::{ManagedChild, ReapOptions, TurnWorkspace};
use crate::protocol::{AcpFailureCode, TurnEvent};
use crate::session_prep::{PreparedProcess, prepare_turn_process};
use crate::stderr::{StderrFailureAction, StderrStats};
use crate::turn_io::{TurnRunError, TurnRunInput, drive_rpc_turn};
use crate::types::{
    AcpClientConfig, AcpError, CleanupStatus, TurnOutcome, TurnRequest, TurnStopReason,
};

struct ReclaimResult {
    pid: u32,
    reap_ok: bool,
    outcome: ReclaimOutcome,
    workspace_remove_failed: bool,
    post_reap_stderr: Option<StderrFailureAction>,
    is_incoming: bool,
}

/// Spawn an independent background owner for a reclaim ticket so caller cancellation
/// never strands an entry in `SessionLiveState::Reclaiming`.
fn spawn_reclaim_ticket(
    pool: Arc<Mutex<SessionPool>>,
    reap_opts: ReapOptions,
    mut ticket: ReclaimTicket,
) -> tokio::task::JoinHandle<ReclaimResult> {
    let reclaim = async move {
        let pid = ticket.live.child.pid();
        drop(ticket.live.stdout_monitor.take());
        let was_alive = !ticket.live.child.has_leader_exited();
        let reap_ok = ticket.live.child.reap_process_tree(reap_opts).await.is_ok();
        let post_reap_stderr = ticket.live.child.stderr_failure();
        let (outcome, ws_to_remove) = pool.lock().await.finish_reclaim(
            &ticket.pool_key,
            ticket.generation,
            &ticket.profile_key,
            &ticket.session_id,
            reap_ok,
            was_alive,
            post_reap_stderr,
            ticket.tx,
        );
        let workspace_remove_failed = ws_to_remove.is_some_and(|ws| ws.remove().is_err());
        ReclaimResult {
            pid,
            reap_ok,
            outcome,
            workspace_remove_failed,
            post_reap_stderr,
            is_incoming: ticket.is_incoming,
        }
    };
    #[expect(
        clippy::disallowed_methods,
        reason = "The pool tracks the ticket until the returned task completes reclaim"
    )]
    let handle = tokio::spawn(reclaim);
    handle
}

/// Runtime managing version cache, keyed session pool, and clean process-group shutdown.
pub struct AcpRuntime {
    config: AcpClientConfig,
    version_cache: Mutex<BTreeMap<PathBuf, (String, VersionProbeResult)>>,
    pool: Arc<Mutex<SessionPool>>,
}

impl AcpRuntime {
    /// The admission mode is fixed here for the lifetime of the runtime: the config flag, or
    /// `OCX_AGY_ACP_DELEGATION=0` in the host environment, restricts it.
    pub fn new(mut config: AcpClientConfig) -> Self {
        config.restrict_to_local_interactive |= match &config.host_env_override {
            Some(env) => {
                restricted_from_env_value(env.get(AGY_ACP_DELEGATION_ENV).map(String::as_str))
            }
            None => restricted_from_process_env(),
        };
        let limits = config.pool_limits;
        Self {
            config,
            version_cache: Mutex::new(BTreeMap::new()),
            pool: Arc::new(Mutex::new(SessionPool::new(limits))),
        }
    }

    pub async fn kept_session_count(&self) -> usize {
        self.pool.lock().await.kept_count()
    }

    pub async fn live_process_count(&self) -> usize {
        self.pool.lock().await.live_count()
    }

    /// Reclaim idle live child processes cleanly while keeping workspaces for `session/resume`.
    /// Each ticket runs on an independent task so caller cancellation still finishes cleanup.
    /// Returns ONLY PIDs whose process-tree cleanup was confirmed.
    pub async fn reclaim_idle_live(&self, force_all: bool) -> Vec<u32> {
        let tickets = self
            .pool
            .lock()
            .await
            .begin_idle_reclaim(Instant::now(), force_all);
        let reap_opts = self.config.reap_options();
        let handles: Vec<_> = tickets
            .into_iter()
            .map(|t| spawn_reclaim_ticket(Arc::clone(&self.pool), reap_opts, t))
            .collect();
        let mut confirmed_pids = Vec::with_capacity(handles.len());
        for handle in handles {
            if let Ok(res) = handle.await
                && res.reap_ok
            {
                confirmed_pids.push(res.pid);
            }
        }
        confirmed_pids
    }

    /// Reap every live process (awaiting any in-progress reclaims) and remove kept workspaces.
    pub async fn shutdown(&self) {
        let sessions = self.pool.lock().await.drain_all();
        let reap_opts = self.config.reap_options();
        #[expect(
            clippy::disallowed_methods,
            reason = "Shutdown joins retirement even if the caller can cancel its wait"
        )]
        let _ = tokio::spawn(retire_kept_sessions(sessions, reap_opts)).await;
    }

    /// Execute one ACP turn, streaming events to `on_event`.
    pub async fn run_turn<F>(
        &self,
        request: impl Into<crate::capture_mcp::RuntimeRequest>,
        mut cancel_rx: Option<watch::Receiver<bool>>,
        on_event: F,
    ) -> Result<TurnOutcome, AcpError>
    where
        F: FnMut(&TurnEvent),
    {
        let crate::capture_mcp::RuntimeRequest {
            turn: request,
            capture,
        } = request.into();
        // 1. POLICY GATE FIRST: before binary check, version probe, or spawn.
        // Only host configuration and the process environment set the mode, never a request.
        let restrict_to_local_interactive = self.config.restrict_to_local_interactive;
        if let Some(refusal) =
            agy_acp_policy_refusal(&request.policy, restrict_to_local_interactive)
        {
            return Err(AcpError::PolicyRefusal(refusal));
        }
        if is_cancelled(&cancel_rx) {
            return Err(AcpError::Cancelled { child_pid: None });
        }

        let (requested_model, thought_wanted) = crate::session_prep::selection(&request)?;
        // 3. Binary identity + cached `--version` probe.
        let identity = read_executable_identity(&self.config.binary).ok_or_else(|| {
            AcpError::failure(AcpFailureCode::Unavailable, Some("binary not found"))
        })?;
        let host_env = self
            .config
            .host_env_override
            .clone()
            .unwrap_or_else(current_host_env);
        tokio::select! {
            biased;
            () = crate::turn_io::wait_cancelled(&mut cancel_rx)=>return Err(AcpError::Cancelled{child_pid:None}),
            result=self.ensure_version_ok(&identity,&host_env)=>result?,
        }
        if is_cancelled(&cancel_rx) {
            return Err(AcpError::Cancelled { child_pid: None });
        }

        // 4. Keyed session checkout & process preparation.
        let taken = tokio::select! {
            biased;
            ()=crate::turn_io::wait_cancelled(&mut cancel_rx)=>return Err(AcpError::Cancelled{child_pid:None}),
            taken=self.checkout_keyed_session(&request,restrict_to_local_interactive,&requested_model)=>taken,
        };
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
            restrict_to_local_interactive,
            taken,
            &mut cancel_rx,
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

        let context = self.config.context_window(&requested_model);
        let run_input = TurnRunInput {
            capture,
            capture_binary: self.config.capture_mcp_binary.as_deref(),
            budget: crate::prompt_budget_bytes(
                context,
                crate::env::host_lookup(&host_env, "OPENCODEX_ACP_MAX_PROMPT_BYTES"),
            ),
            prompt_capabilities: child.prompt_capabilities,
            request: &request,
            requested_model: &requested_model,
            thought_wanted,
            client_version: &self.config.client_version,
            workspace_dir: &workspace.dir,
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
            cancel_rx.clone(),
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
                let _ = self
                    .teardown_child(child, &workspace, immediate, true)
                    .await;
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
            return Err(AcpError::failure(AcpFailureCode::HarnessFailed, None).after_output(true));
        }

        child.prompt_capabilities = output.prompt_capabilities;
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
            // Serialize cancellation with pool drain so a finishing turn cannot park
            // a live child after its owner has already retired the pool.
            && let Some(mut pool) = {
                let pool = self.pool.lock().await;
                (!is_cancelled(&cancel_rx)).then_some(pool)
            } {
            let stats_handle = child.stderr_stats_handle();
            let config_opts = output.last_config_options.unwrap_or(Value::Null);
            let monitor = IdleStdoutMonitor::start(
                stdin,
                stdout,
                output.leftover_tail,
                output.post_terminal_frames,
                output.session_id.clone(),
                config_opts,
            );
            let live = LiveProcess {
                child,
                stdout_monitor: Some(monitor),
                next_id: output.next_id,
                executable_identity: identity.fingerprint,
                profile_key: profile_key.clone(),
                restrict_to_local_interactive,
                last_used: Instant::now(),
            };
            let entry = KeptSession {
                session_id: output.session_id.clone(),
                workspace,
                model: requested_model,
                system_key: system_key_of(request.system_prompt.as_deref()),
                profile_key: profile_key.clone(),
                restrict_to_local_interactive,
                kept_at: Instant::now(),
                state: SessionLiveState::Live(Box::new(live)),
            };
            let (retired_entries, tickets) = pool.keep(owner, &end_key, entry);
            drop(pool);
            let reap_opts = self.config.reap_options();
            #[expect(
                clippy::disallowed_methods,
                reason = "The turn joins retirement alongside its reclaim tickets"
            )]
            let retire_handle = tokio::spawn(retire_kept_sessions(retired_entries, reap_opts));
            let ticket_handles: Vec<_> = tickets
                .into_iter()
                .map(|t| spawn_reclaim_ticket(Arc::clone(&self.pool), reap_opts, t))
                .collect();
            let retire_statuses = retire_handle.await.unwrap_or_default();
            let mut incoming_reclaim: Option<ReclaimResult> = None;
            for handle in ticket_handles {
                if let Ok(res) = handle.await
                    && res.is_incoming
                {
                    incoming_reclaim = Some(res);
                }
            }
            let stats = stats_handle.lock().map(|g| *g).unwrap_or_default();

            if self.config.pool_limits.max_kept_sessions == 0 {
                if let Some(action) = stderr_rx.current() {
                    if action == StderrFailureAction::FailAndRetire && !output.session_id.is_empty()
                    {
                        let mut pool = self.pool.lock().await;
                        pool.retired.retire(&output.session_id);
                        pool.idle_reclaimed.remove(&profile_key, &output.session_id);
                    }
                    return Err(
                        AcpError::failure(AcpFailureCode::HarnessFailed, None).after_output(true)
                    );
                }
                let status = retire_statuses
                    .into_iter()
                    .next()
                    .unwrap_or(CleanupStatus::UnconfirmedReap);
                (stats, status)
            } else if let Some(incoming) = incoming_reclaim {
                if let Some(action) = stderr_rx.current().or(incoming.post_reap_stderr) {
                    if action == StderrFailureAction::FailAndRetire && !output.session_id.is_empty()
                    {
                        let mut pool = self.pool.lock().await;
                        pool.retired.retire(&output.session_id);
                        pool.idle_reclaimed.remove(&profile_key, &output.session_id);
                    }
                    return Err(
                        AcpError::failure(AcpFailureCode::HarnessFailed, None).after_output(true)
                    );
                }
                let status = if !incoming.reap_ok {
                    CleanupStatus::UnconfirmedReap
                } else if incoming.outcome == ReclaimOutcome::Retired {
                    if incoming.workspace_remove_failed {
                        CleanupStatus::WorkspaceRemovalFailed
                    } else {
                        CleanupStatus::Clean
                    }
                } else {
                    CleanupStatus::RetainedInPool
                };
                (stats, status)
            } else {
                (stats, CleanupStatus::RetainedInPool)
            }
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
                return Err(
                    AcpError::failure(AcpFailureCode::HarnessFailed, None).after_output(true)
                );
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
        restrict_to_local_interactive: bool,
        requested_model: &str,
    ) -> Option<TakenSession> {
        let owner = request.session_owner.as_ref()?;
        for _ in 0..2 {
            let (outcome, evicted) = self.pool.lock().await.take_for_turn(
                owner,
                restrict_to_local_interactive,
                requested_model,
                request.system_prompt.as_deref(),
                &request.messages,
                Instant::now(),
            );
            if !evicted.is_empty() {
                #[expect(
                    clippy::disallowed_methods,
                    reason = "Eviction must finish reaping even when checkout is cancelled"
                )]
                let retire =
                    tokio::spawn(retire_kept_sessions(evicted, self.config.reap_options()));
                let _ = retire.await;
            }
            match outcome {
                TakeOutcome::Found(found) => return Some(*found),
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
            self.version_cache.lock().await.insert(
                identity.path.clone(),
                (identity.fingerprint.clone(), verdict.clone()),
            );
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

fn is_cancelled(rx: &Option<watch::Receiver<bool>>) -> bool {
    rx.as_ref().is_some_and(|r| *r.borrow())
}
