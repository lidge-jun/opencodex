mod auth;
mod claim;
mod cli_command;
#[cfg(unix)]
mod cli_command_posix;
mod cli_command_record;
mod cli_command_windows;
#[cfg(target_os = "macos")]
mod companion_query;
mod companion_usage;
#[cfg(target_os = "macos")]
mod dock;
mod endpoint;
mod exit;
mod first_run;
mod formatting;
mod identity;
mod installer_telemetry;
mod logging;
mod login_autostart;
// The judgment is portable so Linux CI runs its fixture parity tests; only macOS reads launchd.
#[cfg(any(target_os = "macos", test))]
mod login_registration;
#[cfg(any(target_os = "windows", test))]
mod windows_autostart_command;
// macOS only: it exists to replace one item in a menu no other platform installs. Compiling it
// elsewhere would leave its contents unreachable, which -D warnings rejects.
#[cfg(target_os = "macos")]
mod menu;
#[cfg(target_os = "macos")]
mod native_tray_accounts;
#[cfg(target_os = "macos")]
mod native_tray_data;
#[cfg(target_os = "macos")]
mod native_tray_snapshot;
mod ownership;
#[cfg(not(target_os = "macos"))]
mod popup;
#[cfg(target_os = "macos")]
#[path = "native_tray.rs"]
mod popup;
#[cfg(target_os = "macos")]
mod provider_icons;
#[cfg(target_os = "macos")]
mod tray_login;
// The macOS build selects native_tray.rs as the popup module; compile the portable popup
// module's tests on macOS too so its navigation rules run on the maintainers' platform.
#[cfg(all(test, target_os = "macos"))]
#[allow(dead_code)]
#[path = "popup.rs"]
mod popup_portable_test;
mod process_spawn;
mod proxy;
mod recovery;
mod recovery_activity;
mod recovery_presence;
mod resolve;
mod runtime_stop;
mod service_resume;
mod sidecar;
mod startup;
mod supervisor;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod traffic_lights;
mod tray;
mod tray_availability;
mod update_exit;
mod update_exit_decision;
mod updater;
mod widget;
mod window;

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, MutexGuard, PoisonError,
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_shell::process::CommandChild;

