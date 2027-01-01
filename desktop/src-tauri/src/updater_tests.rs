use super::{
    after_install_failure, CheckGeneration, DesktopUpdateState, InstallClaim, UiProjection,
};
use crate::exit::{DrainVerdict, ExitCoordinator, ExitDecision, ExitReason};
use crate::runtime_stop::StopFailureCategory;
use crate::tray_availability::TrayAvailability;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};

fn idle_install_gate() -> (CheckGeneration, AtomicBool) {
    (CheckGeneration::default(), AtomicBool::new(false))
}

fn drain_failed() -> super::RestartReadiness {
    super::RestartReadiness::DrainFailed(StopFailureCategory::Unknown)
}

#[test]
fn install_failures_publish_only_the_stage_and_download_advice() {
    use super::{InstallFailure, PackageStep};
    use tauri_plugin_updater::Error;
    let private = "private-updater-detail";
    for (step, error, stage, manual, reason) in [
        (
            PackageStep::Download,
            Error::Network(private.into()),
            "downloaded",
            true,
            "download failed",
        ),
        (
            PackageStep::Download,
            Error::Io(std::io::Error::other(private)),
            "acquire",
            false,
            "package unavailable",
        ),
        (
            PackageStep::Download,
            Error::SignatureUtf8(private.into()),
            "signature",
            false,
            "signature check failed",
        ),
        (
            PackageStep::Install,
            Error::MissingSignedVersion,
            "signature",
            false,
            "signature check failed",
        ),
        (
            PackageStep::Install,
            Error::Io(std::io::Error::other(private)),
            "installer",
            false,
            "installer failed",
        ),
    ] {
        let failure = InstallFailure::package(step, error);
        assert_eq!(
            super::retry_label("2.66.0", failure.retry_reason),
            format!("Retry update v2.66.0 ({reason})")
        );
        let value = serde_json::to_value(failure).unwrap();
        assert!(value["message"].as_str().unwrap().contains(stage));
        assert_eq!(value["manualDownload"], manual);
        assert_eq!(value.as_object().unwrap().len(), 2);
        assert!(!value.to_string().contains(private));
    }
}

#[test]
fn a_failed_install_restarts_the_runtime_only_when_the_drain_had_stopped_it() {
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::CoordinatedRestart);
    coordinator.finish_drain(DrainVerdict::Drained);
    assert!(after_install_failure(&coordinator));
    assert!(coordinator.supervision_allowed());
    assert!(coordinator.begin_spawn());

    // A drain that failed left the runtime serving: back to running, nothing to start.
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::CoordinatedRestart);
    coordinator.finish_drain(DrainVerdict::Failed(StopFailureCategory::Unknown));
    assert!(!after_install_failure(&coordinator));
    assert!(coordinator.supervision_allowed());

    // A quit that took the drain is never turned back into a running app.
    let coordinator = ExitCoordinator::new();
    coordinator.claim_drain(ExitReason::UserQuit);
    coordinator.finish_drain(DrainVerdict::Drained);
    assert!(!after_install_failure(&coordinator));
    assert_eq!(coordinator.decision(), ExitDecision::Proceed);

    // A completed tray Stop remains the person's intent across repeated failed updates.
    let coordinator = ExitCoordinator::new();
    coordinator.set_tray(TrayAvailability::Available);
    assert!(coordinator.begin_stop());
    assert_eq!(coordinator.finish_stop(), None);
    for _ in 0..2 {
        coordinator.claim_drain(ExitReason::CoordinatedRestart);
        coordinator.finish_drain(DrainVerdict::Drained);
        assert!(!after_install_failure(&coordinator));
        assert!(!coordinator.supervision_allowed());
        assert_eq!(coordinator.decision(), ExitDecision::Hide);
    }

    // A newer retry wins over the stopped intent that the update captured at claim time.
    coordinator.claim_drain(ExitReason::CoordinatedRestart);
    coordinator.resume();
    coordinator.finish_drain(DrainVerdict::Drained);
    assert!(after_install_failure(&coordinator));
    assert!(coordinator.supervision_allowed());
}

