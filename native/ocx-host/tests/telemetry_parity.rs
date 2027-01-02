#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use ocx_host::security::generate_csprng_hex_token;
use ocx_host::telemetry::install_id::{
    compute_install_day_hash, delete_telemetry_install_id, ensure_telemetry_install_id_at,
    is_valid_uuid_v4, read_telemetry_install_id, telemetry_id_path,
};
use ocx_host::telemetry::scheduler::{
    TelemetrySendOutcome, latest_completed_utc_day, resolve_next_eligible_telemetry_day,
    run_telemetry_tick, run_telemetry_tick_with, should_spawn_telemetry_timer,
};
use ocx_host::telemetry::state::{
    TelemetryConfig, TelemetryDecision, TelemetryEnv, TelemetryEnvOverride, TelemetryState,
    TelemetryStatusReason, clear_pending_telemetry_decision, end_telemetry_env_opt_out_with,
    is_telemetry_env_opt_out, read_telemetry_state_file, record_pending_telemetry_decision,
    record_telemetry_env_opt_out_with, resolve_telemetry_status, telemetry_state_path,
    with_pending_telemetry_decision, write_telemetry_state,
};
use ocx_host::telemetry::{DAY_MS, parse_calendar_utc_day_ms, parse_iso_timestamp_ms};

struct TempHome {
    dir: PathBuf,
}

