use super::{
    attach_plan, declined_plan, keeps_update_page, loads_dashboard_on_ready,
    return_ready_dashboard, shows_window, unavailable, waits_on_child, AttachPlan, ConsentState,
    Expiry, LaunchOrigin, Mode, Phase, Progress, Startup, AUTOSTART_FLAG, DEADLINE, PHASES, POLL,
};
use crate::ownership::{Claim, Consent, Owner, Recorded};
use crate::resolve::{Liveness, Port, Resolved, Status, Takeover, VersionRelation, VersionSkew};
use crate::startup_types::CHILD_START_GRACE;
use crate::tray_availability::TrayAvailability;
use std::sync::atomic::Ordering;
use tokio::time::{Duration, Instant};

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

fn answer_for(takeover: Takeover) -> Resolved {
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
        takeover,
        version_skew: None,
        service: None,
        restart_bundled_service: false,
    }
}

fn approved_answer() -> Resolved {
    answer_for(supported())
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

fn remedied(relation: VersionRelation) -> Resolved {
    let mut answer = skewed_answer(
        relation,
        "OpenCodex Desktop is installed, but the running proxy still serves 2.62.0. Run: the-fix",
    );
    if let Some(skew) = answer.version_skew.as_mut() {
        skew.remedy = Some("the-fix".to_owned());
    }
    answer
}

#[test]
fn a_retry_drops_a_prompt_the_run_is_still_waiting_on() {
    let startup = Startup::new();
    let mut receiver = startup.await_consent().expect("no terminal state yet");
    startup.restart();
    assert!(matches!(
        receiver.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Closed)
    ));
}

#[test]
fn an_ask_only_arises_when_the_takeover_can_be_taken() {
    assert!(matches!(
        attach_plan(Consent::Held, &answer_for(supported()), Mode::Launch),
        AttachPlan::Guest(_)
    ));
    assert!(matches!(
        attach_plan(Consent::Refuse, &answer_for(supported()), Mode::Launch),
        AttachPlan::Guest(_)
    ));
    assert!(matches!(
        attach_plan(
            Consent::AskFirstTime,
            &answer_for(supported()),
            Mode::Launch
        ),
        AttachPlan::Ask
    ));
    match attach_plan(Consent::AskAgain, &answer_for(blocked()), Mode::Launch) {
        AttachPlan::Guest(detail) => {
            assert!(detail.contains("managing-cli-unsupported: path uses 2.59.0"))
        }
        _ => panic!("a blocked takeover is not an offer"),
    }
}

#[test]
fn a_newer_runtime_is_never_offered_a_downgrade() {
    for consent in [Consent::AskFirstTime, Consent::AskAgain] {
        match attach_plan(
            consent,
            &skewed_answer(VersionRelation::ProxyNewer, "skew"),
            Mode::Launch,
        ) {
            AttachPlan::Guest(detail) => {
                assert!(detail.contains("newer OpenCodex"));
                assert!(detail.contains("downgrade"));
                assert!(detail.contains("2.62.0"));
                assert!(detail.contains(" (skew)"));
            }
            _ => panic!("a newer runtime must not be offered a downgrade"),
        }
    }
    match attach_plan(
        Consent::AskFirstTime,
        &skewed_answer(VersionRelation::ProxyNewer, "skew"),
        Mode::Recover,
    ) {
        AttachPlan::Guest(detail) => {
            assert!(detail.contains("downgrade"));
            assert!(detail.contains(" (skew)"));
        }
        _ => panic!("a recovery must not prompt"),
    }
}

#[test]
fn an_older_runtime_still_asks_with_the_skew_visible() {
    let answer = skewed_answer(VersionRelation::CliNewer, "CLI 2.61.0 does not match");
    assert!(matches!(
        attach_plan(Consent::AskFirstTime, &answer, Mode::Launch),
        AttachPlan::Ask
    ));
    assert_eq!(answer.skew_warning(), Some("CLI 2.61.0 does not match"));
}

#[test]
fn guest_details_carry_the_skew_warning() {
    let answer = skewed_answer(
        VersionRelation::ProxyNewer,
        "CLI 2.61.0 does not match the running proxy 2.62.0",
    );
    match attach_plan(Consent::Held, &answer, Mode::Launch) {
        AttachPlan::Guest(detail) => {
            assert!(detail.contains("does not match the running proxy"))
        }
        _ => panic!("held consent never asks"),
    }
    match attach_plan(
        Consent::AskAgain,
        &{
            let mut blocked_answer = skewed_answer(
                VersionRelation::ProxyNewer,
                "CLI 2.61.0 does not match the running proxy 2.62.0",
            );
            blocked_answer.takeover = blocked();
            blocked_answer
        },
        Mode::Launch,
    ) {
        AttachPlan::Guest(detail) => {
            assert!(detail.contains("managing-cli-unsupported"));
            assert!(detail.contains("does not match the running proxy"));
        }
        _ => panic!("a blocked takeover is not an offer"),
    }
}