#[test]
fn desktop_snapshot_serializes_the_bounded_wire_fields() {
    let state = DesktopUpdateState::new("2.61.0".into());
    state.publish("available", Some("2.62.0".into()), Some(1_790_000_000_000));
    let value = serde_json::to_value(state.tx.borrow().clone()).unwrap();
    assert!(uuid::Uuid::parse_str(state.session_id()).is_ok());
    assert_eq!(value["sessionId"], state.session_id());
    assert_eq!(value["currentVersion"], "2.61.0");
    assert_eq!(value["latestVersion"], "2.62.0");
    assert_eq!(value["available"], true);
    assert_eq!(value["checkedAtMs"], 1_790_000_000_000u64);
    assert!(value["checkedAtMs"].as_u64().unwrap() >= 946_684_800_000);
    assert_eq!(value["phase"], "available");
    assert_eq!(value.as_object().unwrap().len(), 6);
}
#[test]
fn wake_preserves_a_snapshot_published_during_notification() {
    let state = DesktopUpdateState::new("2.61.0".into());
    state.publish("checking", None, None);
    state.wake_with_before_notify(|| {
        state.publish("available", Some("2.62.0".into()), Some(123));
    });
    let snapshot = state.tx.borrow();
    assert_eq!(snapshot.phase, "available");
    assert_eq!(snapshot.latest_version.as_deref(), Some("2.62.0"));
    assert_eq!(snapshot.checked_at_ms, Some(123));
}
#[test]
fn wake_notifies_without_changing_the_snapshot() {
    let state = DesktopUpdateState::new("2.61.0".into());
    let mut receiver = state.tx.subscribe();
    let before = serde_json::to_value(receiver.borrow_and_update().clone()).unwrap();
    state.wake();
    assert!(receiver.has_changed().unwrap());
    let after = serde_json::to_value(receiver.borrow_and_update().clone()).unwrap();
    assert_eq!(after, before);
}
#[test]
fn a_delayed_older_none_cannot_clear_a_newer_pending_update() {
    let (checks, installing) = idle_install_gate();
    let (older, _) = checks.begin_if_not_installing(&installing, || {}).unwrap();
    let (newer, _) = checks.begin_if_not_installing(&installing, || {}).unwrap();
    let mut pending: Option<&str> = None;
    let mut phase = "checking";
    assert_eq!(
        checks.apply_if_current(newer, || {
            pending = Some("2.62.0");
            phase = "available";
        }),
        Some(())
    );
    assert_eq!(
        checks.apply_if_current(older, || {
            pending = None;
            phase = "current";
        }),
        None
    );
    assert_eq!(pending, Some("2.62.0"));
    assert_eq!(phase, "available");
    let (third, _) = checks.begin_if_not_installing(&installing, || {}).unwrap();
    assert_eq!(
        checks.apply_if_current(newer, || {
            pending = None;
        }),
        None
    );
    assert_eq!(pending, Some("2.62.0"));
    assert_eq!(
        checks.apply_if_current(third, || {
            pending = None;
        }),
        Some(())
    );
    assert_eq!(pending, None);
}
#[test]
fn checking_publication_rechecks_install_claim_inside_the_gate() {
    let (checks, installing) = idle_install_gate();
    assert_eq!(
        checks.claim_install(&installing, "2.66.0", || Some("2.66.0".into()), || {}),
        InstallClaim::Claimed
    );
    let mut published = false;
    assert_eq!(
        checks.begin_if_not_installing(&installing, || {
            published = true;
        }),
        None
    );
    assert!(!published);
}
#[test]
fn install_claim_has_one_winner_and_can_retry_after_failure() {
    let (gate, installing) = idle_install_gate();
    assert_eq!(
        gate.claim_install(&installing, "2.66.0", || Some("2.66.0".into()), || {}),
        InstallClaim::Claimed
    );
    assert_eq!(gate.install_epoch.load(Ordering::Acquire), 1);
    assert_eq!(
        gate.claim_install(&installing, "2.66.0", || Some("2.66.0".into()), || {}),
        InstallClaim::Busy
    );
    assert_eq!(gate.install_epoch.load(Ordering::Acquire), 1);
    installing.store(false, Ordering::Release);
    assert_eq!(
        gate.claim_install(&installing, "2.66.0", || Some("2.66.0".into()), || {}),
        InstallClaim::Claimed
    );
    assert_eq!(gate.install_epoch.load(Ordering::Acquire), 2);
}

