use crate::{
    exit::{AbortedRestart, ExitCoordinator, ExitPhase, RestartReadiness},
    logging, tray,
    updater_channel::{self, Channel, DownloadFailure},
};
use serde::Serialize;
use serde_json::to_value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::Update;
use tokio::sync::watch;
use uuid::Uuid;

#[derive(Clone)]
pub enum UiProjection {
    Available(String),
    Retry(String, &'static str),
    Current,
    /// No update is known, and the last check failed or none has answered since the channel changed.
    Unchecked,
    Installing(String),
}

#[derive(Clone)]
struct UiUpdate {
    revision: u64,
    projection: UiProjection,
}

pub struct CheckGeneration {
    latest_started: AtomicU64,
    install_epoch: AtomicU64,
    application: Mutex<()>,
    latest_ui_revision: AtomicU64,
    ui: watch::Sender<Option<UiUpdate>>,
}

impl Default for CheckGeneration {
    fn default() -> Self {
        let (ui, _) = watch::channel(None);
        Self {
            latest_started: AtomicU64::new(0),
            install_epoch: AtomicU64::new(0),
            application: Mutex::new(()),
            latest_ui_revision: AtomicU64::new(0),
            ui,
        }
    }
}

impl CheckGeneration {
    pub fn begin_if_not_installing(
        &self,
        installing: &std::sync::atomic::AtomicBool,
        publish_checking: impl FnOnce(),
    ) -> Option<(u64, u64)> {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if installing.load(Ordering::Acquire) {
            return None;
        }
        let generation = self.latest_started.fetch_add(1, Ordering::AcqRel) + 1;
        let epoch = self.install_epoch.load(Ordering::Acquire);
        publish_checking();
        Some((generation, epoch))
    }

    /// Claim the pending update if it is still the version the person was `shown`.
    pub fn claim_install(
        &self,
        installing: &std::sync::atomic::AtomicBool,
        shown: &str,
        pending_version: impl FnOnce() -> Option<String>,
        on_claim: impl FnOnce(),
    ) -> InstallClaim {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if installing.load(Ordering::Acquire) {
            return InstallClaim::Busy;
        }
        let Some(version) = pending_version().filter(|version| version == shown) else {
            return InstallClaim::NoPending;
        };
        if installing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return InstallClaim::Busy;
        }
        self.install_epoch.fetch_add(1, Ordering::AcqRel);
        self.latest_ui_revision.fetch_add(1, Ordering::AcqRel);
        on_claim();
        self.queue_ui(UiProjection::Installing(version));
        InstallClaim::Claimed
    }

    /// Change the update channel, in one step with everything that could still offer the old channel's release: running
    /// checks become stale and `withdraw` clears the pending update. Refused while an update is installing, so an
    /// installation always ends on the channel it was claimed under.
    pub fn change_channel(
        &self,
        installing: &std::sync::atomic::AtomicBool,
        save: impl FnOnce() -> bool,
        withdraw: impl FnOnce(),
    ) -> bool {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if installing.load(Ordering::Acquire) || !save() {
            return false;
        }
        self.latest_started.fetch_add(1, Ordering::AcqRel);
        withdraw();
        self.queue_ui(UiProjection::Unchecked);
        true
    }

    pub fn epoch_is_current(&self, epoch: u64) -> bool {
        self.install_epoch.load(Ordering::Acquire) == epoch
    }

    pub fn apply_if_current<T>(&self, generation: u64, apply: impl FnOnce() -> T) -> Option<T> {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.latest_started.load(Ordering::Acquire) != generation {
            return None;
        }
        Some(apply())
    }

    pub fn inspect<T>(&self, read: impl FnOnce() -> T) -> T {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        read()
    }

    // A failed check found nothing out. An update that is already pending stays on offer.
    fn queue_failed_check(&self, update_pending: bool) {
        if !update_pending {
            self.queue_ui(UiProjection::Unchecked);
        }
    }

    // Call only inside application/inspect. This is an in-memory send, never a Tauri setter.
    fn queue_ui(&self, projection: UiProjection) {
        // Reapply even an unchanged retry label: the last native setter may have
        // missed the menu. Drop the watch borrow before sending the new revision.
        let projection = {
            let last = self.ui.borrow();
            match (&projection, last.as_ref().map(|u| &u.projection)) {
                (
                    UiProjection::Available(version),
                    Some(retry @ UiProjection::Retry(failed, _)),
                ) if failed == version => retry.clone(),
                _ => projection,
            }
        };
        let revision = self.latest_ui_revision.fetch_add(1, Ordering::AcqRel) + 1;
        self.ui.send_replace(Some(UiUpdate {
            revision,
            projection,
        }));
    }

