#![cfg(unix)]
//! Wave 2C: session and security invariants of `ocx-acp`.
//! - Delegated turns run by default; the opt-out is an exact `"0"` that no request can lift.
//! - #9837: the local-and-interactive classifier is independent of the admission mode.
//! - #9826: HTTP session reuse needs a principal AND a nonblank `thread-id`.

mod common;

use common::{TestEnv, interactive_request};
use ocx_acp::{
    AGY_ACP_DELEGATION_ENV, AGY_ACP_INTERACTIVE_ONLY, AGY_ACP_LOCAL_ONLY, AcpClientConfig,
    AcpError, AcpFailureCode, AcpRuntime, ChatMessage, PolicySignals, SessionOwnerKey, TurnRequest,
    agy_acp_policy_refusal, local_interactive_acp_refusal, restricted_from_env_value,
};

fn acp_spawns(env: &TestEnv) -> usize {
    env.recorded_launches()
        .iter()
        .filter(|(args, _)| args.first().map(String::as_str) == Some("acp"))
        .count()
}

#[test]
fn only_an_exact_zero_opts_out_of_delegation() {
    assert!(restricted_from_env_value(Some("0")));
    for value in [
        None,
        Some(""),
        Some("1"),
        Some("false"),
        Some(" 0"),
        Some("0 "),
        Some("00"),
    ] {
        assert!(!restricted_from_env_value(value), "{value:?}");
    }
}

/// Reads the real process environment, so each case runs this test again in a child process.
#[tokio::test]
async fn the_process_environment_opts_out() {
    const EXPECTED: &str = "OCX_ACP_TEST_EXPECT_CODE";
    if let Ok(expected) = common::config::var(EXPECTED) {
        let mut config = AcpClientConfig::new("/nonexistent/agy", "/nonexistent/home");
        config.host_env_override = None;
        let mut req = interactive_request("hi", None);
        req.policy = req.policy.with_header("x-codex-parent-thread-id", "p");
        let result = AcpRuntime::new(config).run_turn(req, None, |_| {}).await;
        assert_eq!(result.expect_err("no CLI").code(), expected);
        return;
    }
    // An admitted turn gets as far as the missing CLI.
    let admitted = AcpFailureCode::Unavailable.as_str();
    for (value, expected) in [
        (None, admitted),
        (Some("1"), admitted),
        (Some("0"), AGY_ACP_INTERACTIVE_ONLY),
    ] {
        let mut child = common::process::command(std::env::current_exe().unwrap());
        child
            .args(["--exact", "the_process_environment_opts_out"])
            .env_remove(AGY_ACP_DELEGATION_ENV)
            .env(EXPECTED, expected);
        if let Some(value) = value {
            child.env(AGY_ACP_DELEGATION_ENV, value);
        }
        let output = child.output().unwrap();
        assert!(output.status.success(), "{value:?}: {output:?}");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("1 passed"), "{stdout}");
    }
}

#[tokio::test]
async fn a_request_cannot_lift_the_refusals_only_the_host_can() {
    let env = TestEnv::new("w2c-deleg");
    let delegated_turn = || {
        let mut req = interactive_request("hi", None);
        req.policy = req.policy.with_header("x-codex-parent-thread-id", "parent");
        req
    };
    let mut cfg = env.config();
    cfg.restrict_to_local_interactive = true;
    let restricted = AcpRuntime::new(cfg);
    let err = restricted
        .run_turn(delegated_turn(), None, |_| {})
        .await
        .expect_err("refused");
    assert!(
        matches!(&err, AcpError::PolicyRefusal(r) if r.code == AGY_ACP_INTERACTIVE_ONLY),
        "{err:?}"
    );
    assert_eq!(acp_spawns(&env), 0, "a refusal spawns nothing");

    let stock = AcpRuntime::new(env.config());
    stock
        .run_turn(delegated_turn(), None, |_| {})
        .await
        .expect("the default admits it");
    assert_eq!(acp_spawns(&env), 1);
    stock.shutdown().await;
}

#[test]
fn local_interactive_classification_ignores_the_admission_mode() {
    let base = || PolicySignals::local_interactive();
    let with = |set: fn(&mut PolicySignals)| {
        let mut signals = base();
        set(&mut signals);
        signals
    };
    let cases: Vec<(PolicySignals, Option<&str>)> = vec![
        (base(), None),
        (base().with_local(false), Some(AGY_ACP_LOCAL_ONLY)),
        (
            base().with_header("x-codex-parent-thread-id", "p"),
            Some(AGY_ACP_INTERACTIVE_ONLY),
        ),
        (
            with(|s| s.combo_attempt = true),
            Some(AGY_ACP_INTERACTIVE_ONLY),
        ),
        (
            with(|s| s.subagent_fallback = true),
            Some(AGY_ACP_INTERACTIVE_ONLY),
        ),
        (
            with(|s| s.internal_decision_call = true),
            Some(AGY_ACP_INTERACTIVE_ONLY),
        ),
        (
            with(|s| s.unattended_http_turn = true),
            Some(AGY_ACP_INTERACTIVE_ONLY),
        ),
        (
            base().with_header("x-forwarded-for", "10.0.0.1"),
            Some(AGY_ACP_LOCAL_ONLY),
        ),
    ];
    for (signals, expected) in cases {
        let shared = local_interactive_acp_refusal(&signals).map(|r| r.code);
        assert_eq!(shared, expected, "{signals:?}");
        assert_eq!(
            agy_acp_policy_refusal(&signals, true).map(|r| r.code),
            expected
        );
        // The default mode short-circuits only Antigravity's own check.
        assert_eq!(agy_acp_policy_refusal(&signals, false), None);
        assert_eq!(
            local_interactive_acp_refusal(&signals).map(|r| r.code),
            expected
        );
    }
}