#[test]
fn install_click_without_pending_leaves_in_flight_check_valid() {
    let (gate, installing) = idle_install_gate();
    let (generation, epoch) = gate.begin_if_not_installing(&installing, || {}).unwrap();
    let revision = gate.latest_ui_revision.load(Ordering::Acquire);
    let mut claimed_hook = false;
    assert_eq!(
        gate.claim_install(
            &installing,
            "2.66.0",
            || None,
            || {
                claimed_hook = true;
            }
        ),
        InstallClaim::NoPending
    );
    assert!(!claimed_hook);
    assert!(!installing.load(Ordering::Acquire));
    assert_eq!(gate.install_epoch.load(Ordering::Acquire), 0);
    assert_eq!(gate.latest_ui_revision.load(Ordering::Acquire), revision);
    assert!(gate.epoch_is_current(epoch));
    assert_eq!(
        gate.apply_if_current(generation, || "current"),
        Some("current")
    );
}

#[test]
fn page_check_started_before_tray_check_cannot_override_it_in_either_completion_order() {
    let (gate, installing) = idle_install_gate();
    let mut pending = Some("previous");
    let mut phase = "available";

    let (page, _) = gate
        .begin_if_not_installing(&installing, || {
            phase = "checking";
        })
        .unwrap();
    let (tray, _) = gate
        .begin_if_not_installing(&installing, || {
            phase = "checking";
        })
        .unwrap();
    assert_eq!(
        gate.apply_if_current(page, || {
            pending = None;
            phase = "current";
        }),
        None
    );
    assert_eq!((pending, phase), (Some("previous"), "checking"));
    assert_eq!(
        gate.apply_if_current(tray, || {
            pending = Some("tray");
            phase = "available";
        }),
        Some(())
    );
    assert_eq!((pending, phase), (Some("tray"), "available"));

    let (page, _) = gate
        .begin_if_not_installing(&installing, || {
            phase = "checking";
        })
        .unwrap();
    let (tray, _) = gate
        .begin_if_not_installing(&installing, || {
            phase = "checking";
        })
        .unwrap();
    assert_eq!(
        gate.apply_if_current(tray, || {
            pending = Some("new tray");
            phase = "available";
        }),
        Some(())
    );
    assert_eq!(
        gate.apply_if_current(page, || {
            pending = None;
            phase = "current";
        }),
        None
    );
    assert_eq!((pending, phase), (Some("new tray"), "available"));
}

