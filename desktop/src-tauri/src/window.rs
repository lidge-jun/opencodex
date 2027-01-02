use crate::{auth::Auth, exit, AppState};
use tauri::webview::{NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Manager, Runtime, Url, WebviewWindow, WindowEvent};

pub fn webview_user_agent() -> String {
    let platform = if cfg!(target_os = "macos") {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"
    } else if cfg!(target_os = "windows") {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)"
    } else {
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)"
    };
    format!("{platform} {}", Auth::user_agent())
}

/// Decide what closing this window means, at the moment it is closed.
///
/// The answer is not known when the window is built: on Linux it depends on a session-bus probe
/// that the startup sequence runs afterwards. So it is read here rather than captured. With a tray
/// a close hides and the runtime keeps serving; without one there is nowhere to hide, so D6 makes
/// the close a quit — and it takes the same graceful drain the tray's Quit does.
pub fn configure(window: &WebviewWindow) {
    let window_for_close = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            exit::gesture(window_for_close.app_handle());
        }
    });
}

/// Where this window may navigate.
///
/// The loopback endpoint is read from the app rather than captured, because the window now exists
/// before anything has been resolved. Until it has, an http target is refused outright instead of
/// being handed to the browser: nothing should be navigating anywhere yet, and opening an
/// unresolved address in the user's browser is a worse answer than doing nothing.
pub fn navigation_allowed(app: AppHandle) -> impl Fn(&Url) -> bool {
    move |url| {
        if is_app_origin(url) {
            return true;
        }
        if url.scheme() == "about" && url.as_str() == "about:blank" {
            return true;
        }
        let endpoint = app
            .try_state::<AppState>()
            .and_then(|state| state.proxy())
            .map(|proxy| proxy.endpoint());
        if let Some(endpoint) = endpoint {
            if url.scheme() == "http" && url.host_str() == Some(endpoint.host) {
                return url.port_or_known_default() == Some(endpoint.port);
            }
            open_in_default_browser(url);
        }
        false
    }
}

/// Whether a URL the dashboard asked for belongs in the user's default browser.
///
/// Only web addresses leave the app. Anything else a page could name (`file:`, `javascript:`,
/// a custom scheme) has no business being handed to the OS launcher from a webview.
fn opens_in_default_browser(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

pub fn open_in_default_browser(url: &Url) {
    if opens_in_default_browser(url) {
        let _ = crate::process_spawn::with_launcher(|| {
            tauri_plugin_opener::open_url(url.as_str(), None::<&str>)
        });
    }
}

/// What a `window.open` or `target="_blank"` link from a shell webview does.
///
/// The shell never grows a second webview: every such request is answered in the default
/// browser and the in-app window is denied. Without this handler the pinned wry answers the
/// request itself, and on no platform does that reach a browser: WebView2 marks it handled and
/// drops it, WebKitGTK creates nothing, and WKWebView only gets there when its navigation policy
/// happens to see the URL first. That is how the dashboard's "didn't open? open the login page"
/// link, and the device-code logins that rely on it, did nothing in the app.
///
/// It is also why the opener plugin's click interceptor is switched off in `lib.rs`: that script
/// cancels a `_blank` click and asks for `plugin:opener|open_url` over IPC, which the loopback
/// dashboard is not granted, so the click was consumed and nothing opened. Routing links here
/// instead keeps the decision in one Rust function and adds no IPC grant to a remote origin.
pub fn open_new_windows_in_default_browser<R: Runtime>(
) -> impl Fn(Url, NewWindowFeatures) -> NewWindowResponse<R> + Send + 'static {
    |url, _features| {
        open_in_default_browser(&url);
        NewWindowResponse::Deny
    }
}

/// The bundled `frontendDist` origin.
///
/// Tauri serves it as `tauri://localhost` on macOS and Linux, and as `http://tauri.localhost` on
/// Windows, where WebView2 has no custom-scheme support. Without that second spelling the window's
/// first navigation to its own page on Windows falls through to the branch that hands a URL to the
/// external browser.
///
/// It is that one host and nothing near it. `https` is not the scheme the pinned Tauri serves the
/// app over, and a port means something else is answering rather than the app — neither localhost
/// generally, nor a name that merely ends in it, is this origin.
fn is_app_origin(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    }
}

/// Tell an open update page that the update state changed, so it reads the status again. Only the app's own page is told.
pub fn announce_update_status(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if require_update_page(&window).is_ok() {
            let _ = window.eval("window.dispatchEvent(new Event('ocx-update-status'))");
        }
    }
}

