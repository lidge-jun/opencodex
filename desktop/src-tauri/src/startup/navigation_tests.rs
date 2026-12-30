use super::{navigate_once, Startup};

pub(super) fn consumed_once_per_run(startup: Startup) {
    let mut navigations = Vec::new();
    assert!(navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |url| {
            navigations.push(url.to_string());
            true
        }
    ));
    assert!(!navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |url| {
            navigations.push(url.to_string());
            true
        }
    ));
    assert_eq!(
        navigations,
        vec!["http://127.0.0.1:10100/#/usage".to_string()]
    );

    startup.restart();
    assert!(navigate_once(
        &startup,
        "http://127.0.0.1:10101/#/usage",
        |_| true
    ));
    assert!(!navigate_once(
        &startup,
        "http://127.0.0.1:10101/#/usage",
        |_| true
    ));
}

pub(super) fn retry_after_refusal(startup: Startup) {
    assert!(!navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |_| false
    ));
    let mut attempts = 0;
    assert!(navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |_| {
            attempts += 1;
            true
        }
    ));
    assert_eq!(attempts, 1);
    assert!(!navigate_once(
        &startup,
        "http://127.0.0.1:10100/#/usage",
        |_| true
    ));
}

pub(super) fn remember_open_until_restart(startup: Startup) {
    assert!(!startup.dashboard_requested());
    assert_eq!(startup.ready_dashboard(), None);
    startup.request_dashboard();
    assert!(startup.dashboard_requested());
    startup.restart();
    assert!(!startup.dashboard_requested());
}