pub struct AppState {
    /// Absent until the startup sequence has resolved a home and a port. Nothing guesses an
    /// endpoint any more, so there is no client to hand out before that.
    proxy: Mutex<Option<proxy::ProxyClient>>,
    child: Mutex<Option<CommandChild>>,
    /// The pid of the child this app started, if it started one.
    child_pid: Mutex<Option<u32>>,
    /// When that child was spawned, so a later run can tell a child still starting from one that
    /// will never answer (`startup::waits_on_child`).
    child_spawned: Mutex<Option<std::time::Instant>>,
    /// Whether the process answering the endpoint has been confirmed to be that child.
    ///
    /// Durable consent and current process ownership are different facts. Consent is a recorded
    /// claim that survives restarts; this is a statement about the process on the other end of the
    /// endpoint right now, and it has to be re-established whenever the endpoint or the answering
    /// process can have changed. Carrying a bool across an attach is how a retry that lands on a
    /// foreign runtime would still send it an owner's stop.
    confirmed: AtomicBool,
    /// The consumed spawn event stream of the child, if this app started one.
    pub watch: sidecar::SidecarWatch,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            proxy: Mutex::new(None),
            child: Mutex::new(None),
            child_pid: Mutex::new(None),
            child_spawned: Mutex::new(None),
            confirmed: AtomicBool::new(false),
            watch: sidecar::SidecarWatch::default(),
        }
    }

    fn slot<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
        lock.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn proxy(&self) -> Option<proxy::ProxyClient> {
        Self::slot(&self.proxy).clone()
    }

    /// Point at a runtime. Nothing is owned until it is confirmed again.
    pub fn attach(&self, proxy: proxy::ProxyClient) {
        self.confirmed.store(false, Ordering::Release);
        *Self::slot(&self.proxy) = Some(proxy);
    }

    pub fn owns_runtime(&self) -> bool {
        self.confirmed.load(Ordering::Acquire)
    }

    pub fn child_pid(&self) -> Option<u32> {
        *Self::slot(&self.child_pid)
    }

    /// How long ago the child this app tracks was spawned; nothing when it tracks none.
    pub fn child_age(&self) -> Option<std::time::Duration> {
        self.child_pid()?;
        Self::slot(&self.child_spawned).map(|spawned| spawned.elapsed())
    }

    /// Confirm that the instance answering is the child this app started.
    ///
    /// This is the only thing that grants ownership. A spawn records a pid; it does not record that
    /// the pid is what holds the port, because between the two the child can exit and a service can
    /// take the port back.
    pub fn confirm_ownership(&self, identity: proxy::RuntimeIdentity) -> bool {
        let ours = self.child_pid() == Some(identity.pid);
        self.confirmed.store(ours, Ordering::Release);
        ours
    }

    pub fn adopt(&self, child: CommandChild) {
        *Self::slot(&self.child_pid) = Some(child.pid());
        *Self::slot(&self.child_spawned) = Some(std::time::Instant::now());
        *Self::slot(&self.child) = Some(child);
        // Spawned, not yet confirmed: the health probe is what establishes that this pid is the
        // one answering.
        self.confirmed.store(false, Ordering::Release);
    }

    /// Let go of a runtime that has already been drained.
    ///
    /// Dropping the handle does not signal the process — the shell plugin installs no `Drop` — so
    /// this releases ownership without reintroducing the `kill()` that D2 removed.
    pub fn release(&self) {
        self.confirmed.store(false, Ordering::Release);
        let _ = Self::slot(&self.child_pid).take();
        let _ = Self::slot(&self.child_spawned).take();
        let _ = Self::slot(&self.child).take();
    }

    /// Terminate the app-owned runtime tree for the last-resort Windows update recovery.
    ///
    /// The normal path always asks the bundled CLI to stop gracefully. This method is reached only
    /// after that stop failed, the endpoint identified this recorded child, and the caller will run
    /// the CLI stop again before allowing an installer to start. `taskkill /T /F` is scoped to the
    /// recorded PID and its descendants; an unverified listener never reaches this method.
    #[cfg(target_os = "windows")]
    pub fn terminate_owned_runtime_tree(&self) -> Result<(), String> {
        let pid = self
            .child_pid()
            .ok_or_else(|| "the app-owned runtime child is no longer recorded".to_owned())?;
        let system_root = std::env::var_os("SystemRoot")
            .filter(|root| !root.is_empty())
            .ok_or_else(|| "Windows SystemRoot is unavailable".to_owned())?;
        let taskkill = std::path::PathBuf::from(system_root)
            .join("System32")
            .join("taskkill.exe");
        let status = std::process::Command::new(taskkill)
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .status()
            .map_err(|error| format!("taskkill could not be started ({error})"))?;
        if !status.success() {
            return Err(format!("taskkill refused to terminate runtime PID {pid}"));
        }
        self.release();
        Ok(())
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

#[tauri::command]
fn show_dashboard(app: tauri::AppHandle) {
    popup::hide(&app);
    startup::open_dashboard(&app);
}

#[tauri::command]
fn hide_dashboard(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        window::hide(&window);
    }
}

/// Everything the startup sequence has said so far, including the states it has already finished.
///
/// The page asks for this when it loads rather than relying only on the event stream: the first
/// states finish in milliseconds and an event emitted before the listener exists is simply gone.
///
/// It always answers with a state. Answering `None` put the one case the page cannot render — a
/// shell with no startup state — behind a value the page silently discards, which is a frozen
/// window with no diagnostic and no way to tell it from a slow start.
#[tauri::command]
fn startup_snapshot(app: tauri::AppHandle) -> startup::Progress {
    app.try_state::<startup::Startup>()
        .map(|startup| startup.latest())
        .unwrap_or_else(startup::unavailable)
}