pub fn is_resolved_dashboard_url(url: &Url, endpoint: crate::endpoint::ProxyEndpoint) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some(endpoint.host)
        && url.port_or_known_default() == Some(endpoint.port)
}

pub fn require_main_trusted_origin(window: &WebviewWindow, app: &AppHandle) -> Result<(), String> {
    if window.label() != "main" {
        return Err("import draft unavailable".into());
    }
    let url = window.url().map_err(|_| "import draft unavailable")?;
    if is_app_origin(&url) {
        return Ok(());
    }
    let endpoint = app
        .try_state::<AppState>()
        .and_then(|state| state.proxy())
        .map(|proxy| proxy.endpoint());
    if endpoint.is_some_and(|endpoint| is_resolved_dashboard_url(&url, endpoint)) {
        return Ok(());
    }
    Err("import draft unavailable".into())
}

pub fn require_update_page(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("update page unavailable".into());
    }
    let url = window.url().map_err(|_| "update page unavailable")?;
    if !is_update_page_url(&url) {
        return Err("update page unavailable".into());
    }
    Ok(())
}

fn is_update_page_url(url: &Url) -> bool {
    is_app_origin(url) && url.path() == "/update.html"
}

fn is_cli_page_url(url: &Url) -> bool {
    is_local_settings_page("main", url) && url.path() == "/cli.html"
}

fn is_local_settings_page(label: &str, url: &Url) -> bool {
    label == "main"
        && is_app_origin(url)
        && matches!(url.path(), "/update.html" | "/cli.html")
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

pub fn require_cli_page(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("CLI page unavailable".into());
    }
    let url = window.url().map_err(|_| "CLI page unavailable")?;
    if !is_cli_page_url(&url) {
        return Err("CLI page unavailable".into());
    }
    Ok(())
}

pub fn require_local_settings_page(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "settings page unavailable")?;
    if !is_local_settings_page(window.label(), &url) {
        return Err("settings page unavailable".into());
    }
    Ok(())
}

pub fn shows_cli_page(window: &WebviewWindow) -> bool {
    window.label() == "main" && window.url().is_ok_and(|url| is_cli_page_url(&url))
}

/// Whether the window currently shows the bundled update page. An unreadable URL reads as not.
pub fn shows_update_page(window: &WebviewWindow) -> bool {
    window.url().is_ok_and(|url| is_update_page_url(&url))
}

/// Synchronize the embedded WebView2 controller's visibility with its host window.
///
/// Tauri's `WebviewWindow::show`/`hide` and `WebviewWindowBuilder::visible(false)` only toggle
/// the outer OS window (`tao`), leaving WebView2's `ICoreWebView2Controller` at `IsVisible = true`.
/// While that stays true on Windows, Chromium keeps compositing CSS animations and burning GPU
/// while the app sits hidden in the tray (#9596). Tauri's inner `Webview::show`/`hide` delegates
/// to `wry`'s `set_visible`, which invokes `ICoreWebView2Controller::SetIsVisible`.
///
/// Gated at runtime with `cfg!(target_os = "windows")` rather than `#[cfg]` so non-Windows builds
/// still typecheck the `tauri::Webview` calls; macOS WKWebView already suspends on window hide.
pub fn set_webview_visible(window: &WebviewWindow, visible: bool) {
    if !cfg!(target_os = "windows") {
        return;
    }
    let webview: &tauri::Webview = window.as_ref();
    let _ = if visible {
        webview.show()
    } else {
        webview.hide()
    };
}

pub fn show(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    if window
        .app_handle()
        .state::<crate::dock::Preference>()
        .enabled()
    {
        // The status menu must also restore a minimized dashboard in menu bar mode.
        let _ = window.unminimize();
    }
    set_webview_visible(window, true);
    let _ = window.show();
    let _ = window.set_focus();
    report_visibility(window, true);
    refresh_tray_policy(window.app_handle());
}

pub fn hide(window: &WebviewWindow) {
    let _ = window.hide();
    set_webview_visible(window, false);
    report_visibility(window, false);
    refresh_tray_policy(window.app_handle());
}

