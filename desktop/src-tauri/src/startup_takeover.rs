//! Takeover consent, guarded runtime stop/claim, and macOS stale-service restart for [`crate::startup`].

use crate::{
    claim,
    endpoint::ProxyEndpoint,
    ownership,
    proxy::ProxyClient,
    resolve, runtime_stop,
    startup::{
        attach_as_guest, declined_plan, elapsed, emit, ConsentPrompt, Phase, Progress, Startup,
        POLL,
    },
    startup_types::{RunCtx, Target},
};
use tauri::Manager;
use tokio::time::{sleep, Instant};

/// Restart a macOS bundled background service serving an older version, then attach as a guest.
pub(crate) async fn restart_stale_bundled_service(
    ctx: &RunCtx<'_>,
    target: &Target,
    proxy: &ProxyClient,
    answer: &resolve::Resolved,
    endpoint: ProxyEndpoint,
    deadline: Instant,
) {
    ctx.report(
        Phase::Attaching,
        Some("restarting the background service to load this app's version".to_owned()),
    );
    match crate::service_resume::restart_stale_service(ctx.app, answer, deadline).await {
        Ok(()) => {
            attach_as_guest(
                ctx,
                target,
                proxy,
                endpoint,
                deadline,
                "the background service restarted with this app's version".to_owned(),
            )
            .await
        }
        Err(reason) => {
            let guidance = answer
                .version_refusal()
                .unwrap_or("Choose Retry to check the proxy again.");
            ctx.fail(
                Some(target),
                Phase::Attaching,
                format!("Automatic background service restart failed ({reason}). {guidance}"),
            );
        }
    }
}

/// Present the takeover consent prompt, wait for the user's decision, and execute takeover if approved.
///
/// Returns `true` only when takeover succeeded and the caller may proceed to start the runtime.
pub(crate) async fn handle_takeover_ask(
    ctx: &RunCtx<'_>,
    deadline: &mut Instant,
    target: &Target,
    proxy: &ProxyClient,
    answer: &resolve::Resolved,
) -> bool {
    if let Some(window) = ctx.app.get_webview_window("main") {
        crate::window::show(&window);
    }
    let Some(startup) = ctx.app.try_state::<Startup>() else {
        return false;
    };
    let Some(receiver) = startup.await_consent() else {
        // An expiry already settled this run; do not post an unreachable prompt.
        return false;
    };
    let mut progress = Progress::new(Phase::Attaching, elapsed(ctx.started));
    progress.detail = Some(
        "a runtime was already listening; waiting for a decision on taking it over".to_owned(),
    );
    progress.consent = Some(ConsentPrompt {
        endpoint: target.endpoint.url(""),
        port: target.endpoint.port,
        home: target.home.display().to_string(),
        owner: ownership::owner_label(&answer.ownership),
        blocked: None,
        version_note: consent_version_note(answer),
    });
    emit(ctx.app, progress, None);
    // Extend the deadline by user think time and clear the consent lock atomically.
    let asked = Instant::now();
    let approved = receiver.await.unwrap_or(false);
    *deadline += asked.elapsed();
    *deadline = startup.resolve_consent(*deadline, approved);
    if !approved {
        match declined_plan(answer) {
            Err(detail) => {
                startup.note_held(answer.liveness.pid);
                ctx.fail(Some(target), Phase::Attaching, detail);
            }
            Ok(detail) => {
                attach_as_guest(ctx, target, proxy, target.endpoint, *deadline, detail).await;
            }
        }
        return false;
    }
    take_over(ctx, *deadline, target, proxy, answer)
        .await
        .is_ok()
}

/// Version line shown in the consent panel (skew warning, or an uncomparable-version notice).
pub(crate) fn consent_version_note(answer: &resolve::Resolved) -> Option<String> {
    answer.skew_warning().map(str::to_owned).or_else(|| {
        matches!(
            answer.runtime_relation(),
            resolve::VersionRelation::Unknown | resolve::VersionRelation::Incomparable,
        )
        .then(|| "the listening runtime's version could not be compared".to_owned())
    })
}