impl TempHome {
    fn new(prefix: &str) -> Self {
        let suffix = generate_csprng_hex_token().unwrap();
        let dir =
            std::env::temp_dir().join(format!("{prefix}-{}-{}", std::process::id(), &suffix[..12]));
        fs::create_dir_all(&dir).unwrap();
        Self { dir }
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn env_opt_out_precedence_and_zero_outbound_sends() {
    assert_eq!(
        is_telemetry_env_opt_out(&TelemetryEnv::new(Some(" 0 "), Some("1"))),
        Some(TelemetryEnvOverride::OcxTelemetry)
    );
    for off in ["0", "false", "FALSE", "off", "No"] {
        assert_eq!(
            is_telemetry_env_opt_out(&TelemetryEnv::new(Some(off), None)),
            Some(TelemetryEnvOverride::OcxTelemetry),
            "expected opt-out for OCX_TELEMETRY={off}"
        );
    }
    for dnt in ["1", "true", "TRUE", "yes"] {
        assert_eq!(
            is_telemetry_env_opt_out(&TelemetryEnv::new(None, Some(dnt))),
            Some(TelemetryEnvOverride::DoNotTrack),
            "expected opt-out for DO_NOT_TRACK={dnt}"
        );
    }
    assert_eq!(
        is_telemetry_env_opt_out(&TelemetryEnv::new(Some("1"), Some("0"))),
        None
    );

    let home = TempHome::new("ocx-telemetry-env-optout");
    let now_ms = parse_iso_timestamp_ms("2026-06-10T12:00:00.000Z").unwrap();
    ensure_telemetry_install_id_at(&home.dir, now_ms - 3 * DAY_MS).unwrap();
    assert!(read_telemetry_install_id(&home.dir).is_some());

    let accepted = TelemetryConfig {
        decision: Some(TelemetryDecision::Accepted),
        decided_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
        notice_shown_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
    };
    let sends = AtomicUsize::new(0);
    for (env, expected_reason) in [
        (TelemetryEnv::new(Some("0"), None), "env-ocx-telemetry"),
        (TelemetryEnv::new(None, Some("1")), "env-do-not-track"),
    ] {
        assert!(!should_spawn_telemetry_timer(
            Some(&accepted),
            &env,
            &home.dir
        ));
        let res = run_telemetry_tick(&home.dir, Some(&accepted), &env, now_ms, |_| {
            sends.fetch_add(1, Ordering::SeqCst);
            TelemetrySendOutcome::Sent { status: 202 }
        });
        assert!(!res.sent);
        assert_eq!(res.reason, expected_reason);
    }
    assert_eq!(sends.load(Ordering::SeqCst), 0);
    assert!(read_telemetry_install_id(&home.dir).is_none());

    let read = read_telemetry_state_file(&home.dir);
    assert!(!read.unreadable);
    assert_eq!(
        read.state.ineligible_through_day.as_deref(),
        Some("2026-06-10")
    );
    assert!(read.state.env_opt_out_active_since.is_some());
}

#[test]
fn config_declined_and_awaiting_notice_send_zero_requests() {
    let home = TempHome::new("ocx-telemetry-config-optout");
    let now_ms = parse_iso_timestamp_ms("2026-06-10T12:00:00.000Z").unwrap();
    let env = TelemetryEnv::default();
    let sends = AtomicUsize::new(0);

    let declined = TelemetryConfig {
        decision: Some(TelemetryDecision::Declined),
        decided_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
        notice_shown_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
    };
    let r1 = run_telemetry_tick(&home.dir, Some(&declined), &env, now_ms, |_| {
        sends.fetch_add(1, Ordering::SeqCst);
        TelemetrySendOutcome::Sent { status: 202 }
    });
    assert!(!r1.sent);
    assert_eq!(r1.reason, "declined");
    assert!(!should_spawn_telemetry_timer(
        Some(&declined),
        &env,
        &home.dir
    ));

    let r2 = run_telemetry_tick(&home.dir, None, &env, now_ms, |_| {
        sends.fetch_add(1, Ordering::SeqCst);
        TelemetrySendOutcome::Sent { status: 202 }
    });
    assert!(!r2.sent);
    assert_eq!(r2.reason, "awaiting-notice");
    assert!(!should_spawn_telemetry_timer(None, &env, &home.dir));
    assert_eq!(sends.load(Ordering::SeqCst), 0);
}

#[test]
fn unreadable_and_symlink_state_files_fail_closed() {
    let home = TempHome::new("ocx-telemetry-unreadable");
    let now_ms = parse_iso_timestamp_ms("2026-06-10T12:00:00.000Z").unwrap();
    let env = TelemetryEnv::default();
    let accepted = TelemetryConfig {
        decision: Some(TelemetryDecision::Accepted),
        decided_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
        notice_shown_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
    };
    let state_path = telemetry_state_path(&home.dir);

    for bad in [
        "{not-json".to_owned(),
        r#"{"version":2,"sentDays":{}}"#.to_owned(),
        r#"{"version":1,"sentDays":{},"ineligibleThroughDay":"2026-02-30"}"#.to_owned(),
        r#"{"version":1,"sentDays":{},"envOptOutActiveSince":"not-a-date"}"#.to_owned(),
        r#"{"version":1,"sentDays":{},"envOptOutOwners":[{"pid":0,"since":"2026-06-01T00:00:00.000Z"}]}"#.to_owned(),
        r#"{"version":1,"sentDays":{},"pendingDecision":{"decision":"accepted"}}"#.to_owned(),
        " ".repeat(65 * 1024),
    ] {
        fs::write(&state_path, bad).unwrap();
        let read = read_telemetry_state_file(&home.dir);
        assert!(read.unreadable);
        let sends = AtomicUsize::new(0);
        let res = run_telemetry_tick(&home.dir, Some(&accepted), &env, now_ms, |_| {
            sends.fetch_add(1, Ordering::SeqCst);
            TelemetrySendOutcome::Sent { status: 202 }
        });
        assert!(!res.sent);
        assert_eq!(res.reason, "state-unreadable");
        assert_eq!(sends.load(Ordering::SeqCst), 0);
    }

    // Declined pendingDecision without decidedAt stays readable and blocks sending!
    fs::write(
        &state_path,
        r#"{"version":1,"sentDays":{},"pendingDecision":{"decision":"declined"}}"#,
    )
    .unwrap();
    let read = read_telemetry_state_file(&home.dir);
    assert!(!read.unreadable);
    assert_eq!(
        read.state
            .pending_decision
            .as_ref()
            .and_then(|d| d.decision),
        Some(TelemetryDecision::Declined)
    );
    let merged = with_pending_telemetry_decision(None, &home.dir);
    assert_eq!(
        resolve_telemetry_status(merged.as_ref(), &env).reason,
        TelemetryStatusReason::Declined
    );

    // Late-evening rebuild of an unreadable file extends ineligibleThroughDay by +6h into next UTC day.
    fs::write(&state_path, "corrupt").unwrap();
    let late_ms = parse_iso_timestamp_ms("2026-06-10T22:00:00.000Z").unwrap();
    clear_pending_telemetry_decision(&home.dir, late_ms);
    let rebuilt = read_telemetry_state_file(&home.dir);
    assert!(!rebuilt.unreadable);
    assert_eq!(
        rebuilt.state.ineligible_through_day.as_deref(),
        Some("2026-06-11")
    );
}

#[test]
fn env_opt_out_owners_and_mid_send_corruption_guard() {
    let home = TempHome::new("ocx-telemetry-owners");
    let day10_ms = parse_iso_timestamp_ms("2026-06-10T10:00:00.000Z").unwrap();
    let day12_ms = parse_iso_timestamp_ms("2026-06-12T10:00:00.000Z").unwrap();
    let accepted = TelemetryConfig {
        decision: Some(TelemetryDecision::Accepted),
        decided_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
        notice_shown_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
    };
    let env = TelemetryEnv::default();

    record_telemetry_env_opt_out_with(&home.dir, day10_ms, Some(4242), |_| true).unwrap();
    // While owner 4242 is alive, a tick cannot end the opt-out or send.
    let res = run_telemetry_tick_with(
        &home.dir,
        Some(&accepted),
        &env,
        day12_ms,
        |pid| pid == 4242,
        |_| panic!("must not send while opted-out owner is alive"),
    );
    assert!(!res.sent);
    assert_eq!(res.reason, "env-opt-out-pending");
    let st = read_telemetry_state_file(&home.dir).state;
    assert_eq!(st.ineligible_through_day.as_deref(), Some("2026-06-12"));

    // Once owner 4242 exits, ending the opt-out closes the period through day 12.
    let still_running =
        end_telemetry_env_opt_out_with(&home.dir, day12_ms, None, |_| false).unwrap();
    assert!(!still_running);
    let day14_ms = parse_iso_timestamp_ms("2026-06-14T10:00:00.000Z").unwrap();
    assert_eq!(latest_completed_utc_day(day14_ms), "2026-06-13");

    // Simulate state file becoming corrupt during send: Rust must NOT overwrite the corrupted file.
    let state_path = telemetry_state_path(&home.dir);
    let res = run_telemetry_tick_with(
        &home.dir,
        Some(&accepted),
        &env,
        day14_ms,
        |_| false,
        |req| {
            assert_eq!(req.day, "2026-06-13");
            fs::write(&state_path, "{corrupt-mid-send").unwrap();
            TelemetrySendOutcome::Sent { status: 202 }
        },
    );
    assert!(res.sent);
    assert!(read_telemetry_state_file(&home.dir).unreadable);
}

#[test]
fn ts_rust_cross_engine_parity_zero_duplicate_sends_and_preserves_identity_and_consent() {
    let home = TempHome::new("ocx-telemetry-ts-rust-parity");
    let install_id = "11111111-2222-4333-8444-555555555555";
    assert!(is_valid_uuid_v4(install_id));

    // Seed exact TS-authored config.json, telemetry-id.json, and telemetry-state.json.
    fs::write(
        home.dir.join("config.json"),
        serde_json::json!({
            "port": 10100,
            "telemetry": {
                "decision": "accepted",
                "decidedAt": "2026-06-05T12:00:00.000Z",
                "noticeShownAt": "2026-06-05T12:00:00.000Z"
            }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        telemetry_id_path(&home.dir),
        format!(
            "{}\n",
            serde_json::json!({
                "version": 1,
                "installId": install_id,
                "createdAt": "2026-06-06T01:00:00.000Z",
                "firstReportSent": true
            })
        ),
    )
    .unwrap();
    fs::write(
        telemetry_state_path(&home.dir),
        format!(
            "{}\n",
            serde_json::json!({
                "version": 1,
                "sentDays": {
                    "2026-06-06": "2026-06-07T02:00:00.000Z",
                    "2026-06-07": "2026-06-08T02:00:00.000Z"
                },
                "lastSentDay": "2026-06-07",
                "lastSentAt": "2026-06-08T02:00:00.000Z",
                "ineligibleThroughDay": null,
                "retryAfterUntil": null,
                "envOptOutActiveSince": null,
                "envOptOutOwners": [],
                "pendingDecision": null,
                "everReported": true
            })
        ),
    )
    .unwrap();

    let now_ms = parse_iso_timestamp_ms("2026-06-09T10:00:00.000Z").unwrap();
    let env = TelemetryEnv::default();
    let mut sent_days = Vec::new();

    // Tick 1: Rust reads TS config/state/id; skips already-sent 2026-06-06 and 2026-06-07, sends ONLY 2026-06-08!
    let r1 = run_telemetry_tick(&home.dir, None, &env, now_ms, |req| {
        sent_days.push(req.day.clone());
        assert_eq!(
            req.install_day_hash,
            compute_install_day_hash(install_id, "2026-06-08")
        );
        assert!(!req.new_install);
        TelemetrySendOutcome::Sent { status: 202 }
    });
    assert!(r1.sent);
    assert_eq!(r1.day.as_deref(), Some("2026-06-08"));
    assert_eq!(sent_days, vec!["2026-06-08"]);

    // Tick 2 on same day: 0 duplicate daily sends!
    let r2 = run_telemetry_tick(&home.dir, None, &env, now_ms + 60_000, |_| {
        panic!("must not duplicate daily send");
    });
    assert!(!r2.sent);
    assert_eq!(r2.reason, "up-to-date");

    // Verify installId preserved and written state JSON matches exact TS camelCase schema.
    let id_after = read_telemetry_install_id(&home.dir).unwrap();
    assert_eq!(id_after.install_id, install_id);
    assert!(id_after.first_report_sent);

    let raw_state: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(telemetry_state_path(&home.dir)).unwrap())
            .unwrap();
    assert_eq!(raw_state["version"], 1);
    assert_eq!(raw_state["lastSentDay"], "2026-06-08");
    assert_eq!(raw_state["everReported"], true);
    assert!(raw_state["sentDays"]["2026-06-06"].is_string());
    assert!(raw_state["sentDays"]["2026-06-07"].is_string());
    assert!(raw_state["sentDays"]["2026-06-08"].is_string());

    // Delete install id (simulating temporary opt-out) and verify everReported keeps newInstall = false!
    assert!(delete_telemetry_install_id(&home.dir));
    let next_day_ms = parse_iso_timestamp_ms("2026-06-10T10:00:00.000Z").unwrap();
    let r3 = run_telemetry_tick(&home.dir, None, &env, next_day_ms, |req| {
        assert_eq!(req.day, "2026-06-09");
        assert!(
            !req.new_install,
            "re-minted id after everReported=true must not be newInstall"
        );
        TelemetrySendOutcome::Sent { status: 202 }
    });
    assert!(r3.sent);

    // Verify 30-day sentDays pruning and retryAfterUntil backoff.
    let mut state = TelemetryState::empty();
    state.sent_days.insert(
        "2026-04-01".to_owned(),
        "2026-04-02T00:00:00.000Z".to_owned(),
    );
    state.sent_days.insert(
        "2026-06-08".to_owned(),
        "2026-06-09T00:00:00.000Z".to_owned(),
    );
    write_telemetry_state(&state, &home.dir, next_day_ms).unwrap();
    let pruned = read_telemetry_state_file(&home.dir).state;
    assert!(!pruned.sent_days.contains_key("2026-04-01"));
    assert!(pruned.sent_days.contains_key("2026-06-08"));

    // Verify pending decision survives write & retryAfterUntil blocks tick until expiry.
    record_pending_telemetry_decision(
        TelemetryConfig {
            decision: Some(TelemetryDecision::Accepted),
            decided_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
            notice_shown_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
        },
        &home.dir,
        next_day_ms,
    )
    .unwrap();
    let r4 = run_telemetry_tick(&home.dir, None, &env, next_day_ms, |_| {
        TelemetrySendOutcome::RetryAfter {
            status: 429,
            retry_after_ms: 900_000,
        }
    });
    assert!(!r4.sent);
    assert_eq!(r4.reason, "retry-after-backoff");
    let r5 = run_telemetry_tick(&home.dir, None, &env, next_day_ms + 300_000, |_| {
        panic!("must honor retryAfterUntil backoff");
    });
    assert!(!r5.sent);
    assert_eq!(r5.reason, "retry-after-backoff");

    // Verify D1 consent-day exclusion (decided on 2026-06-09 -> 2026-06-09 not eligible on 2026-06-10).
    let same_day_status = resolve_telemetry_status(
        Some(&TelemetryConfig {
            decision: Some(TelemetryDecision::Accepted),
            decided_at: Some("2026-06-09T01:00:00.000Z".to_owned()),
            notice_shown_at: None,
        }),
        &env,
    );
    let d1 = resolve_next_eligible_telemetry_day(
        &same_day_status,
        &TelemetryState::empty(),
        parse_calendar_utc_day_ms("2026-06-10").unwrap() + 1_000,
    );
    assert_eq!(d1.day, None);
    assert_eq!(d1.reason, "up-to-date");
}
