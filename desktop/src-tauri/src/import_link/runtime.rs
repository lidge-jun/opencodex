#![forbid(unsafe_code)]

use super::{
    extract_first_candidate_from_args, is_same_document_navigation, log_diagnostic,
    DeliveryDecision, DiagnosticStatus, ImportDraftHandoff, ImportLinkQueue,
    RedactedLinkDiagnostic, ValidatedImportLink, HOST_DOM_EVENT, HOST_WINDOW_PROPERTY,
    IMPORT_DRAFT_EVENT, MAX_QUEUED_LINKS,
};
use crate::{endpoint::ProxyEndpoint, popup, startup, window, AppState};
use std::{
    collections::VecDeque,
    sync::{Mutex, MutexGuard, OnceLock, PoisonError},
};
use tauri::{AppHandle, Emitter, Manager, Url, WebviewWindow};

struct EarlyQueueState {
    setup_complete: bool,
    links: VecDeque<ValidatedImportLink>,
}

static EARLY_QUEUE: OnceLock<Mutex<EarlyQueueState>> = OnceLock::new();

fn early_queue() -> MutexGuard<'static, EarlyQueueState> {
    EARLY_QUEUE
        .get_or_init(|| {
            Mutex::new(EarlyQueueState {
                setup_complete: false,
                links: VecDeque::new(),
            })
        })
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// Returns `true` if the link was buffered pre-setup; `false` once setup has registered state.
fn try_push_early(link: &ValidatedImportLink) -> bool {
    let mut state = early_queue();
    if state.setup_complete {
        return false;
    }
    if state.links.len() >= MAX_QUEUED_LINKS {
        let _ = state.links.pop_front();
    }
    state.links.push_back(link.clone());
    true
}

/// Parse launch arguments during setup (skips argv[0]) and atomically drain pre-setup arrivals.
pub fn ingest_launch_args(app: &AppHandle) -> bool {
    let mut queued_any = false;
    let early_links: Vec<_> = {
        let mut state = early_queue();
        state.setup_complete = true;
        state.links.drain(..).collect()
    };
    if let Some(queue) = app.try_state::<ImportLinkQueue>() {
        for link in early_links {
            if let Some((endpoint, seq, ready_link)) = queue.enqueue_prelogged(link) {
                deliver_link_to_window(app, endpoint, seq, &ready_link);
            }
            queued_any = true;
        }
    }
    if let Some(raw) = extract_first_candidate_from_args(std::env::args().skip(1)) {
        match ValidatedImportLink::parse(&raw) {
            Ok(link) => {
                if let Some(queue) = app.try_state::<ImportLinkQueue>() {
                    match queue.submit(link) {
                        DeliveryDecision::QueuedColdStart { diagnostic } => {
                            log_diagnostic(&diagnostic);
                            queued_any = true;
                        }
                        DeliveryDecision::DeliverNow {
                            endpoint,
                            seq,
                            link,
                            diagnostic,
                        } => {
                            log_diagnostic(&diagnostic);
                            deliver_link_to_window(app, endpoint, seq, &link);
                            queued_any = true;
                        }
                    }
                }
            }
            Err(error) => {
                let diagnostic = RedactedLinkDiagnostic::rejected(&raw, error);
                log_diagnostic(&diagnostic);
            }
        }
    }
    queued_any
}

/// Handle argv forwarded by `tauri-plugin-single-instance` from a second launch.
/// Returns `true` when a valid `ocx://` link was handled (cold-queued or warm-delivered).
pub fn handle_single_instance_args(app: &AppHandle, args: &[String]) -> bool {
    let Some(raw) = extract_first_candidate_from_args(args.iter().skip(1)) else {
        return false;
    };
    handle_incoming_url_str(app, &raw)
}

#[cfg(target_os = "macos")]
pub fn handle_opened_urls(app: &AppHandle, urls: &[Url]) {
    for url in urls {
        let _ = handle_incoming_url_str(app, url.as_str());
    }
}

fn handle_incoming_url_str(app: &AppHandle, raw: &str) -> bool {
    let link = match ValidatedImportLink::parse(raw) {
        Ok(link) => link,
        Err(error) => {
            let diagnostic = RedactedLinkDiagnostic::rejected(raw, error);
            log_diagnostic(&diagnostic);
            return false;
        }
    };
    let queue = match app.try_state::<ImportLinkQueue>() {
        Some(queue) => queue,
        None => {
            if try_push_early(&link) {
                let diagnostic = RedactedLinkDiagnostic::accepted(
                    link.action(),
                    DiagnosticStatus::QueuedColdStart,
                );
                log_diagnostic(&diagnostic);
                return true;
            }
            match app.try_state::<ImportLinkQueue>() {
                Some(queue) => queue,
                None => return false,
            }
        }
    };
    match queue.submit(link) {
        DeliveryDecision::QueuedColdStart { diagnostic } => {
            log_diagnostic(&diagnostic);
            popup::hide(app);
            if let Some(window) = app.get_webview_window("main") {
                window::show(&window);
            }
            true
        }
        DeliveryDecision::DeliverNow {
            endpoint,
            seq,
            link,
            diagnostic,
        } => {
            log_diagnostic(&diagnostic);
            deliver_link_to_window(app, endpoint, seq, &link);
            true
        }
    }
}