/// Tell the main window's page whether its host window is visible.
///
/// Windows WebView2 does not flip `document.visibilityState` when only the outer window is hidden
/// (tauri issues #10592 and #6864), so the dashboard's pollers and animations kept running while
/// the app sat in the tray; macOS WKWebView does flip it. Publishing the host's own answer — plus
/// mirroring `data-host-hidden` on `<html>` so CSS freezes animations — gives the GUI and bundled
/// pages one signal on every platform instead of one that is correct on only some of them.
///
/// Only the `main` window publishes: `exit::hide_windows` hides the tray popup via `popup::hide`,
/// and the tray popup carries its own equivalent bridge, so an unguarded report would claim the
/// dashboard was hidden because a popup was. A page that has not loaded yet simply misses the eval;
/// the page-load hook re-sends the current state.
pub fn report_visibility(window: &WebviewWindow, visible: bool) {
    if window.label() != "main" {
        return;
    }
    let script = format!(
        "window.__OPENCODEX_HOST_VISIBLE__ = {visible}; document.documentElement?.toggleAttribute('data-host-hidden', !{visible}); window.dispatchEvent(new CustomEvent('opencodex:host-visibility', {{detail: {visible}}}));"
    );
    let _ = window.eval(script);
}

#[cfg(target_os = "macos")]
pub fn refresh_tray_policy(app: &AppHandle) {
    let handle = app.clone();
    // Read live state in the same main-thread turn as both native updates. Startup can
    // queue this refresh from another thread while the user toggles the menu item.
    let _ = app.run_on_main_thread(move || {
        let visible = handle
            .get_webview_window("main")
            .is_some_and(|window| window.is_visible().unwrap_or(false));
        let hide_dock = handle.state::<crate::dock::Preference>().enabled();
        let has_tray = handle
            .state::<crate::exit::ExitCoordinator>()
            .hides_to_tray();
        let show_dock = crate::dock::show_in_dock(visible, hide_dock, has_tray);
        let policy = if show_dock {
            tauri::ActivationPolicy::Regular
        } else {
            tauri::ActivationPolicy::Accessory
        };
        let _ = handle.set_dock_visibility(show_dock);
        let _ = handle.set_activation_policy(policy);
    });
}

#[cfg(not(target_os = "macos"))]
pub fn refresh_tray_policy(_app: &AppHandle) {}

#[cfg(test)]
mod tests {
    use super::{
        is_app_origin, is_cli_page_url, is_local_settings_page, is_update_page_url,
        opens_in_default_browser, webview_user_agent,
    };
    use tauri::Url;

    fn url(value: &str) -> Url {
        Url::parse(value).expect("a url")
    }

    #[test]
    fn cli_and_local_settings_require_main_and_exact_local_urls() {
        for origin in ["tauri://localhost", "http://tauri.localhost"] {
            for path in ["/update.html", "/cli.html"] {
                let value = url(&format!("{origin}{path}"));
                assert!(is_local_settings_page("main", &value));
                assert!(!is_local_settings_page("popup", &value));
                assert_eq!(is_cli_page_url(&value), path == "/cli.html");
            }
        }
        for value in [
            "http://127.0.0.1:10100/cli.html",
            "https://tauri.localhost/cli.html",
            "tauri://evil/cli.html",
            "http://tauri.localhost:1420/cli.html",
            "tauri://localhost:1420/cli.html",
            "tauri://localhost/cli.html.evil",
            "tauri://localhost/index.html",
            "tauri://localhost/cli.html?path=x",
            "tauri://localhost/cli.html#x",
            "tauri://user@localhost/cli.html",
            "http://tauri.localhost:1420/update.html",
            "https://evil.example/update.html",
        ] {
            assert!(!is_local_settings_page("main", &url(value)), "{value}");
            assert!(!is_cli_page_url(&url(value)), "{value}");
        }
    }

    #[test]
    fn only_web_addresses_are_handed_to_the_default_browser() {
        for value in [
            "https://auth.openai.com/oauth/authorize?client_id=x",
            "https://github.com/login/device",
            "http://127.0.0.1:1455/auth/callback",
        ] {
            assert!(opens_in_default_browser(&url(value)), "{value}");
        }
        for value in [
            "about:blank",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "tauri://localhost/index.html",
            "mailto:someone@example.com",
        ] {
            assert!(!opens_in_default_browser(&url(value)), "{value}");
        }
    }

    #[test]
    fn the_app_origin_is_allowed_by_both_spellings_on_every_platform() {
        // The custom scheme everywhere, and the http spelling WebView2 needs on Windows. The
        // second is not gated on the platform: the origin is the app's wherever it is served.
        assert!(is_app_origin(&url(
            "tauri://localhost/index.html?port=10100"
        )));
        assert!(is_app_origin(&url(
            "http://tauri.localhost/index.html?port=10100"
        )));
    }