    fn apply_ui_projection_if_current(
        &self,
        update: UiUpdate,
        apply: impl FnOnce(UiProjection),
    ) -> bool {
        if update.revision != self.latest_ui_revision.load(Ordering::Acquire) {
            return false;
        }
        apply(update.projection);
        true
    }
}

pub fn start_ui_projection_worker(app: AppHandle) {
    let mut receiver = app.state::<CheckGeneration>().ui.subscribe();
    tauri::async_runtime::spawn(async move {
        while receiver.changed().await.is_ok() {
            let Some(update) = receiver.borrow_and_update().clone() else {
                continue;
            };
            app.state::<CheckGeneration>()
                .apply_ui_projection_if_current(update, |projection| match projection {
                    UiProjection::Available(version) => {
                        tray::show_update_available(&app, update_label(&version))
                    }
                    UiProjection::Retry(version, reason) => {
                        tray::show_update_available(&app, retry_label(&version, reason))
                    }
                    UiProjection::Current => tray::show_up_to_date(&app),
                    UiProjection::Unchecked => tray::show_unchecked(&app),
                    UiProjection::Installing(version) => tray::show_installing(&app, &version),
                });
        }
    });
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshot {
    session_id: String,
    current_version: String,
    latest_version: Option<String>,
    available: bool,
    checked_at_ms: Option<u64>,
    phase: &'static str,
}

pub struct DesktopUpdateState {
    session_id: String,
    tx: watch::Sender<DesktopSnapshot>,
}

impl DesktopUpdateState {
    pub fn new(current_version: String) -> Self {
        let session_id = Uuid::new_v4().to_string();
        let (tx, _) = watch::channel(DesktopSnapshot {
            session_id: session_id.clone(),
            current_version,
            latest_version: None,
            available: false,
            checked_at_ms: None,
            phase: "idle",
        });
        Self { session_id, tx }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn publish(&self, phase: &'static str, latest: Option<String>, checked: Option<u64>) {
        let previous = self.tx.borrow().clone();
        let next = DesktopSnapshot {
            session_id: self.session_id.clone(),
            current_version: previous.current_version,
            available: latest.is_some(),
            latest_version: latest,
            checked_at_ms: checked,
            phase,
        };
        self.tx.send_replace(next);
    }

    pub fn retain_phase(&self, phase: &'static str) {
        let previous = self.tx.borrow().clone();
        self.publish(phase, previous.latest_version, previous.checked_at_ms);
    }

    /// Nothing is offered or known any more; a later failed check has no version left to retain.
    pub fn withdraw(&self) {
        self.publish("idle", None, None);
    }

    pub fn wake(&self) {
        self.wake_with_before_notify(|| {});
    }

    fn wake_with_before_notify(&self, before_notify: impl FnOnce()) {
        before_notify();
        self.tx.send_modify(|_| {});
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}

pub fn start_snapshot_publisher(app: AppHandle) {
    let mut receiver = app.state::<DesktopUpdateState>().tx.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            let snapshot = receiver.borrow_and_update().clone();
            crate::window::announce_update_status(&app);
            if let Some(proxy) = app
                .try_state::<crate::AppState>()
                .and_then(|state| state.proxy())
            {
                if let Ok(body) = to_value(&snapshot) {
                    updater_channel::report(updater_channel::channel(&app), body, |body| {
                        let proxy = &proxy;
                        async move { proxy.post_desktop_snapshot(&body).await }
                    })
                    .await;
                }
            }
            if matches!(
                tokio::time::timeout(Duration::from_secs(60), receiver.changed()).await,
                Ok(Err(_))
            ) {
                break;
            }
        }
    });
}

pub struct PendingUpdate(pub Mutex<Option<Update>>);