#[test]
fn install_claim_cannot_land_between_check_guard_and_pending_tray_write() {
    let gate = Arc::new(CheckGeneration::default());
    let installing = Arc::new(AtomicBool::new(false));
    let (generation, epoch) = gate.begin_if_not_installing(&installing, || {}).unwrap();
    let (attempt_tx, attempt_rx) = mpsc::channel();
    let (claimed_tx, claimed_rx) = mpsc::channel();
    let mut pending = None;
    let mut tray_visible = false;

    let claim_thread = gate
        .apply_if_current(generation, || {
            assert!(!installing.load(Ordering::Acquire));
            assert!(gate.epoch_is_current(epoch));
            let claim_gate = Arc::clone(&gate);
            let claim_flag = Arc::clone(&installing);
            let thread = std::thread::spawn(move || {
                attempt_tx.send(()).unwrap();
                claimed_tx
                    .send(claim_gate.claim_install(
                        &claim_flag,
                        "signed update",
                        || Some("signed update".into()),
                        || {},
                    ))
                    .unwrap();
            });
            attempt_rx
                .recv_timeout(std::time::Duration::from_secs(1))
                .unwrap();
            assert_eq!(
                claimed_rx.recv_timeout(std::time::Duration::from_millis(25)),
                Err(mpsc::RecvTimeoutError::Timeout)
            );
            pending = Some("signed update");
            tray_visible = true;
            assert!(!installing.load(Ordering::Acquire));
            thread
        })
        .unwrap();
    assert_eq!((pending, tray_visible), (Some("signed update"), true));
    assert_eq!(
        claimed_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap(),
        InstallClaim::Claimed
    );
    claim_thread.join().unwrap();
    assert!(installing.load(Ordering::Acquire));
    assert!(!gate.epoch_is_current(epoch));
}

#[test]
fn status_read_completes_while_check_ui_setter_is_blocked() {
    let gate = Arc::new(CheckGeneration::default());
    let installing = AtomicBool::new(false);
    let (generation, _) = gate.begin_if_not_installing(&installing, || {}).unwrap();
    let mut pending = None;
    assert_eq!(
        gate.apply_if_current(generation, || {
            pending = Some("signed update");
            gate.queue_ui(UiProjection::Available("2.66.0".into()));
        }),
        Some(())
    );
    let projected = gate.ui.borrow().clone().unwrap();
    let (setter_entered_tx, setter_entered_rx) = mpsc::channel();
    let (status_returned_tx, status_returned_rx) = mpsc::channel();
    let setter_gate = Arc::clone(&gate);
    let setter = std::thread::spawn(move || {
        setter_gate.apply_ui_projection_if_current(projected, |_| {
            setter_entered_tx.send(()).unwrap();
            status_returned_rx
                .recv_timeout(std::time::Duration::from_secs(1))
                .unwrap();
        })
    });
    setter_entered_rx
        .recv_timeout(std::time::Duration::from_secs(1))
        .unwrap();
    let read_gate = Arc::clone(&gate);
    let (read_tx, read_rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        read_tx.send(read_gate.inspect(|| "available")).unwrap();
    });
    assert_eq!(
        read_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap(),
        "available"
    );
    status_returned_tx.send(()).unwrap();
    reader.join().unwrap();
    assert!(setter.join().unwrap());
    assert_eq!(pending, Some("signed update"));
}

#[test]
fn superseded_ui_projection_never_enters_its_setter() {
    let gate = CheckGeneration::default();
    gate.inspect(|| gate.queue_ui(UiProjection::Current));
    let old = gate.ui.borrow().clone().unwrap();
    gate.inspect(|| gate.queue_ui(UiProjection::Available("2.66.0".into())));
    let newest = gate.ui.borrow().clone().unwrap();
    assert!(!gate.apply_ui_projection_if_current(old, |_| panic!("stale setter ran")));
    let mut applied = false;
    assert!(gate.apply_ui_projection_if_current(newest, |_| applied = true));
    assert!(applied);
}

#[test]
fn service_preparation_failure_keeps_the_installer_blocked_without_claiming_a_live_runtime() {
    let failure =
        super::InstallFailure::restart(super::RestartReadiness::ServicePreparationFailed, true);
    assert_eq!(
        failure.retry_reason,
        "background service preparation failed"
    );
    let page = serde_json::to_value(failure).unwrap();
    assert_eq!(page["manualDownload"], false);
    assert_eq!(page["message"], "The update was downloaded and verified, but background service preparation failed. Installation has not started.");
    assert_eq!(page.as_object().unwrap().len(), 2);
}

