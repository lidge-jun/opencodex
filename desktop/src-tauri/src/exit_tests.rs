use super::{
    decide, with_service_stopped, AbortedRestart, DrainVerdict, ExitCoordinator, ExitDecision,
    ExitPhase, ExitReason, RestartReadiness, Supervision,
};
use crate::runtime_stop::StopFailureCategory;
use crate::tray_availability::TrayAvailability;

#[test]
fn a_stale_child_record_still_stops_the_service_before_the_installer_runs() {
    // The recorded child exited and a service took the port: the drain reads that listener as
    // foreign and reports drained (pinned in tests/clients/desktop-exit-ownership.test.ts).
    // The service stop then runs, and only its success lets the installer start (#8938).
    let refused =
        tauri::async_runtime::block_on(with_service_stopped(DrainVerdict::Drained, || async {
            Err("ocx service stop exited with 1".to_owned())
        }));
    assert_eq!(refused, DrainVerdict::Failed(StopFailureCategory::Unknown));
    assert_eq!(
        RestartReadiness::after_drain(DrainVerdict::Drained, refused),
        RestartReadiness::ServicePreparationFailed
    );
    let stopped =
        tauri::async_runtime::block_on(with_service_stopped(DrainVerdict::Drained, || async {
            Ok(())
        }));
    assert_eq!(stopped, DrainVerdict::Drained);
    assert_eq!(
        RestartReadiness::after_drain(DrainVerdict::Drained, stopped),
        RestartReadiness::Ready
    );
    // A drain that did not finish never reaches the service stop.
    let failed = DrainVerdict::Failed(StopFailureCategory::Unknown);
    for verdict in [failed, DrainVerdict::OwnershipUnknown] {
        let kept = tauri::async_runtime::block_on(with_service_stopped(verdict, || async {
            panic!("the service stop must not run after an unfinished drain")
        }));
        assert_eq!(kept, verdict);
        let expected = if verdict == failed {
            RestartReadiness::DrainFailed(StopFailureCategory::Unknown)
        } else {
            RestartReadiness::OwnershipUnknown
        };
        assert_eq!(RestartReadiness::after_drain(verdict, kept), expected);
        assert_eq!(
            RestartReadiness::after_drain(verdict, DrainVerdict::Drained),
            expected
        );
    }
}

#[test]
fn stop_quit_and_update_stop_wanting_a_runtime_and_only_a_resume_restores_it() {
    let coordinator = ExitCoordinator::new();
    assert!(coordinator.supervision_allowed());
    assert!(coordinator.begin_stop());
    assert!(!coordinator.supervision().wanted);
    assert_eq!(coordinator.finish_stop(), None);
    // Back to Idle and still not wanted: the stop was the person's intent, not a phase.
    assert_eq!(coordinator.phase(), ExitPhase::Idle);
    assert!(!coordinator.supervision_allowed());
    coordinator.resume();
    assert!(coordinator.supervision_allowed());

    for reason in [ExitReason::UserQuit, ExitReason::CoordinatedRestart] {
        let coordinator = ExitCoordinator::new();
        assert_eq!(coordinator.claim_drain(reason), Some(reason));
        assert!(!coordinator.supervision().wanted);
    }
    // A stop that could not take the phase stopped nothing, so it changes nothing either.
    let coordinator = ExitCoordinator::new();
    assert!(coordinator.begin_spawn());
    assert!(!coordinator.begin_stop());
    assert!(coordinator.supervision().wanted);
}