#[test]
fn a_skewed_runtime_with_a_named_fix_is_refused_instead_of_attached() {
    let answer = remedied(VersionRelation::CliNewer);
    let mut blocked_answer = remedied(VersionRelation::CliNewer);
    blocked_answer.takeover = blocked();
    let newer = remedied(VersionRelation::ProxyNewer);
    for (consent, answer, mode) in [
        (Consent::Held, &answer, Mode::Launch),
        (Consent::Refuse, &answer, Mode::Launch),
        (Consent::AskAgain, &blocked_answer, Mode::Launch),
        (Consent::AskFirstTime, &answer, Mode::Recover),
        (Consent::AskFirstTime, &newer, Mode::Launch),
        (Consent::Held, &newer, Mode::Recover),
    ] {
        match attach_plan(consent, answer, mode) {
            AttachPlan::Refuse(detail) => {
                assert!(detail.contains("did not attach"), "{detail}");
                assert!(detail.contains("runs OpenCodex 2.62.0"), "{detail}");
                assert!(detail.contains("bundles 2.61.0"), "{detail}");
                assert!(detail.contains("Run: the-fix"), "{detail}");
            }
            _ => {
                panic!("{consent:?} in {mode:?} must refuse a skewed runtime with a named fix")
            }
        }
    }
    assert!(matches!(
        attach_plan(Consent::AskFirstTime, &answer, Mode::Launch),
        AttachPlan::Ask
    ));
    let declined = declined_plan(&answer).expect_err("a declined skewed takeover refuses");
    assert!(declined.contains("Run: the-fix"));
    assert!(declined_plan(&approved_answer()).is_ok());
}

#[test]
fn without_a_named_fix_or_an_ordered_difference_the_guest_attach_is_kept() {
    match attach_plan(
        Consent::Held,
        &skewed_answer(VersionRelation::CliNewer, "no fix"),
        Mode::Launch,
    ) {
        AttachPlan::Guest(detail) => assert!(detail.contains("(no fix)")),
        _ => panic!("no remedy, no refusal"),
    }
    for relation in [
        VersionRelation::Incomparable,
        VersionRelation::Unknown,
        VersionRelation::Match,
    ] {
        let answer = remedied(relation);
        assert!(matches!(
            attach_plan(Consent::Held, &answer, Mode::Launch),
            AttachPlan::Guest(_)
        ));
        assert!(declined_plan(&answer).is_ok());
    }
}

#[test]
fn a_recovery_never_asks_and_attaches_as_a_guest() {
    for consent in [Consent::AskFirstTime, Consent::AskAgain] {
        match attach_plan(consent, &answer_for(supported()), Mode::Recover) {
            AttachPlan::Guest(detail) => assert!(detail.contains("guest")),
            _ => panic!("a recovery must not prompt"),
        }
        assert!(matches!(
            attach_plan(consent, &answer_for(supported()), Mode::Launch),
            AttachPlan::Ask
        ));
    }
    let startup = Startup::new();
    assert_eq!(startup.mode(), Mode::Launch);
    startup.recovering.store(true, Ordering::SeqCst);
    assert_eq!(startup.mode(), Mode::Recover);
}

#[test]
fn not_having_started_is_not_a_step_of_the_run() {
    assert!(!PHASES.contains(&Phase::NotStarted));
    assert_eq!(Phase::from_id(Phase::NotStarted.id()), None);
    for phase in PHASES {
        assert_eq!(Phase::from_id(phase.id()), Some(phase));
    }
}

#[test]
fn a_sequence_that_has_not_run_says_so() {
    let startup = Startup::new();
    assert_eq!(startup.latest().phase, Phase::NotStarted.id());
    assert!(!startup.latest().can_retry);
    assert!(!startup.settled());
}

#[test]
fn the_snapshot_never_answers_with_nothing() {
    let progress = unavailable();
    assert_eq!(progress.phase, Phase::Failed.id());
    assert!(progress.can_retry);
    assert!(progress.detail.is_some());
    assert!(progress
        .diagnostic
        .is_some_and(|text| text.contains("reason:")));
}

#[test]
fn only_a_terminal_state_settles_a_run() {
    let startup = Startup::new();
    let mut running = Progress::new(Phase::Waiting, 1);
    startup.publish(&mut running, None);
    assert!(!startup.settled());
    let mut done = Progress::new(Phase::Ready, 2);
    startup.publish(&mut done, None);
    assert!(startup.settled());
}