#[test]
fn a_failed_cleanup_names_the_tray_stop_recovery() {
    // #9674: the proxy stopped but its client cleanup failed. The tray retry keeps the short
    // reason; the page adds the one step the app offers, and no manual installer.
    let readiness = super::RestartReadiness::DrainFailed(StopFailureCategory::SharedTeardownFailed);
    let failure = super::InstallFailure::restart(readiness, true);
    assert_eq!(failure.retry_reason, readiness.describe());
    let page = serde_json::to_value(failure).unwrap();
    assert_eq!(page["message"], "The update was downloaded and verified, but the proxy stopped and client configuration cleanup failed, so clients may still point at the stopped proxy. Installation has not started. Choose Stop proxy in the tray menu, then select Install update again.");
    assert_eq!(page["manualDownload"], false);
    assert_eq!(page.as_object().unwrap().len(), 2);
    // A session without a tray keeps the plain refusal: there is no Stop item to name.
    let trayless = super::InstallFailure::restart(readiness, false);
    assert_eq!(serde_json::to_value(trayless).unwrap()["message"], "The update was downloaded and verified, but the proxy stopped and client configuration cleanup failed, so clients may still point at the stopped proxy. Installation has not started.");
    // The step names controls that exist: the tray's Stop item and the page's install button.
    assert!(include_str!("tray.rs").contains(r#""stop-proxy", "Stop proxy""#));
    assert!(include_str!("../../ui/update.html").contains(">Install update</button>"));
}

#[test]
fn rediscovering_the_failed_version_keeps_its_reason_until_retry() {
    let (gate, installing) = idle_install_gate();
    let failure = super::InstallFailure::restart(drain_failed(), true);
    assert_eq!(failure.retry_reason, "the runtime did not stop");
    assert!(!failure.manual_download);
    gate.inspect(|| gate.queue_ui(UiProjection::Retry("2.66.0".into(), failure.retry_reason)));
    // The worker consumed this update while the native menu was unavailable.
    let mut receiver = gate.ui.subscribe();
    let missed = receiver.borrow_and_update().clone().unwrap();
    gate.inspect(|| gate.queue_ui(UiProjection::Available("2.66.0".into())));
    assert!(
        receiver.has_changed().unwrap(),
        "recheck must refresh the tray"
    );
    let retry = receiver.borrow_and_update().clone().unwrap();
    assert!(!gate.apply_ui_projection_if_current(missed, |_| panic!("stale retry")));
    assert!(gate.apply_ui_projection_if_current(retry.clone(), |view| {
        assert!(matches!(
            view,
            UiProjection::Retry(_, "the runtime did not stop")
        ));
    }));
    assert_eq!(
        gate.claim_install(&installing, "2.66.0", || Some("2.66.0".into()), || {}),
        InstallClaim::Claimed
    );
    assert!(!gate.apply_ui_projection_if_current(retry, |_| panic!("stale retry")));
    assert!(matches!(
        gate.ui.borrow().as_ref().unwrap().projection,
        UiProjection::Installing(_)
    ));
}

#[test]
fn a_new_version_or_no_update_replaces_the_failed_install() {
    let gate = CheckGeneration::default();
    for next in [
        UiProjection::Available("2.67.0".into()),
        UiProjection::Current,
    ] {
        gate.inspect(|| gate.queue_ui(UiProjection::Retry("2.66.0".into(), "download failed")));
        let retry = gate.ui.borrow().clone().unwrap();
        gate.inspect(|| gate.queue_ui(next));
        assert!(!gate.apply_ui_projection_if_current(retry, |_| panic!("stale retry")));
        let newest = gate.ui.borrow().clone().unwrap();
        assert!(gate.apply_ui_projection_if_current(newest, |view| {
            assert!(matches!(
                view,
                UiProjection::Available(_) | UiProjection::Current
            ));
        }));
    }
}