#[test]
fn supervision_is_allowed_only_idle_wanted_and_with_no_ending_claimed() {
    for phase in [
        ExitPhase::Spawning,
        ExitPhase::Stopping,
        ExitPhase::Draining,
        ExitPhase::Drained,
        ExitPhase::DrainFailed,
        ExitPhase::OwnershipUnknown,
    ] {
        let supervision = Supervision {
            phase,
            wanted: true,
            reason_set: false,
        };
        assert!(!supervision.allowed(), "{phase:?}");
    }
    let idle = Supervision {
        phase: ExitPhase::Idle,
        wanted: true,
        reason_set: false,
    };
    assert!(idle.allowed());
    assert!(!Supervision {
        wanted: false,
        ..idle
    }
    .allowed());
    assert!(!Supervision {
        reason_set: true,
        ..idle
    }
    .allowed());
    let coordinator = ExitCoordinator::new();
    coordinator.claim(ExitReason::UserQuit);
    assert!(!coordinator.supervision_allowed());
}

#[test]
fn a_failed_update_returns_the_app_to_a_running_runtime() {
    for verdict in [
        DrainVerdict::Drained,
        DrainVerdict::Failed(StopFailureCategory::Unknown),
        DrainVerdict::OwnershipUnknown,
    ] {
        let coordinator = ExitCoordinator::new();
        coordinator.set_tray(TrayAvailability::Available);
        assert_eq!(
            coordinator.claim_drain(ExitReason::CoordinatedRestart),
            Some(ExitReason::CoordinatedRestart)
        );
        coordinator.finish_drain(verdict);
        let left = coordinator.phase();
        assert_eq!(
            coordinator.abort_restart(),
            Some(AbortedRestart {
                phase: left,
                runtime_was_wanted: true,
            })
        );
        assert_eq!(coordinator.phase(), ExitPhase::Idle);
        // A bare close hides again instead of quitting out of a terminal phase.
        assert_eq!(coordinator.decision(), ExitDecision::Hide);
        assert!(coordinator.supervision_allowed());
        assert!(coordinator.begin_spawn());
    }
}

#[test]
fn a_failed_update_preserves_a_completed_tray_stop() {
    let coordinator = ExitCoordinator::new();
    coordinator.set_tray(TrayAvailability::Available);
    assert!(coordinator.begin_stop());
    assert_eq!(coordinator.finish_stop(), None);
    assert!(!coordinator.supervision().wanted);

    assert_eq!(
        coordinator.claim_drain(ExitReason::CoordinatedRestart),
        Some(ExitReason::CoordinatedRestart)
    );
    coordinator.finish_drain(DrainVerdict::Drained);
    assert_eq!(
        coordinator.abort_restart(),
        Some(AbortedRestart {
            phase: ExitPhase::Drained,
            runtime_was_wanted: false,
        })
    );
    assert_eq!(coordinator.phase(), ExitPhase::Idle);
    assert_eq!(coordinator.decision(), ExitDecision::Hide);
    assert!(!coordinator.supervision_allowed());
}

#[test]
fn only_an_unfinished_drain_names_the_tray_stop_and_that_stop_outlasts_another_failure() {
    let drain_failed = RestartReadiness::DrainFailed(StopFailureCategory::Unknown);
    assert_eq!(
        drain_failed.recovery(true),
        Some("Choose Stop proxy in the tray menu, then select Install update again.")
    );
    // Without a tray there is no Stop item to name.
    assert_eq!(drain_failed.recovery(false), None);
    for readiness in [
        RestartReadiness::Ready,
        RestartReadiness::ServicePreparationFailed,
        RestartReadiness::OwnershipUnknown,
        RestartReadiness::Busy,
    ] {
        assert_eq!(readiness.recovery(true), None);
        assert_eq!(readiness.recovery(false), None);
    }

    // The step holds only if the tray's Stop keeps the supervisor from bringing the old
    // runtime back, even when the install that follows fails to drain once more (#9674).
    let coordinator = ExitCoordinator::new();
    coordinator.set_tray(TrayAvailability::Available);
    assert!(coordinator.begin_stop());
    assert_eq!(coordinator.finish_stop(), None);
    assert_eq!(
        coordinator.claim_drain(ExitReason::CoordinatedRestart),
        Some(ExitReason::CoordinatedRestart)
    );
    coordinator.finish_drain(DrainVerdict::Failed(StopFailureCategory::Unknown));
    assert_eq!(
        coordinator.abort_restart(),
        Some(AbortedRestart {
            phase: ExitPhase::DrainFailed,
            runtime_was_wanted: false,
        })
    );
    assert!(!coordinator.supervision_allowed());
}