#[derive(Debug, PartialEq, Eq)]
pub enum InstallClaim {
    Claimed,
    Busy,
    NoPending,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageUpdateStatus {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub available: bool,
    pub installing: bool,
    pub checking: bool,
    pub check_failed: bool,
}

pub fn page_status(app: &AppHandle) -> PageUpdateStatus {
    app.state::<CheckGeneration>().inspect(|| {
        let pending = app.state::<PendingUpdate>();
        let pending = pending
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let latest_version = pending.as_ref().map(|update| update.version.clone());
        let installing = tray::is_installing(app);
        let phase = app.state::<DesktopUpdateState>().tx.borrow().phase;
        PageUpdateStatus {
            current_version: env!("CARGO_PKG_VERSION").to_owned(),
            available: latest_version.is_some(),
            latest_version,
            installing,
            checking: phase == "checking",
            check_failed: phase == "error",
        }
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallFailure {
    message: String,
    manual_download: bool,
    #[serde(skip)]
    retry_reason: &'static str,
    #[serde(skip)]
    diagnostic: Option<String>,
}

enum PackageStep {
    Download,
    Install,
}

impl InstallFailure {
    fn new(message: &'static str) -> Self {
        Self {
            message: message.into(),
            manual_download: false,
            retry_reason: message,
            diagnostic: None,
        }
    }

    fn restart(readiness: RestartReadiness, tray_available: bool) -> Self {
        let reason = readiness.describe();
        let message = format!(
            "The update was downloaded and verified, but {reason}. Installation has not started."
        );
        Self {
            message: match readiness.recovery(tray_available) {
                Some(step) => format!("{message} {step}"),
                None => message,
            },
            ..Self::new(reason)
        }
    }

    fn package(step: PackageStep, error: tauri_plugin_updater::Error) -> Self {
        use tauri_plugin_updater::Error;
        let (message, manual_download, retry_reason) = match (step, &error) {
            (
                _,
                Error::Minisign(_)
                | Error::Base64(_)
                | Error::SignatureUtf8(_)
                | Error::SignedVersionMismatch { .. }
                | Error::MissingSignedVersion,
            ) => (
                "The update package failed signature verification. Installation was blocked.",
                false,
                "signature check failed",
            ),
            (PackageStep::Download, Error::Network(_) | Error::Reqwest(_)) => (
                "The update package could not be downloaded.",
                true,
                "download failed",
            ),
            (PackageStep::Download, _) => (
                "The updater could not acquire the update package.",
                false,
                "package unavailable",
            ),
            (PackageStep::Install, _) => (
                "The platform installer could not install the verified update package.",
                false,
                "installer failed",
            ),
        };
        Self {
            message: message.into(),
            manual_download,
            retry_reason,
            diagnostic: Some(error.to_string()),
        }
    }

    pub fn log(&self) {
        logging::log_once(
            "updater install failed",
            self.diagnostic.as_deref().unwrap_or(&self.message),
        );
    }
}

pub async fn install_pending(
    app: &AppHandle,
    shown: &str,
) -> Result<PageUpdateStatus, InstallFailure> {
    let state = app.state::<tray::TrayState>();
    let gate = app.state::<CheckGeneration>();
    match gate.claim_install(
        &state.installing,
        shown,
        || {
            app.state::<PendingUpdate>()
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_ref()
                .map(|update| update.version.clone())
        },
        || app.state::<DesktopUpdateState>().retain_phase("installing"),
    ) {
        InstallClaim::Claimed => {}
        InstallClaim::Busy => return Err(InstallFailure::new("An update is already installing.")),
        InstallClaim::NoPending => {
            return Err(InstallFailure::new("No update is ready to install."))
        }
    }
    let pending = app.state::<PendingUpdate>();
    let update = pending
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take();
    let Some(update) = update else {
        gate.inspect(|| {
            state.installing.store(false, Ordering::Release);
            app.state::<DesktopUpdateState>().retain_phase("current");
            gate.queue_ui(UiProjection::Current);
        });
        return Err(InstallFailure::new("No update is ready to install."));
    };
    let version = update.version.clone();
    let retry_update = update.clone();
    let result = install(app, update).await;
    if let Err(error) = result {
        gate.inspect(|| {
            let pending = app.state::<PendingUpdate>();
            *pending
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(retry_update);
            state.installing.store(false, Ordering::Release);
            state.update_pending.store(true, Ordering::Release);
            app.state::<DesktopUpdateState>()
                .retain_phase("install-failed");
            gate.queue_ui(UiProjection::Retry(version, error.retry_reason));
        });
        return Err(error);
    }
    state.installing.store(false, Ordering::Release);
    Ok(page_status(app))
}

pub async fn install(app: &AppHandle, update: Update) -> Result<(), InstallFailure> {
    // Download and verify first, and separately from installing. The pinned updater checks the
    // release signature inside `download`, so these bytes are the ones the key signed; nothing has
    // been replaced yet, and a failure here costs only the download.
    let package = updater_channel::download(app, &update)
        .await
        .map_err(|failure| match failure {
            DownloadFailure::Package(error) => InstallFailure::package(PackageStep::Download, error),
            DownloadFailure::Checksum => InstallFailure::new(
                "The update package does not match its published checksum. Installation was blocked.",
            ),
        })?;

    // Then stop the runtime, and confirm it stopped, *before* anything is replaced. Asking for the
    // restart after `install` is the shape that does not work: the pinned Windows installer hands off
    // to the installer process and ends this one, so the call after it is never reached and the
    // update would replace files under a runtime that is still serving. R2 still holds — this is a
    // coordinated restart and not a quit — but the coordination has to finish first.
    let readiness = crate::exit::prepare_restart(app).await;
    if readiness != RestartReadiness::Ready {
        // Not an ending after all: the app goes back to running, so a close hides again, Quit
        // works and Install can be retried. A drain somebody else owns is left alone.
        recover_after_failed_install(app);
        let tray_available = app
            .try_state::<ExitCoordinator>()
            .is_some_and(|coordinator| coordinator.hides_to_tray());
        return Err(InstallFailure::restart(readiness, tray_available));
    }

    if let Err(error) = crate::process_spawn::with_launcher(|| update.install(package)) {
        // The installer returned a failure. The runtime was stopped for an install that did not
        // happen, so the app brings one back instead of sitting drained.
        recover_after_failed_install(app);
        return Err(InstallFailure::package(PackageStep::Install, error));
    }
    // Only reached where the installer returns. On Windows it does not.
    crate::exit::complete_restart(app)
}

/// Hand a failed install back to a running app. True when the drain had already stopped the
/// runtime, so the startup sequence has to bring one back; a drain that failed left it running.
/// Intent captured before the drain and a newer startup retry are both authoritative.
fn after_install_failure(coordinator: &ExitCoordinator) -> bool {
    coordinator.abort_restart()
        == Some(AbortedRestart {
            phase: ExitPhase::Drained,
            runtime_was_wanted: true,
        })
}

fn recover_after_failed_install(app: &AppHandle) {
    let restart = app
        .try_state::<ExitCoordinator>()
        .is_some_and(|coordinator| after_install_failure(&coordinator));
    if restart {
        // Recover, not Launch: nobody is waiting on a prompt, and only a proven absence starts one.
        crate::startup::begin_with(app, crate::startup::Mode::Recover);
    }
}

pub fn update_label(version: &str) -> String {
    format!("Install update v{version}")
}

fn retry_label(version: &str, reason: &'static str) -> String {
    format!("Retry update v{version} ({reason})")
}

pub fn start_background_checks(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        loop {
            let _ = check_and_show(&app).await;
            tokio::time::sleep(std::time::Duration::from_secs(6 * 60 * 60)).await;
        }
    });
}

pub async fn check_and_show(app: &AppHandle) -> Result<(), String> {
    let gate = app.state::<CheckGeneration>();
    let state = app.state::<tray::TrayState>();
    let mut channel = Channel::Stable;
    let Some((generation, epoch)) = gate.begin_if_not_installing(&state.installing, || {
        // Read with the generation: a later change of channel makes this check stale.
        channel = updater_channel::channel(app);
        app.state::<DesktopUpdateState>().retain_phase("checking");
    }) else {
        return Ok(());
    };
    let answer = updater_channel::check(app, channel).await;
    let applied = gate.apply_if_current(generation, || {
        if tray::is_installing(app) || !gate.epoch_is_current(epoch) {
            return Ok(());
        }
        match answer {
            Ok(Some(update)) => {
                let version = update.version.clone();
                if let Ok(mut pending) = app.state::<PendingUpdate>().0.lock() {
                    *pending = Some(update);
                }
                app.state::<DesktopUpdateState>().publish(
                    "available",
                    Some(version.clone()),
                    Some(now_ms()),
                );
                state.update_pending.store(true, Ordering::Release);
                gate.queue_ui(UiProjection::Available(version));
                Ok(())
            }
            Ok(None) => {
                if let Ok(mut pending) = app.state::<PendingUpdate>().0.lock() {
                    *pending = None;
                }
                app.state::<DesktopUpdateState>()
                    .publish("current", None, Some(now_ms()));
                state.update_pending.store(false, Ordering::Release);
                gate.queue_ui(UiProjection::Current);
                Ok(())
            }
            Err(error) => {
                app.state::<DesktopUpdateState>().retain_phase("error");
                gate.queue_failed_check(state.update_pending.load(Ordering::Acquire));
                Err(error)
            }
        }
    });
    if let Some(Err(error)) = &applied {
        logging::log_once("updater check failed", error);
    }
    applied.unwrap_or(Ok(()))
}

#[cfg(test)]
#[path = "updater_switch_tests.rs"]
mod switch_tests;

#[cfg(test)]
#[path = "updater_tests.rs"]
mod tests;