fn approval_still_current(approved: &resolve::Resolved, fresh: &resolve::Resolution) -> bool {
    let Some(now) = fresh.resolved() else {
        return false;
    };
    matches!(resolve::live_verdict(fresh), resolve::LiveVerdict::Attach)
        && matches!(&now.takeover, resolve::Takeover::Supported { .. })
        && approved.ownership == now.ownership
        && approved.takeover == now.takeover
        && approved.config_home == now.config_home
        && approved.cli_version == now.cli_version
        && approved.port == now.port
        && approved.liveness == now.liveness
}

async fn stop_after_approval<F, Fut>(
    approved: &resolve::Resolved,
    fresh: &resolve::Resolution,
    stop: F,
) -> Option<runtime_stop::StopResult>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = runtime_stop::StopResult>,
{
    if !approval_still_current(approved, fresh) {
        return None;
    }
    Some(stop().await)
}

async fn claim_after_silence<F, Fut>(
    stopped: &runtime_stop::StopResult,
    silent: bool,
    claim: F,
) -> Option<claim::ClaimResult>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = claim::ClaimResult>,
{
    if !silent || !stopped.may_check_silence() {
        return None;
    }
    Some(claim().await)
}

/// Stop the approved runtime, verify active port silence, and record this installation as owner.
/// An `Err` has already been reported; `Ok` authorizes the Starting branch.
async fn take_over(
    ctx: &RunCtx<'_>,
    deadline: Instant,
    target: &Target,
    proxy: &ProxyClient,
    approved: &resolve::Resolved,
) -> Result<(), ()> {
    let fresh = resolve::run(ctx.app, deadline).await;
    let stopped = stop_after_approval(approved, &fresh, || async {
        ctx.report(
            Phase::TakingOver,
            Some("stopping the runtime that was already listening".to_owned()),
        );
        runtime_stop::run_approved(ctx.app, deadline, approved).await
    })
    .await;
    let Some(stopped) = stopped else {
        ctx.fail(
            Some(target),
            Phase::TakingOver,
            "the runtime or its managing CLI changed after approval; retry to review it".to_owned(),
        );
        return Err(());
    };
    if stopped.is_approval_changed() || !stopped.may_check_silence() {
        ctx.fail(
            Some(target),
            Phase::TakingOver,
            format!(
                "the guarded stop could not confirm the approved runtime: {}",
                stopped.describe()
            ),
        );
        return Err(());
    }
    // Require an active connection refusal as the silence receipt; timeout (`None`) is not silence.
    let mut silent = false;
    let mut still_answering = false;
    while Instant::now() < deadline {
        match proxy.alive_within(deadline).await {
            Some(Err(_)) => {
                silent = true;
                break;
            }
            Some(Ok(_)) => {
                still_answering = true;
                sleep(POLL).await;
            }
            None => {
                still_answering = false;
                break;
            }
        }
    }
    if !silent {
        ctx.fail(
            Some(target),
            Phase::TakingOver,
            format!(
                "the runtime that was already listening {} ({})",
                if still_answering {
                    "is still answering after the stop"
                } else {
                    "did not go silent before the deadline"
                },
                stopped.describe()
            ),
        );
        return Err(());
    }
    if !stopped.is_stopped() {
        ctx.report(
            Phase::TakingOver,
            Some(format!(
                "the runtime that was already listening stopped answering (stop reported: {})",
                stopped.describe()
            )),
        );
    }

    ctx.report(
        Phase::TakingOver,
        Some("recording this installation as the runtime owner".to_owned()),
    );
    let install_id = ctx.registration.install_id.clone().unwrap_or_default();
    let resolve::Takeover::Supported { token, .. } = &approved.takeover else {
        return Err(());
    };
    let Some(argv) = claim::args(&install_id, &approved.ownership, token) else {
        ctx.fail(
            Some(target),
            Phase::TakingOver,
            "the recorded owner could not be read, so no claim was made".to_owned(),
        );
        return Err(());
    };
    match claim_after_silence(&stopped, silent, || claim::run(ctx.app, argv, deadline)).await {
        Some(claim::ClaimResult::Recorded(ownership)) => {
            ctx.report(
                Phase::TakingOver,
                Some(format!(
                    "this installation now owns the runtime (consent generation {})",
                    ownership.consent_generation
                )),
            );
            Ok(())
        }
        Some(claim::ClaimResult::Failed(message)) => {
            ctx.fail(
                Some(target),
                Phase::TakingOver,
                format!(
                    "the runtime was stopped, but this installation could not be recorded as its owner: {message}"
                ),
            );
            Err(())
        }
        None => {
            ctx.fail(
                Some(target),
                Phase::TakingOver,
                "the approved runtime changed, so no ownership claim was attempted".to_owned(),
            );
            Err(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        approval_still_current, claim_after_silence, consent_version_note, stop_after_approval,
    };
    use crate::claim::ClaimResult;
    use crate::ownership::{Claim, Owner, Recorded};
    use crate::resolve::{
        Liveness, Port, Resolution, Resolved, Status, Takeover, VersionRelation, VersionSkew,
    };
    use crate::runtime_stop::{self, StopFailure, StopResult};
    use std::cell::Cell;

    fn supported() -> Takeover {
        Takeover::Supported {
            protocol_version: 1,
            minimum_cli_version: "2.61.0".to_owned(),
            token: "tok".to_owned(),
        }
    }

    fn blocked() -> Takeover {
        Takeover::Blocked {
            reason: "managing-cli-unsupported".to_owned(),
            detail: "path uses 2.59.0".to_owned(),
        }
    }

    fn approved_answer() -> Resolved {
        Resolved {
            schema: "ocx-resolve/1".to_owned(),
            cli_version: "2.61.0".to_owned(),
            config_home: "/sandbox/a".to_owned(),
            port: Port {
                effective: 10100,
                configured: 10100,
            },
            liveness: Liveness {
                status: Status::Live,
                pid: Some(42),
                port: Some(10100),
                hostname: None,
                source: None,
                version: Some("2.61.0".to_owned()),
                role: None,
            },
            ownership: Recorded::Owned {
                ownership: Claim {
                    owner: Owner::Cli,
                    install_id: "cli-a".to_owned(),
                    consent_generation: 2,
                },
                revision: 7,
            },
            takeover: supported(),
            version_skew: None,
            service: None,
            restart_bundled_service: false,
        }
    }

    fn skewed_answer(relation: VersionRelation, warning: &str) -> Resolved {
        let mut answer = approved_answer();
        answer.liveness.version = Some("2.62.0".to_owned());
        answer.version_skew = Some(VersionSkew {
            cli_version: "2.61.0".to_owned(),
            proxy_version: Some("2.62.0".to_owned()),
            skewed: true,
            relation,
            warning: Some(warning.to_owned()),
            remedy: None,
        });
        answer
    }

    #[test]
    fn a_changed_answer_never_invokes_stop() {
        tauri::async_runtime::block_on(async {
            let approved = approved_answer();
            let mut changed = approved.clone();
            changed.ownership = Recorded::None { revision: 8 };
            let called = Cell::new(false);
            let refused = stop_after_approval(
                &approved,
                &Resolution::Answered(Box::new(changed)),
                || async {
                    called.set(true);
                    StopResult::Failed(StopFailure::unknown("called"))
                },
            )
            .await;
            assert!(refused.is_none());
            assert!(!called.get());
            let accepted = stop_after_approval(
                &approved,
                &Resolution::Answered(Box::new(approved.clone())),
                || async {
                    called.set(true);
                    StopResult::Failed(StopFailure::unknown("called"))
                },
            )
            .await;
            assert!(accepted.is_some());
            assert!(called.get());
            let mut moved = approved.clone();
            moved.liveness.pid = Some(43);
            assert!(!approval_still_current(
                &approved,
                &Resolution::Answered(Box::new(moved))
            ));
            let mut moved = approved.clone();
            moved.port.effective = 10101;
            assert!(!approval_still_current(
                &approved,
                &Resolution::Answered(Box::new(moved))
            ));
            let mut moved = approved.clone();
            moved.config_home = "/sandbox/b".to_owned();
            assert!(!approval_still_current(
                &approved,
                &Resolution::Answered(Box::new(moved))
            ));
            let mut moved = approved.clone();
            moved.cli_version = "2.62.0".to_owned();
            assert!(!approval_still_current(
                &approved,
                &Resolution::Answered(Box::new(moved))
            ));
            let mut moved = approved.clone();
            moved.liveness.hostname = Some("localhost".to_owned());
            assert!(!approval_still_current(
                &approved,
                &Resolution::Answered(Box::new(moved))
            ));
            let mut moved = approved.clone();
            if let Takeover::Supported { token, .. } = &mut moved.takeover {
                *token = "changed".to_owned();
            }
            assert!(!approval_still_current(
                &approved,
                &Resolution::Answered(Box::new(moved))
            ));
            let mut moved = approved.clone();
            moved.takeover = blocked();
            assert!(!approval_still_current(
                &approved,
                &Resolution::Answered(Box::new(moved))
            ));
            assert!(!approval_still_current(
                &approved,
                &Resolution::Unknown("unreadable".to_owned())
            ));
        });
    }

    #[test]
    fn terminal_stop_results_never_invoke_claim_after_silence() {
        tauri::async_runtime::block_on(async {
            let approved = approved_answer();
            let answer = Resolution::Answered(Box::new(approved.clone()));
            let called = Cell::new(false);
            for result in [
                StopResult::ApprovalChanged(StopFailure::unknown("moved")),
                StopResult::ManagerStillActive(StopFailure::unknown("active")),
                runtime_stop::read(Some(1), b"{", b""),
                StopResult::Failed(StopFailure::unknown("the bundled CLI timed out")),
            ] {
                let stopped = stop_after_approval(&approved, &answer, || async { result })
                    .await
                    .expect("matching answer");
                assert!(!stopped.may_check_silence());
                let claimed = claim_after_silence(&stopped, true, || async {
                    called.set(true);
                    ClaimResult::Failed("called".to_owned())
                })
                .await;
                assert!(claimed.is_none());
                assert!(!called.get());
            }
            let history = StopResult::HistoryIncomplete(StopFailure::unknown("history-incomplete"));
            let claimed = claim_after_silence(&history, true, || async {
                called.set(true);
                ClaimResult::Failed("called".to_owned())
            })
            .await;
            assert!(matches!(claimed, Some(ClaimResult::Failed(_))));
            assert!(called.get());
        });
    }

    #[test]
    fn the_consent_note_reports_an_uncomparable_version() {
        let mut answer = approved_answer();
        answer.version_skew = Some(VersionSkew {
            cli_version: "2.61.0".to_owned(),
            proxy_version: None,
            skewed: false,
            relation: VersionRelation::Incomparable,
            warning: None,
            remedy: None,
        });
        assert_eq!(
            consent_version_note(&answer).as_deref(),
            Some("the listening runtime's version could not be compared")
        );
        answer.version_skew = Some(VersionSkew {
            cli_version: "2.61.0".to_owned(),
            proxy_version: Some("2.61.0".to_owned()),
            skewed: false,
            relation: VersionRelation::Match,
            warning: None,
            remedy: None,
        });
        assert_eq!(consent_version_note(&answer), None);
        let warned = skewed_answer(VersionRelation::CliNewer, "CLI 2.61.0 does not match");
        assert_eq!(
            consent_version_note(&warned).as_deref(),
            Some("CLI 2.61.0 does not match")
        );
    }
}