#[test]
fn an_update_during_a_stop_or_a_start_is_refused_and_leaves_nothing_to_run_later() {
    // Following the recovery, Install can land while the tray's Stop is still running. An
    // update deferred there would be run by finish_stop as a restart that installs nothing.
    let coordinator = ExitCoordinator::new();
    assert!(coordinator.begin_stop());
    assert_eq!(coordinator.claim_restart_drain(), None);
    assert_eq!(coordinator.phase(), ExitPhase::Stopping);
    assert_eq!(coordinator.abort_restart(), None);
    assert_eq!(coordinator.finish_stop(), None);
    assert_eq!(coordinator.phase(), ExitPhase::Idle);
    // Once the stop is done, the retried install claims the drain as before.
    assert_eq!(
        coordinator.claim_restart_drain(),
        Some(ExitReason::CoordinatedRestart)
    );

    // The same holds while a runtime is starting, and the start keeps the wish for a runtime.
    let starting = ExitCoordinator::new();
    assert!(starting.begin_spawn());
    assert_eq!(starting.claim_restart_drain(), None);
    assert_eq!(starting.finish_spawn(), None);
    assert!(starting.supervision().wanted);

    // A quit still waits for the stop and runs after it.
    let quitting = ExitCoordinator::new();
    assert!(quitting.begin_stop());
    assert_eq!(quitting.claim_drain(ExitReason::UserQuit), None);
    assert_eq!(quitting.finish_stop(), Some(ExitReason::UserQuit));
}

#[test]
fn a_startup_retry_during_an_update_drain_is_not_overwritten_by_abort() {
    let coordinator = ExitCoordinator::new();
    coordinator.set_tray(TrayAvailability::Available);
    assert!(coordinator.begin_stop());
    assert_eq!(coordinator.finish_stop(), None);
    assert!(!coordinator.supervision().wanted);

    assert_eq!(
        coordinator.claim_drain(ExitReason::CoordinatedRestart),
        Some(ExitReason::CoordinatedRestart)
    );
    coordinator.resume();
    // The ending claim still prevents supervision until the failed update is handed back.
    assert!(!coordinator.supervision_allowed());
    coordinator.finish_drain(DrainVerdict::Drained);
    assert_eq!(
        coordinator.abort_restart(),
        Some(AbortedRestart {
            phase: ExitPhase::Drained,
            runtime_was_wanted: true,
        })
    );
    assert!(coordinator.supervision_allowed());
}

#[test]
fn a_retry_between_update_attempts_survives_the_second_claim() {
    let coordinator = ExitCoordinator::new();
    coordinator.set_tray(TrayAvailability::Available);
    assert!(coordinator.begin_stop());
    assert_eq!(coordinator.finish_stop(), None);

    assert_eq!(
        coordinator.claim_drain(ExitReason::CoordinatedRestart),
        Some(ExitReason::CoordinatedRestart)
    );
    coordinator.finish_drain(DrainVerdict::Drained);
    coordinator.resume();
    // The next install attempt finds the drain settled and clears `wanted` again.
    assert_eq!(
        coordinator.claim_drain(ExitReason::CoordinatedRestart),
        None
    );
    assert_eq!(
        coordinator.abort_restart(),
        Some(AbortedRestart {
            phase: ExitPhase::Drained,
            runtime_was_wanted: true,
        })
    );
    assert!(coordinator.supervision_allowed());
}

