use super::{AppHandle, LaunchOrigin, Manager, Mode, Startup};

pub fn return_to_dashboard(app: &AppHandle) -> Result<(), String> {
    let dashboard = app
        .try_state::<Startup>()
        .and_then(|startup| startup.ready_dashboard());
    let window = app
        .get_webview_window("main")
        .ok_or("dashboard window is unavailable")?;
    return_ready_dashboard(dashboard.as_deref(), |url| navigate_dashboard(&window, url))?;
    crate::window::show(&window);
    Ok(())
}

pub(super) fn return_ready_dashboard(
    dashboard: Option<&str>,
    navigate: impl FnOnce(&str) -> bool,
) -> Result<(), String> {
    let dashboard = dashboard.unwrap_or(if cfg!(target_os = "windows") {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    });
    if !navigate(dashboard) {
        return Err("dashboard could not be opened".into());
    }
    Ok(())
}

pub(super) fn loads_dashboard_on_ready(
    origin: LaunchOrigin,
    window_visible: bool,
    requested: bool,
) -> bool {
    origin == LaunchOrigin::User || window_visible || requested
}

/// Keep the update page on screen during supervisor recovery so failed-install context stays visible.
pub(super) fn keeps_update_page(mode: Mode, on_update_page: bool) -> bool {
    mode == Mode::Recover && on_update_page
}

pub(super) fn navigate_once(
    startup: &Startup,
    dashboard: &str,
    navigate: impl FnOnce(&str) -> bool,
) -> bool {
    if !startup.should_navigate_dashboard() {
        return false;
    }
    if navigate(dashboard) {
        return true;
    }
    startup.navigation_failed();
    false
}

pub(super) fn navigate_dashboard(window: &tauri::WebviewWindow, dashboard: &str) -> bool {
    // URL is resolved locally by this process, never supplied by page content.
    window
        .eval(format!("window.location.replace({dashboard:?})"))
        .is_ok()
}