/// The named states the startup sequence moves through, in order.
///
/// The page asks for them instead of restating them, so a state added in the shell appears in the
/// UI and one removed cannot leave a row behind.
#[tauri::command]
fn startup_phases() -> Vec<startup::PhaseInfo> {
    startup::phase_list()
}

/// Run the startup sequence again. A run already in flight is left alone.
///
/// A person asking for a runtime again also resumes supervision, even after the tray's Stop.
#[tauri::command]
fn retry_startup(app: tauri::AppHandle) {
    supervisor::resume(&app);
    startup::begin(&app);
}

/// The user's answer to the takeover prompt the startup sequence is waiting on.
///
/// The sequence holds a oneshot for exactly the duration of the prompt; a decision arriving
/// with nothing pending is a click after the fact, and it changes nothing.
#[tauri::command]
fn decide_takeover(app: tauri::AppHandle, approved: bool) {
    if let Some(startup) = app.try_state::<startup::Startup>() {
        startup.decide_takeover(approved);
    }
}

#[tauri::command]
fn cli_status(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<cli_command::Status, String> {
    window::require_cli_page(&window)?;
    Ok(cli_command::status(&app))
}

#[tauri::command]
async fn cli_set_enabled(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<cli_command::Status, String> {
    window::require_cli_page(&window)?;
    cli_command::set_enabled(app, enabled).await
}

#[tauri::command]
async fn cli_install(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<cli_command::Status, String> {
    window::require_cli_page(&window)?;
    cli_command::install(app).await
}

#[tauri::command]
async fn cli_remove(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<cli_command::Status, String> {
    window::require_cli_page(&window)?;
    cli_command::remove(app).await
}

#[tauri::command]
async fn update_status(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<updater::PageUpdateStatus, String> {
    window::require_update_page(&window)?;
    Ok(updater::page_status(&app))
}

#[tauri::command]
async fn update_check(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<updater::PageUpdateStatus, String> {
    window::require_update_page(&window)?;
    let check_result = updater::check_and_show(&app).await;
    check_result.map_err(|_| "the update check failed; try again".to_owned())?;
    Ok(updater::page_status(&app))
}

#[tauri::command]
async fn update_install(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<updater::PageUpdateStatus, tauri::ipc::InvokeError> {
    window::require_update_page(&window)?;
    updater::install_pending(&app).await.map_err(|error| {
        error.log();
        error.into()
    })
}

#[tauri::command]
fn return_to_dashboard(window: tauri::WebviewWindow, app: tauri::AppHandle) -> Result<(), String> {
    window::require_local_settings_page(&window)?;
    startup::return_to_dashboard(&app)
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            popup::hide(app);
            startup::open_dashboard(app);
        }))
        // Links are opened by the webviews' own new-window handler (`window.rs`), not by the
        // plugin's injected click interceptor, which calls an IPC command the loopback dashboard
        // is not granted and so swallowed every `target="_blank"` click.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_process::init())
        // The argument is what makes a login launch recognisable. Nothing else in a bare launch
        // distinguishes it from a person opening the app, and D7 needs the difference.
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![startup::AUTOSTART_FLAG]),
        ))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build());

    // macOS is the one platform where the event loop cannot enforce D2 on its own: Tauri's default
    // menu carries a predefined Quit wired to Cocoa's terminate:, and the pinned tao raises no
    // cancellable event for it. Replacing that one item is what lets Cmd+Q mean hide.
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(menu::build)
        .on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()));

    let app = builder
        .invoke_handler(tauri::generate_handler![
            show_dashboard,
            hide_dashboard,
            startup_snapshot,
            startup_phases,
            retry_startup,
            decide_takeover,
            cli_status,
            cli_set_enabled,
            cli_install,
            cli_remove,
            update_status,
            update_check,
            update_install,
            return_to_dashboard
        ])
        .setup(|app| {
            app.manage(AppState::new());
            app.manage(cli_command::State::default());
            app.manage(updater::PendingUpdate(Mutex::new(None)));
            app.manage(updater::DesktopUpdateState::new(
                app.package_info().version.to_string(),
            ));
            app.manage(updater::CheckGeneration::default());
            updater::start_ui_projection_worker(app.handle().clone());
            updater::start_snapshot_publisher(app.handle().clone());
            app.manage(tray::TrayState::default());
            app.manage(exit::ExitCoordinator::new());
            app.manage(startup::Startup::new());
            // Registers the exit hook and an idle watchdog; it starts no runtime of its own.
            supervisor::watch_runtime(app.handle());

            // D7: the window is created and shown before anything is registered, resolved, probed
            // or started, so every state below has somewhere to be reported. A login launch stays
            // hidden until the tray verdict, because R1 shows it after all when there turns out to
            // be nowhere to hide.
            let builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("OpenCodex")
                    .inner_size(1100.0, 720.0)
                    .visible(false)
                    .user_agent(&window::webview_user_agent())
                    // Keep dashboard HTML drag/drop (including chat panes) in the webview;
                    // Tauri's native drop handler intercepts it on Windows.
                    .disable_drag_drop_handler()
                    // Cmd on macOS, Ctrl elsewhere, with + / - / 0. WebView2 zooms natively; on
                    // macOS and Linux Tauri injects a keydown polyfill whose one IPC call is granted
                    // to the loopback dashboard by `capabilities/dashboard-zoom.json`.
                    .zoom_hotkeys_enabled(true)
                    .on_navigation(window::navigation_allowed(app.handle().clone()))
                    .on_new_window(window::open_new_windows_in_default_browser())
                    // A hidden window still loads pages: `visible(false)` hides only the outer OS
                    // window, and the bootstrap page navigates to the dashboard URL afterwards, so
                    // the eval that a later show or hide would rely on has nowhere to land during
                    // a reload. Re-sending the current state here keeps the GUI's answer accurate
                    // across navigation.
                    .on_page_load(|window, payload| {
                        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                            window::report_visibility(
                                &window,
                                window.is_visible().unwrap_or(false),
                            );
                        }
                    });
            // The integrated title bar: macOS keeps its traffic lights but draws them over the
            // webview, so the dashboard's sidebar top strip reserves the space they land in
            // (`app-titlebar.css` keeps it aligned with this position) and the strips move or
            // zoom the window through `plugin:window` commands granted by
            // `capabilities/dashboard-titlebar.json`. Windows and Linux keep the native title
            // bar — the shell ships no min/max/close widgets of its own — while the sidebar-top
            // layout applies unchanged. The vertical inset depends on the macOS release, whose
            // button metrics changed in 26 (`traffic_lights.rs`).
            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .min_inner_size(360.0, 320.0)
                .traffic_light_position(tauri::Position::Logical(tauri::LogicalPosition::new(
                    traffic_lights::X,
                    traffic_lights::y_for(traffic_lights::macos_major()),
                )));
            let window = builder.build()?;
            window::configure(&window);
            if startup::LaunchOrigin::detect() == startup::LaunchOrigin::User {
                window::show(&window);
            } else {
                // `WebviewWindowBuilder::visible(false)` leaves WebView2's controller visible on
                // Windows; suspend it immediately on a hidden login launch (#9596).
                window::set_webview_visible(&window, false);
                window::refresh_tray_policy(app.handle());
            }

            recovery::register(app.handle());
            startup::begin(app.handle());

            if !cfg!(debug_assertions) {
                updater::start_background_checks(app.handle().clone());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building OpenCodex desktop shell");
    #[cfg(target_os = "macos")]
    let app = dock::prepare_launch(app);
    app.run(|app, event| {
        // Dock/Finder reopening an existing macOS app does not launch a second instance.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            show_dashboard(app.clone());
        }
        // Window close and the platform quit gesture arrive here as an exit request, and until
        // this handler existed they went straight through to a SIGKILL of the runtime. D2 makes
        // them hide; only the tray's Quit, and an update's coordinated restart, get past.
        if let tauri::RunEvent::ExitRequested { code, api, .. } = event {
            exit::on_exit_requested(app, code, &api);
        }
    });
}