#[test]
fn only_the_autostart_argument_marks_a_login_launch() {
    let user = ["/Applications/OpenCodex.app".to_owned()];
    assert_eq!(
        LaunchOrigin::from_args(user.into_iter()),
        LaunchOrigin::User
    );
    let login = [
        "/Applications/OpenCodex.app".to_owned(),
        AUTOSTART_FLAG.to_owned(),
    ];
    assert_eq!(
        LaunchOrigin::from_args(login.into_iter()),
        LaunchOrigin::Autostart
    );
}

#[test]
fn a_manual_launch_always_shows_the_window() {
    assert!(shows_window(
        LaunchOrigin::User,
        TrayAvailability::Available
    ));
    assert!(shows_window(
        LaunchOrigin::User,
        TrayAvailability::Unavailable
    ));
}

#[test]
fn only_a_hidden_login_launch_defers_the_full_dashboard() {
    assert!(loads_dashboard_on_ready(LaunchOrigin::User, false, false));
    assert!(loads_dashboard_on_ready(LaunchOrigin::User, true, false));
    assert!(loads_dashboard_on_ready(
        LaunchOrigin::Autostart,
        true,
        false
    ));
    assert!(!loads_dashboard_on_ready(
        LaunchOrigin::Autostart,
        false,
        false
    ));
    assert!(loads_dashboard_on_ready(
        LaunchOrigin::Autostart,
        false,
        true
    ));
}

#[test]
fn a_recovery_leaves_the_update_page_where_it_is() {
    assert!(keeps_update_page(Mode::Recover, true));
    assert!(!keeps_update_page(Mode::Recover, false));
    assert!(!keeps_update_page(Mode::Launch, true));
    assert!(!keeps_update_page(Mode::Launch, false));
}

#[test]
fn a_run_waits_on_a_child_still_starting_and_not_on_one_that_never_will() {
    assert!(!waits_on_child(None));
    assert!(waits_on_child(Some(Duration::ZERO)));
    assert!(waits_on_child(Some(Duration::from_secs(65))));
    assert!(!waits_on_child(Some(CHILD_START_GRACE)));
}

#[test]
fn settings_page_return_opens_a_ready_dashboard_and_retries_refused_navigation() {
    assert_eq!(
        return_ready_dashboard(Some("http://127.0.0.1:10100/#/usage"), |_| false).unwrap_err(),
        "dashboard could not be opened"
    );
    let mut visited = None;
    assert!(
        return_ready_dashboard(Some("http://127.0.0.1:10100/#/usage"), |url| {
            visited = Some(url.to_owned());
            true
        })
        .is_ok()
    );
    assert_eq!(visited.as_deref(), Some("http://127.0.0.1:10100/#/usage"));
}

#[test]
fn settings_page_return_without_a_ready_dashboard_opens_the_bundled_startup_page() {
    assert_eq!(
        return_ready_dashboard(None, |_| false).unwrap_err(),
        "dashboard could not be opened"
    );
    let mut visited = None;
    assert!(return_ready_dashboard(None, |url| {
        visited = Some(url.to_owned());
        true
    })
    .is_ok());
    let expected = if cfg!(target_os = "windows") {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    };
    assert_eq!(visited.as_deref(), Some(expected));
}

#[test]
fn a_login_launch_hides_only_where_there_is_a_tray_to_hide_in() {
    assert!(!shows_window(
        LaunchOrigin::Autostart,
        TrayAvailability::Available
    ));
    assert!(shows_window(
        LaunchOrigin::Autostart,
        TrayAvailability::Unavailable
    ));
}

#[test]
fn registration_runs_before_the_runtime_is_touched() {
    let order: Vec<&str> = PHASES.iter().map(|phase| phase.id()).collect();
    let registering = order.iter().position(|id| *id == "registering").unwrap();
    for later in ["resolving", "probing", "starting", "waiting"] {
        assert!(registering < order.iter().position(|id| *id == later).unwrap());
    }
}

#[test]
fn every_phase_has_a_distinct_identifier_and_a_label() {
    let mut ids: Vec<&str> = PHASES.iter().map(|phase| phase.id()).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), PHASES.len());
    assert!(PHASES.iter().all(|phase| !phase.label().is_empty()));
    assert_eq!(PHASES.iter().filter(|phase| phase.is_terminal()).count(), 2);
    assert!(PHASES.contains(&Phase::Ready));
}

#[test]
fn the_whole_sequence_is_bounded_well_under_the_minute_it_used_to_take() {
    let budgets = [DEADLINE, POLL];
    assert!(budgets
        .iter()
        .all(|budget| *budget <= Duration::from_secs(45)));
    assert!(POLL < DEADLINE);
}