#[test]
fn http_owner_needs_a_principal_and_a_nonblank_thread() {
    // responseReplayOwnerKey("key:alpha", JSON.stringify(["http", "thread-a"])) from the TS source.
    let key = SessionOwnerKey::http("key:alpha", Some("thread-a")).unwrap();
    assert_eq!(
        key.as_str(),
        "53a21ed25cce8e8836f4ff8b6e592a4b02ca4cbc567a2cfdcb8992f3cb6053f2"
    );
    assert_eq!(
        SessionOwnerKey::http("key:alpha", Some("  thread-a  ")),
        Some(key.clone())
    );
    assert_eq!(
        SessionOwnerKey::http("key:alpha", Some("스레드\n\"x\""))
            .unwrap()
            .as_str(),
        "607ed2ce3b3d40d10fb0ad1dc83ca6be0af80fbe8f6088c4f252f8119383b54f"
    );
    for thread in [None, Some(""), Some(" \t ")] {
        assert_eq!(
            SessionOwnerKey::http("key:alpha", thread),
            None,
            "{thread:?}"
        );
    }
    assert_eq!(SessionOwnerKey::http("", Some("thread-a")), None);
    // JS trim strips U+FEFF but not U+0085.
    assert_eq!(SessionOwnerKey::http("key:alpha", Some("\u{FEFF}")), None);
    assert_eq!(
        SessionOwnerKey::http("key:alpha", Some("\u{FEFF}thread-a\u{FEFF}")),
        SessionOwnerKey::http("key:alpha", Some("thread-a"))
    );
    assert!(SessionOwnerKey::http("key:alpha", Some("\u{0085}")).is_some());
    assert_ne!(
        SessionOwnerKey::http("key:alpha", Some("thread-b")),
        Some(key.clone())
    );
    assert_ne!(
        SessionOwnerKey::http("key:beta", Some("thread-a")),
        Some(key)
    );
}

fn turn(prompt: &str, history: Vec<ChatMessage>, owner: Option<SessionOwnerKey>) -> TurnRequest {
    let mut req = interactive_request(prompt, None);
    if !history.is_empty() {
        req.messages = history;
    }
    req.session_owner = owner;
    req
}

#[tokio::test]
async fn keyed_http_turns_reuse_only_within_one_nonblank_thread() {
    let env = TestEnv::new("w2c-thread");
    let rt = AcpRuntime::new(env.config());
    let follow = |answer: &str| {
        vec![
            ChatMessage::user("hello"),
            ChatMessage::assistant(answer),
            ChatMessage::user("again"),
        ]
    };

    // No thread: the owner is None, so every turn starts fresh.
    let t1 = rt
        .run_turn(
            turn("hello", vec![], SessionOwnerKey::http("key:alpha", None)),
            None,
            |_| {},
        )
        .await
        .unwrap();
    let t2 = rt
        .run_turn(
            turn(
                "again",
                follow(&t1.text),
                SessionOwnerKey::http("key:alpha", Some("  ")),
            ),
            None,
            |_| {},
        )
        .await
        .unwrap();
    assert!(!t2.reused_live_process);
    assert_eq!(
        acp_spawns(&env),
        2,
        "a missing or blank thread starts a fresh session"
    );

    // Same principal and thread: the second turn reuses the live process.
    let a1 = rt
        .run_turn(
            turn(
                "hello",
                vec![],
                SessionOwnerKey::http("key:alpha", Some("thread-a")),
            ),
            None,
            |_| {},
        )
        .await
        .unwrap();
    let a2 = rt
        .run_turn(
            turn(
                "again",
                follow(&a1.text),
                SessionOwnerKey::http("key:alpha", Some("thread-a")),
            ),
            None,
            |_| {},
        )
        .await
        .unwrap();
    assert!(a2.reused_live_process);
    assert_eq!(acp_spawns(&env), 3);

    // Another thread of the same principal does not reach thread-a's session.
    let b = rt
        .run_turn(
            turn(
                "again",
                follow(&a1.text),
                SessionOwnerKey::http("key:alpha", Some("thread-b")),
            ),
            None,
            |_| {},
        )
        .await
        .unwrap();
    assert!(!b.reused_live_process);
    assert_eq!(acp_spawns(&env), 4);
    rt.shutdown().await;
}
