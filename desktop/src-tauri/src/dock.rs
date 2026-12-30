use crate::marker_preference::MarkerPreference;
use std::path::PathBuf;
use tauri::{menu::CheckMenuItem, ActivationPolicy, App, AppHandle, Manager, Wry};

pub struct Preference(MarkerPreference);

impl Preference {
    fn load(directory: Option<PathBuf>) -> Self {
        Self(MarkerPreference::load(directory, "hide-dock-icon"))
    }

    pub fn enabled(&self) -> bool {
        self.0.enabled()
    }
}

pub fn prepare_launch(mut app: App) -> App {
    let preference = Preference::load(app.path().app_config_dir().ok());
    if preference.enabled() {
        // Stage this before the event loop starts so a saved preference applies at launch.
        app.set_activation_policy(ActivationPolicy::Accessory);
        app.set_dock_visibility(false);
    }
    app.manage(preference);
    app
}

pub fn show_in_dock(window_visible: bool, hide_dock: bool, tray_available: bool) -> bool {
    window_visible && (!hide_dock || !tray_available)
}

pub fn toggle(app: &AppHandle, item: &CheckMenuItem<Wry>) {
    let preference = app.state::<Preference>();
    // The native menu flips the checkmark before dispatching the event.
    if let Err(error) = preference.0.set(!preference.enabled()) {
        crate::logging::log_once("could not save Hide Dock icon", &error.to_string());
    }
    let _ = item.set_checked(preference.enabled());

    crate::window::refresh_tray_policy(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dock_visibility_tracks_the_window_unless_menu_bar_mode_is_available() {
        for hide_dock in [false, true] {
            for tray_available in [false, true] {
                assert!(!show_in_dock(false, hide_dock, tray_available));
            }
        }
        assert!(show_in_dock(true, false, true));
        assert!(!show_in_dock(true, true, true));
        assert!(show_in_dock(true, true, false));
    }
}