#[test]
fn an_expired_run_publishes_failed_in_the_same_step() {
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    startup.set_deadline(tokio::time::Instant::now() - Duration::from_secs(60));
    match startup.expire_run(
        tokio::time::Instant::now() - Duration::from_secs(60),
        1,
        "expired".to_owned(),
    ) {
        Expiry::Fired(progress) => {
            assert_eq!(progress.phase, Phase::Failed.id());
            assert!(progress.can_retry);
        }
        _ => panic!("an expired deadline with no consent must fire"),
    }
    assert!(startup.settled());
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "again".to_owned()),
        Expiry::Dead
    ));
}

#[test]
fn a_pending_prompt_blocks_expiry_and_the_prompt_still_resolves() {
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    startup.set_deadline(tokio::time::Instant::now() - Duration::from_secs(60));
    let mut receiver = startup.await_consent().expect("no terminal state yet");
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "expired".to_owned()),
        Expiry::Blocked
    ));
    startup.decide_takeover(true);
    assert_eq!(receiver.try_recv(), Ok(true));
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "expired".to_owned()),
        Expiry::Blocked
    ));
    startup.resolve_consent(tokio::time::Instant::now() + Duration::from_secs(60), false);
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "expired".to_owned()),
        Expiry::Waiting(_)
    ));
}

#[test]
fn approved_windows_takeover_has_one_bounded_extended_deadline() {
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    let deadline = Instant::now() - Duration::from_secs(5);
    assert_eq!(startup.resolve_consent(deadline, false), deadline);
    let extended = startup.resolve_consent(deadline, true);
    if cfg!(target_os = "windows") {
        assert_eq!(extended - deadline, Duration::from_secs(60));
        assert!(matches!(
            startup.expire_run(deadline - DEADLINE, 1, "expired".to_owned()),
            Expiry::Waiting(_)
        ));
    } else {
        assert_eq!(extended, deadline);
    }
    startup.resolve_consent(Instant::now() - Duration::from_secs(95), true);
    assert!(matches!(
        startup.expire_run(deadline - DEADLINE, 1, "expired".to_owned()),
        Expiry::Fired(_)
    ));
}

#[test]
fn a_terminal_run_posts_no_prompt() {
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    let mut terminal = Progress::new(Phase::Failed, 1);
    startup.publish(&mut terminal, None);
    assert!(startup.await_consent().is_none());
    assert!(matches!(startup.live().consent, ConsentState::Idle));
}

#[test]
fn a_terminal_state_is_not_moved_by_a_late_report() {
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    startup.set_deadline(tokio::time::Instant::now() - Duration::from_secs(60));
    match startup.expire_run(
        tokio::time::Instant::now() - Duration::from_secs(60),
        1,
        "expired".to_owned(),
    ) {
        Expiry::Fired(progress) => assert_eq!(progress.phase, Phase::Failed.id()),
        _ => panic!("an expired deadline with no consent must fire"),
    }
    let mut late = Progress::new(Phase::Probing, 2);
    assert!(!startup.publish(&mut late, None));
    assert_eq!(startup.latest().phase, Phase::Failed.id());
    assert!(startup.await_consent().is_none());
    let mut ready = Progress::new(Phase::Ready, 3);
    assert!(!startup.publish(&mut ready, None));
    assert_eq!(startup.latest().phase, Phase::Failed.id());
}

#[test]
fn expiry_waits_for_an_accepted_report_to_be_dispatched() {
    let startup = Startup::new();
    startup.generation.store(1, Ordering::SeqCst);
    startup.set_deadline(Instant::now() - Duration::from_secs(60));
    let events = std::sync::Mutex::new(Vec::new());
    let (checked_tx, checked_rx) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        startup.with_reporting(|| {
            let mut progress = Progress::new(Phase::Probing, 1);
            assert!(startup.publish(&mut progress, None));
            let startup = &startup;
            let events = &events;
            scope.spawn(move || {
                assert!(matches!(
                    startup.reporting.try_lock(),
                    Err(std::sync::TryLockError::WouldBlock)
                ));
                checked_tx.send(()).unwrap();
                startup.with_reporting(|| {
                    match startup.expire_run(Instant::now(), 1, "expired".to_owned()) {
                        Expiry::Fired(progress) => events.lock().unwrap().push(progress.phase),
                        _ => panic!("the unblocked expiry must publish failure"),
                    }
                });
            });
            checked_rx.recv().unwrap();
            events.lock().unwrap().push(progress.phase);
        });
    });
    assert_eq!(
        *events.lock().unwrap(),
        vec![Phase::Probing.id(), Phase::Failed.id()]
    );
}

#[test]
fn a_superseded_guard_reports_nothing() {
    let startup = Startup::new();
    startup.generation.store(2, Ordering::SeqCst);
    startup.set_deadline(tokio::time::Instant::now() - Duration::from_secs(60));
    assert!(matches!(
        startup.expire_run(tokio::time::Instant::now(), 1, "expired".to_owned()),
        Expiry::Dead
    ));
}