#[test]
fn a_quit_or_a_drain_in_flight_is_never_aborted() {
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::UserQuit);
    coordinator.finish_drain(DrainVerdict::Drained);
    assert_eq!(coordinator.abort_restart(), None);
    assert_eq!(coordinator.phase(), ExitPhase::Drained);
    assert_eq!(coordinator.decision(), ExitDecision::Proceed);
    // A restart still draining belongs to whoever runs it.
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::CoordinatedRestart);
    assert_eq!(coordinator.abort_restart(), None);
    assert_eq!(coordinator.phase(), ExitPhase::Draining);
}
#[test]
fn a_bare_gesture_hides_when_there_is_a_tray_to_come_back_from() {
    assert_eq!(decide(ExitPhase::Idle, None, true), ExitDecision::Hide);
}
#[test]
fn a_bare_gesture_quits_through_the_drain_when_there_is_no_tray() {
    assert_eq!(
        decide(ExitPhase::Idle, None, false),
        ExitDecision::Drain(ExitReason::UserQuit)
    );
}
#[test]
fn an_explicit_quit_drains_even_though_a_tray_exists() {
    assert_eq!(
        decide(ExitPhase::Idle, Some(ExitReason::UserQuit), true),
        ExitDecision::Drain(ExitReason::UserQuit)
    );
}

#[test]
fn every_in_flight_phase_holds_the_exit() {
    for phase in [
        ExitPhase::Spawning,
        ExitPhase::Stopping,
        ExitPhase::Draining,
    ] {
        assert_eq!(
            decide(phase, Some(ExitReason::UserQuit), true),
            ExitDecision::Wait
        );
        assert_eq!(decide(phase, None, false), ExitDecision::Wait);
    }
}
#[test]
fn only_a_reported_drain_lets_the_process_end() {
    assert_eq!(
        decide(ExitPhase::Drained, Some(ExitReason::UserQuit), true),
        ExitDecision::Proceed
    );
}

#[test]
fn a_quit_tolerates_a_failed_drain_and_a_restart_refuses_it() {
    for phase in [ExitPhase::DrainFailed, ExitPhase::OwnershipUnknown] {
        assert_eq!(
            decide(phase, Some(ExitReason::UserQuit), true),
            ExitDecision::Proceed
        );
        assert_eq!(
            decide(phase, Some(ExitReason::CoordinatedRestart), true),
            ExitDecision::Refuse
        );
    }
}
#[test]
fn a_failed_drain_is_not_recorded_as_a_drain() {
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::CoordinatedRestart);
    coordinator.finish_drain(DrainVerdict::Failed(StopFailureCategory::Unknown));
    assert_eq!(coordinator.phase(), ExitPhase::DrainFailed);
    // The restart that asked for it does not get to proceed on that.
    assert_eq!(coordinator.decision(), ExitDecision::Refuse);
}
#[test]
fn an_unidentified_runtime_is_its_own_state() {
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::CoordinatedRestart);
    coordinator.finish_drain(DrainVerdict::OwnershipUnknown);
    assert_eq!(coordinator.phase(), ExitPhase::OwnershipUnknown);
    assert_eq!(coordinator.decision(), ExitDecision::Refuse);
}

#[test]
fn a_refused_restart_can_be_tried_again() {
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::CoordinatedRestart);
    coordinator.finish_drain(DrainVerdict::Failed(StopFailureCategory::Unknown));
    // The update stayed pending, so pressing Install again runs the stop again rather than
    // finding the app permanently unable to try.
    assert_eq!(
        coordinator.claim_drain(ExitReason::CoordinatedRestart),
        Some(ExitReason::CoordinatedRestart)
    );
    assert_eq!(coordinator.phase(), ExitPhase::Draining);
    coordinator.finish_drain(DrainVerdict::Drained);
    assert_eq!(coordinator.decision(), ExitDecision::Proceed);
}

#[test]
fn a_successful_drain_is_not_re_entered() {
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::UserQuit);
    coordinator.finish_drain(DrainVerdict::Drained);
    assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
}