/// Called by `startup::finish` when the loopback endpoint becomes ready.
/// Drains any cold-start links and delivers the latest draft through the unified handoff path.
pub fn mark_ready_and_deliver_cold_links(app: &AppHandle, endpoint: ProxyEndpoint) -> bool {
    let Some(queue) = app.try_state::<ImportLinkQueue>() else {
        return false;
    };
    let queued = queue.mark_ready_and_drain(endpoint);
    let Some((seq, latest)) = queued.into_iter().last() else {
        return false;
    };
    deliver_link_to_window(app, endpoint, seq, &latest);
    true
}

/// Called on `PageLoadEvent::Finished` to deliver any queued draft once the loopback dashboard loads.
pub fn deliver_pending_to_window(window: &WebviewWindow) {
    if window.label() != "main" {
        return;
    }
    let app = window.app_handle();
    let Some(endpoint) = current_endpoint(app) else {
        return;
    };
    let Ok(url) = window.url() else {
        return;
    };
    if !window::is_resolved_dashboard_url(&url, endpoint) {
        return;
    }
    let Some(queue) = app.try_state::<ImportLinkQueue>() else {
        return;
    };
    if let Some(handoff) = queue.take_page_delivery() {
        dispatch_handoff_to_window(window, &handoff);
    }
}

pub fn take_pending_for_command(app: &AppHandle) -> Option<ImportDraftHandoff> {
    app.try_state::<ImportLinkQueue>()
        .and_then(|queue| queue.take_page_delivery())
}

fn deliver_link_to_window(
    app: &AppHandle,
    endpoint: ProxyEndpoint,
    seq: u64,
    link: &ValidatedImportLink,
) {
    popup::hide(app);
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let session_id = desktop_session_id(app);
    let target_url = link.handoff_url(endpoint, &session_id);
    let parsed_target = Url::parse(&target_url).ok();
    let handoff = link.to_handoff();
    let same_document = window
        .url()
        .ok()
        .zip(parsed_target.as_ref())
        .is_some_and(|(current, target)| is_same_document_navigation(&current, target));
    if same_document {
        if let Some(queue) = app.try_state::<ImportLinkQueue>() {
            if !queue.clear_page_delivery_up_to(seq) {
                return;
            }
        }
        let claimed = startup::mark_dashboard_loaded(app);
        if !startup::navigate_dashboard(&window, &target_url) && claimed {
            startup::release_dashboard_loaded(app);
        }
        dispatch_handoff_to_window(&window, &handoff);
    } else {
        if let Some(queue) = app.try_state::<ImportLinkQueue>() {
            if !queue.store_page_delivery(seq, handoff) {
                return;
            }
        }
        let claimed = startup::mark_dashboard_loaded(app);
        if !startup::navigate_dashboard(&window, &target_url) && claimed {
            startup::release_dashboard_loaded(app);
        }
    }
    window::show(&window);
}

fn dispatch_handoff_to_window(window: &WebviewWindow, handoff: &ImportDraftHandoff) {
    if let Some(script) = build_delivery_script(handoff) {
        let _ = window.eval(script);
    }
    let _ = window.emit(IMPORT_DRAFT_EVENT, handoff);
    let diagnostic = RedactedLinkDiagnostic::accepted(handoff.action, DiagnosticStatus::Delivered);
    log_diagnostic(&diagnostic);
}

pub(crate) fn build_delivery_script(handoff: &ImportDraftHandoff) -> Option<String> {
    let json = serde_json::to_string(handoff).ok()?;
    let escaped = json
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
        .replace("</", "<\\/");
    Some(format!(
        "(function(){{var d={escaped};window.{HOST_WINDOW_PROPERTY}=d;window.dispatchEvent(new CustomEvent({HOST_DOM_EVENT:?},{{detail:d}}));}})();"
    ))
}

fn desktop_session_id(app: &AppHandle) -> String {
    app.try_state::<crate::updater::DesktopUpdateState>()
        .map(|state| state.session_id().to_owned())
        .unwrap_or_default()
}

fn current_endpoint(app: &AppHandle) -> Option<ProxyEndpoint> {
    app.try_state::<AppState>()
        .and_then(|state| state.proxy())
        .map(|proxy| proxy.endpoint())
}
