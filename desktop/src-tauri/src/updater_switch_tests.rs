//! Changing the update channel against everything else that can offer or install an update.

use super::{CheckGeneration, DesktopUpdateState, InstallClaim, UiProjection};
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};

const PREVIEW: &str = "2.102.0-preview.20261228.1";

/// The state a change of channel, `check_and_show` and `install_pending` share, with the real gate and snapshot.
struct App {
    gate: CheckGeneration,
    installing: AtomicBool,
    update_pending: AtomicBool,
    snapshot: DesktopUpdateState,
    pending: RefCell<Option<&'static str>>,
}

impl App {
    fn offering_a_preview() -> Self {
        let app = Self {
            gate: CheckGeneration::default(),
            installing: AtomicBool::new(false),
            update_pending: AtomicBool::new(false),
            snapshot: DesktopUpdateState::new("2.101.0".into()),
            pending: RefCell::new(None),
        };
        let check = app.begin_check().unwrap();
        assert!(app.finish_check(check, PREVIEW));
        app
    }

    fn begin_check(&self) -> Option<u64> {
        self.gate
            .begin_if_not_installing(&self.installing, || self.snapshot.retain_phase("checking"))
            .map(|(generation, _)| generation)
    }

    fn finish_check(&self, generation: u64, found: &'static str) -> bool {
        self.gate
            .apply_if_current(generation, || {
                *self.pending.borrow_mut() = Some(found);
                self.snapshot
                    .publish("available", Some(found.into()), Some(1));
                self.update_pending.store(true, Ordering::Release);
                self.gate.queue_ui(UiProjection::Available(found.into()));
            })
            .is_some()
    }

    fn switch(&self, saved: bool) -> bool {
        self.gate.change_channel(
            &self.installing,
            || saved,
            || {
                *self.pending.borrow_mut() = None;
                self.update_pending.store(false, Ordering::Release);
                self.snapshot.withdraw();
            },
        )
    }

    fn fail_check(&self, generation: u64) {
        self.gate
            .apply_if_current(generation, || {
                self.snapshot.retain_phase("error");
                self.gate
                    .queue_failed_check(self.update_pending.load(Ordering::Acquire));
            })
            .unwrap();
    }

    fn claim(&self) -> InstallClaim {
        self.claim_shown(PREVIEW)
    }

    fn claim_shown(&self, shown: &str) -> InstallClaim {
        self.gate.claim_install(
            &self.installing,
            shown,
            || self.pending.borrow().map(str::to_owned),
            || {},
        )
    }

    fn fail_install(&self) {
        self.gate.inspect(|| {
            *self.pending.borrow_mut() = Some(PREVIEW);
            self.installing.store(false, Ordering::Release);
            self.update_pending.store(true, Ordering::Release);
            self.snapshot.retain_phase("install-failed");
            self.gate
                .queue_ui(UiProjection::Retry(PREVIEW.into(), "download failed"));
        });
    }

    fn assert_nothing_is_offered(&self) {
        assert_eq!(*self.pending.borrow(), None);
        assert!(!self.update_pending.load(Ordering::Acquire));
        let snapshot = self.snapshot.tx.borrow().clone();
        assert_eq!((snapshot.latest_version, snapshot.available), (None, false));
        assert!(matches!(
            self.gate.ui.borrow().as_ref().unwrap().projection,
            UiProjection::Unchecked
        ));
        assert_eq!(self.claim(), InstallClaim::NoPending);
    }
}

#[test]
fn opting_out_withdraws_the_preview_even_when_the_next_check_fails() {
    let app = App::offering_a_preview();
    assert!(app.switch(true));
    app.assert_nothing_is_offered();
    let check = app.begin_check().unwrap();
    app.fail_check(check);
    app.assert_nothing_is_offered();
    // The update page reports a failed check for as long as this phase lasts.
    assert_eq!(app.snapshot.tx.borrow().phase, "error");
    assert!(app.switch(true));
    assert_eq!(app.snapshot.tx.borrow().phase, "idle");
}

#[test]
fn a_check_that_began_before_the_opt_out_cannot_publish_after_it() {
    let app = App::offering_a_preview();
    let running = app.begin_check().unwrap();
    assert!(app.switch(true));
    assert!(!app.finish_check(running, PREVIEW));
    app.assert_nothing_is_offered();
}