#[test]
fn the_first_claimed_reason_wins_the_drain() {
    let coordinator = ExitCoordinator::new();
    coordinator.claim(ExitReason::UserQuit);
    assert_eq!(
        coordinator.claim_drain(ExitReason::CoordinatedRestart),
        Some(ExitReason::UserQuit)
    );
    assert_eq!(coordinator.phase(), ExitPhase::Draining);
}

#[test]
fn only_one_caller_owns_the_drain() {
    let coordinator = ExitCoordinator::new();
    assert_eq!(
        coordinator.claim_drain(ExitReason::UserQuit),
        Some(ExitReason::UserQuit)
    );
    assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
    coordinator.finish_drain(DrainVerdict::Drained);
    assert_eq!(coordinator.phase(), ExitPhase::Drained);
    assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
}

#[test]
fn a_stop_and_a_spawn_both_hold_the_runtime_alone() {
    for begin in [ExitPhase::Spawning, ExitPhase::Stopping] {
        let coordinator = ExitCoordinator::new();
        let started = match begin {
            ExitPhase::Spawning => coordinator.begin_spawn(),
            _ => coordinator.begin_stop(),
        };
        assert!(started);
        assert!(!coordinator.begin_spawn());
        assert!(!coordinator.begin_stop());
        assert_eq!(coordinator.decision(), ExitDecision::Wait);
    }
}

#[test]
fn a_quit_during_a_stop_is_deferred_rather_than_lost() {
    let coordinator = ExitCoordinator::new();
    assert!(coordinator.begin_stop());
    assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
    assert_eq!(coordinator.phase(), ExitPhase::Stopping);
    assert_eq!(coordinator.finish_stop(), Some(ExitReason::UserQuit));
    assert_eq!(coordinator.phase(), ExitPhase::Draining);
    assert_eq!(coordinator.finish_stop(), None);
}

#[test]
fn a_quit_during_a_spawn_is_deferred_rather_than_lost() {
    let coordinator = ExitCoordinator::new();
    assert!(coordinator.begin_spawn());
    assert_eq!(coordinator.decision(), ExitDecision::Wait);
    assert_eq!(coordinator.claim_drain(ExitReason::UserQuit), None);
    assert_eq!(coordinator.finish_spawn(), Some(ExitReason::UserQuit));
    assert_eq!(coordinator.phase(), ExitPhase::Draining);
}

#[test]
fn a_deferred_update_restart_keeps_its_own_reason() {
    let coordinator = ExitCoordinator::new();
    assert!(coordinator.begin_spawn());
    assert_eq!(
        coordinator.claim_drain(ExitReason::CoordinatedRestart),
        None
    );
    assert_eq!(
        coordinator.finish_spawn(),
        Some(ExitReason::CoordinatedRestart)
    );
}

#[test]
fn an_undrained_runtime_is_never_reported_as_ready_to_install_over() {
    assert_eq!(RestartReadiness::Ready.describe(), "the runtime is stopped");
    for refused in [
        RestartReadiness::DrainFailed(StopFailureCategory::Unknown),
        RestartReadiness::ServicePreparationFailed,
        RestartReadiness::OwnershipUnknown,
        RestartReadiness::Busy,
    ] {
        assert_ne!(refused, RestartReadiness::Ready);
        assert!(!refused.describe().is_empty());
    }
}

#[test]
fn the_tray_verdict_replaces_the_platform_assumption() {
    let coordinator = ExitCoordinator::new();
    assert_eq!(
        coordinator.hides_to_tray(),
        TrayAvailability::assumed().hides_to_tray()
    );
    coordinator.set_tray(TrayAvailability::Unavailable);
    assert!(!coordinator.hides_to_tray());
    assert_eq!(
        coordinator.decision(),
        ExitDecision::Drain(ExitReason::UserQuit)
    );
    coordinator.set_tray(TrayAvailability::Available);
    assert_eq!(coordinator.decision(), ExitDecision::Hide);
}