    #[test]
    fn nothing_near_that_origin_is_that_origin() {
        for value in [
            // Not the scheme the pinned Tauri serves the app over.
            "https://tauri.localhost/index.html",
            // A port means something else is answering.
            "http://tauri.localhost:8080/",
            // Neither localhost generally nor a name that merely contains it.
            "http://localhost/",
            "http://127.0.0.1/",
            "http://evil.tauri.localhost/",
            "http://tauri.localhost.example.com/",
            "file:///C:/index.html",
        ] {
            assert!(!is_app_origin(&url(value)), "{value}");
        }
    }

    #[test]
    fn only_the_bundled_update_page_has_update_commands() {
        for value in [
            "tauri://localhost/update.html",
            "http://tauri.localhost/update.html",
        ] {
            assert!(is_update_page_url(&url(value)), "{value}");
        }
        for value in [
            "http://127.0.0.1:10100/update.html",
            "tauri://evil/update.html",
            "tauri://localhost/index.html",
            "http://tauri.localhost/update.html.evil",
        ] {
            assert!(!is_update_page_url(&url(value)), "{value}");
        }
    }

    #[test]
    fn webview_user_agent_marks_the_desktop_shell() {
        let user_agent = webview_user_agent();
        assert!(user_agent.starts_with("Mozilla/5.0 "));
        assert!(user_agent.contains("OpenCodexDesktop/"));
        if cfg!(target_os = "macos") {
            assert!(user_agent.contains("(Macintosh; Intel Mac OS X 10_15_7)"));
        } else if cfg!(target_os = "windows") {
            assert!(user_agent.contains("(Windows NT 10.0; Win64; x64)"));
        } else {
            assert!(user_agent.contains("(X11; Linux x86_64)"));
        }
    }

    /// The zoom polyfill runs inside the loopback dashboard, which is a remote origin to Tauri. The
    /// capability that lets it call `set_webview_zoom` is the only one reaching that origin, so it
    /// stays pinned to this window, this origin and this one command.
    #[test]
    fn the_dashboard_reaches_only_the_zoom_command() {
        let zoom: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/dashboard-zoom.json"))
                .expect("dashboard-zoom capability is JSON");
        assert_eq!(zoom["windows"], serde_json::json!(["main"]));
        assert_eq!(
            zoom["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:*"])
        );
        assert_eq!(
            zoom["permissions"],
            serde_json::json!(["core:webview:allow-set-webview-zoom"])
        );

        // Tauri matches the origin with URLPattern; the dashboard is the loopback endpoint on
        // whatever port it resolved to, and nothing beside it.
        let pattern: tauri_utils::acl::RemoteUrlPattern =
            "http://127.0.0.1:*".parse().expect("a URL pattern");
        let dashboard = crate::endpoint::ProxyEndpoint {
            host: "127.0.0.1",
            port: 10100,
        }
        .url("/#/usage");
        assert!(pattern.test(&url(&dashboard)), "{dashboard}");
        for value in [
            "http://localhost:10100/",
            "https://127.0.0.1:10100/",
            "http://127.0.0.2:10100/",
            "http://example.com/",
        ] {
            assert!(!pattern.test(&url(value)), "{value}");
        }

        let default: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("default capability is JSON");
        assert!(default.get("remote").is_none());
    }

    /// The overlay title bar is moved and zoomed from the page: the dashboard's top strips call
    /// `plugin:window|start_dragging` and `plugin:window|toggle_maximize` from the loopback
    /// origin, and the bundled pages do the same from the app origin. The dashboard also reads
    /// the window's native scale so its traffic-light clearance survives page zoom. Grants are
    /// pinned to `main`; the app origin needs only the two window commands.
    #[test]
    fn the_titlebar_commands_are_granted_on_each_origin() {
        let titlebar: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/dashboard-titlebar.json"))
                .expect("dashboard-titlebar capability is JSON");
        assert_eq!(titlebar["windows"], serde_json::json!(["main"]));
        assert_eq!(
            titlebar["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:*"])
        );
        assert_eq!(
            titlebar["permissions"],
            serde_json::json!([
                "core:window:allow-start-dragging",
                "core:window:allow-toggle-maximize",
                "core:window:allow-scale-factor"
            ])
        );

        let default: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("default capability is JSON");
        let permissions = default["permissions"].as_array().expect("permissions list");
        for permission in [
            "core:window:allow-start-dragging",
            "core:window:allow-toggle-maximize",
        ] {
            assert!(
                permissions.contains(&serde_json::json!(permission)),
                "default capability grants {permission}"
            );
        }
    }
}