#[test]
fn the_channel_cannot_change_under_a_claimed_install() {
    let app = App::offering_a_preview();
    assert_eq!(app.claim(), InstallClaim::Claimed);
    assert!(!app.switch(true));
    assert_eq!(*app.pending.borrow(), Some(PREVIEW));
    // The failed install restores its update first, and the opt-out after it clears that again.
    app.fail_install();
    assert!(app.switch(true));
    app.assert_nothing_is_offered();
}

#[test]
fn an_opt_out_before_the_click_leaves_nothing_to_claim() {
    let app = App::offering_a_preview();
    assert!(app.switch(true));
    assert_eq!(app.claim(), InstallClaim::NoPending);
    assert!(!app.installing.load(Ordering::Acquire));
}

#[test]
fn formats_update_menu_label() {
    assert_eq!(super::update_label("2.62.0"), "Install update v2.62.0");
}

#[test]
fn a_click_installs_only_the_version_it_was_made_on() {
    const STABLE: &str = "2.101.1";
    let app = App::offering_a_preview();
    // The person opts out, and the next check finds a stable release before the tray and the page are drawn again.
    assert!(app.switch(true));
    let check = app.begin_check().unwrap();
    assert!(app.finish_check(check, STABLE));
    for seen in [
        super::update_label(PREVIEW),
        super::retry_label(PREVIEW, "download failed"),
    ] {
        let version = crate::tray::offered_version(&seen).unwrap();
        assert_eq!(app.claim_shown(version), InstallClaim::NoPending);
    }
    assert!(!app.installing.load(Ordering::Acquire));
    assert_eq!(*app.pending.borrow(), Some(STABLE));
    let label = super::update_label(STABLE);
    let version = crate::tray::offered_version(&label).unwrap();
    assert_eq!(app.claim_shown(version), InstallClaim::Claimed);
    assert_eq!(crate::tray::offered_version("Install update"), None);
}

#[test]
fn a_choice_that_was_not_saved_changes_nothing() {
    let app = App::offering_a_preview();
    let running = app.begin_check().unwrap();
    assert!(!app.switch(false));
    assert_eq!(*app.pending.borrow(), Some(PREVIEW));
    assert!(app.finish_check(running, PREVIEW));
}

#[test]
fn up_to_date_is_shown_only_after_a_check_found_nothing() {
    let app = App::offering_a_preview();
    assert!(app.switch(true));
    // Neither the change of channel nor a failed check knows whether there is an update.
    app.fail_check(app.begin_check().unwrap());
    app.assert_nothing_is_offered();
    let check = app.begin_check().unwrap();
    app.gate
        .apply_if_current(check, || app.gate.queue_ui(UiProjection::Current))
        .unwrap();
    assert!(matches!(
        app.gate.ui.borrow().as_ref().unwrap().projection,
        UiProjection::Current
    ));
    // A later failure takes the answer back.
    app.fail_check(app.begin_check().unwrap());
    app.assert_nothing_is_offered();
}

#[test]
fn a_failed_check_keeps_an_update_that_is_already_pending() {
    let app = App::offering_a_preview();
    app.fail_check(app.begin_check().unwrap());
    assert!(matches!(
        app.gate.ui.borrow().as_ref().unwrap().projection,
        UiProjection::Available(_)
    ));
    assert_eq!(app.claim(), InstallClaim::Claimed);
}

#[test]
fn a_label_already_being_drawn_is_replaced_and_installs_nothing() {
    let app = App::offering_a_preview();
    let mut worker = app.gate.ui.subscribe();
    let drawing = worker.borrow_and_update().clone().unwrap();
    let mut shown = Vec::new();
    // The worker passed its revision check and is inside the native setter when the person opts out.
    app.gate.apply_ui_projection_if_current(drawing, |view| {
        assert!(app.switch(true));
        assert_eq!(app.claim(), InstallClaim::NoPending);
        shown.push(matches!(view, UiProjection::Available(_)));
    });
    assert!(worker.has_changed().unwrap());
    let next = worker.borrow_and_update().clone().unwrap();
    assert!(app.gate.apply_ui_projection_if_current(next, |view| {
        shown.push(matches!(view, UiProjection::Unchecked));
    }));
    assert_eq!(shown, [true, true]);
}
