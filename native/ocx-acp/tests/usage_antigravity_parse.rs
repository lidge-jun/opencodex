//! Fixture tests for the official usage output parser and failure classifier.

use ocx_acp::{
    ModelFamily, QuotaSource, QuotaStatus, QuotaWindow, UsageParseError, classify_usage_failure,
    ocx_core_wasm, parse_usage_output,
};
use serde_json::{Value, json};

const USAGE_JSON: &str = include_str!("fixtures/agy_usage.json");
const PRINT_USAGE: &str = include_str!("fixtures/agy_print_usage.json");
const MODEL_TURN: &str = include_str!("fixtures/agy_print_model_turn.json");
const SIGNED_OUT: &str = include_str!("fixtures/agy_usage_signed_out.json");
const NOT_ELIGIBLE: &str = include_str!("fixtures/agy_usage_not_eligible.json");

const SOURCES: [QuotaSource; 2] = [QuotaSource::AgyUsageJson, QuotaSource::AgyPrintUsage];

fn edited(edit: impl FnOnce(&mut Value)) -> String {
    let mut value: Value = serde_json::from_str(PRINT_USAGE).unwrap();
    edit(&mut value);
    value.to_string()
}

#[test]
fn both_commands_map_to_the_same_groups() {
    let groups = parse_usage_output(USAGE_JSON, QuotaSource::AgyUsageJson).unwrap();
    assert_eq!(
        parse_usage_output(PRINT_USAGE, QuotaSource::AgyPrintUsage).unwrap(),
        groups
    );
    let summary: Vec<_> = groups
        .iter()
        .flat_map(|g| g.buckets.iter().map(move |b| (g, b)))
        .map(|(g, b)| {
            (
                g.family,
                b.id.as_str(),
                b.window,
                b.remaining_fraction,
                b.reset_at_ms,
            )
        })
        .collect();
    assert_eq!(
        summary,
        [
            (
                ModelFamily::Gemini,
                "gemini-weekly",
                QuotaWindow::Weekly,
                0.62,
                Some(1_796_358_139_000)
            ),
            (
                ModelFamily::Gemini,
                "gemini-5h",
                QuotaWindow::FiveHour,
                0.8625,
                Some(1_796_107_708_250)
            ),
            (
                ModelFamily::ClaudeGpt,
                "3p-weekly",
                QuotaWindow::Weekly,
                0.0,
                Some(1_796_609_100_000)
            ),
            // The epoch marks an untouched window.
            (
                ModelFamily::ClaudeGpt,
                "3p-5h",
                QuotaWindow::FiveHour,
                1.0,
                None
            ),
        ]
    );
    assert_eq!(groups[1].name, "Claude and GPT models");
    for (fixture, source) in [
        (USAGE_JSON, QuotaSource::AgyUsageJson),
        (PRINT_USAGE, QuotaSource::AgyPrintUsage),
        (MODEL_TURN, QuotaSource::AgyPrintUsage),
        (SIGNED_OUT, QuotaSource::AgyUsageJson),
        (NOT_ELIGIBLE, QuotaSource::AgyUsageJson),
    ] {
        assert_eq!(
            parse_usage_output(fixture, source),
            ocx_core_wasm::parse_usage_output(fixture, source)
        );
        assert_eq!(
            classify_usage_failure(fixture, ""),
            ocx_core_wasm::classify_usage_failure(fixture, "")
        );
    }
}

#[test]
fn a_model_turn_is_never_a_usage_answer() {
    for source in SOURCES {
        assert_eq!(
            parse_usage_output(MODEL_TURN, source),
            Err(UsageParseError::ModelTurn)
        );
        // Even one that looks like a complete answer.
        let disguised = edited(|v| v["num_turns"] = json!(1));
        assert_eq!(
            parse_usage_output(&disguised, source),
            Err(UsageParseError::ModelTurn)
        );
    }
}

#[test]
fn print_mode_requires_an_explicit_zero_turn_count() {
    let missing = edited(|v| {
        v.as_object_mut().unwrap().remove("num_turns");
    });
    assert_eq!(
        parse_usage_output(&missing, QuotaSource::AgyPrintUsage),
        Err(UsageParseError::NotUsage)
    );
    assert!(parse_usage_output(&missing, QuotaSource::AgyUsageJson).is_ok());
    for turns in [json!(null), json!("0"), json!(-1), json!(0.5)] {
        let odd = edited(|v| v["num_turns"] = turns.clone());
        for source in SOURCES {
            assert_eq!(
                parse_usage_output(&odd, source),
                Err(UsageParseError::NotUsage),
                "{turns}"
            );
        }
    }
}

#[test]
fn other_answers_are_rejected() {
    let not_usage = [
        String::new(),
        "Gemini Models 62%".to_string(),
        "[]".to_string(),
        "\"usage\"".to_string(),
        format!("{PRINT_USAGE} trailing"),
        edited(|v| v["status"] = json!("ERROR")),
        edited(|v| v["command"]["name"] = json!("credits")),
        edited(|v| v["command"] = Value::Null),
        edited(|v| v["command"]["data"] = json!({})),
        SIGNED_OUT.to_string(),
        NOT_ELIGIBLE.to_string(),
    ];
    let no_buckets = [
        edited(|v| v["command"]["data"]["groups"] = json!([])),
        edited(|v| v["command"]["data"]["groups"] = json!([null, 3, { "name": "Gemini Models" }])),
        edited(|v| {
            v["command"]["data"]["groups"] = json!([{ "name": "Gemini Models", "buckets": [{ "id": "x", "window": "weekly" }] }]);
        }),
    ];
    for (cases, expected) in [
        (&not_usage[..], UsageParseError::NotUsage),
        (&no_buckets[..], UsageParseError::NoBuckets),
    ] {
        for case in cases {
            for source in SOURCES {
                assert_eq!(parse_usage_output(case, source), Err(expected), "{case}");
            }
        }
    }
}

#[test]
fn odd_buckets_are_clamped_skipped_or_kept_as_other() {
    let output = edited(|v| {
        v["command"]["data"]["groups"] = json!([{
            "name": "Shared",
            "buckets": [
                { "id": "gemini-5h", "window": "5h", "remaining_fraction": 1.5 },
                { "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.1 },
                { "window": "weekly", "remaining_fraction": -2 },
                { "id": "gemini-month", "window": "monthly", "remaining_fraction": 0.5 },
                { "id": "text", "window": "5h", "remaining_fraction": "0.5" },
                { "remaining_fraction": 0.5 }
            ]
        }]);
    });
    let groups = parse_usage_output(&output, QuotaSource::AgyPrintUsage).unwrap();
    assert_eq!(groups.len(), 1);
    // The bucket ids name the family when the group does not.
    assert_eq!(groups[0].family, ModelFamily::Gemini);
    let buckets: Vec<_> = groups[0]
        .buckets
        .iter()
        .map(|b| (b.id.as_str(), b.window, b.remaining_fraction))
        .collect();
    assert_eq!(
        buckets,
        [
            ("gemini-5h", QuotaWindow::FiveHour, 1.0),
            ("weekly", QuotaWindow::Weekly, 0.0),
            ("gemini-month", QuotaWindow::Other, 0.5),
        ]
    );
}

#[test]
fn a_discarded_bucket_does_not_name_the_family() {
    let output = edited(|v| {
        v["command"]["data"]["groups"] = json!([{
            "name": "Shared",
            "buckets": [
                { "id": "gemini-5h" },
                { "id": "3p-weekly", "window": "weekly", "remaining_fraction": 0 }
            ]
        }]);
    });
    let groups = parse_usage_output(&output, QuotaSource::AgyPrintUsage).unwrap();
    assert_eq!(groups[0].family, ModelFamily::ClaudeGpt);
    assert_eq!(groups[0].buckets.len(), 1);
}

#[test]
fn reset_times_are_strict_utc() {
    let reset = |text: &str| {
        let output = edited(|v| {
            v["command"]["data"]["groups"][0]["buckets"][0]["reset_time"] = json!(text);
        });
        parse_usage_output(&output, QuotaSource::AgyPrintUsage).unwrap()[0].buckets[0].reset_at_ms
    };
    for (text, expected) in [
        ("1970-01-01T00:00:01Z", 1_000),
        ("2000-02-29T00:00:00Z", 951_782_400_000),
        ("2024-03-01T00:00:00Z", 1_709_251_200_000),
        ("2026-12-31T23:59:59.9999Z", 1_798_761_599_999),
        ("2100-03-01T00:00:00Z", 4_107_542_400_000),
        ("2027-01-01T00:00:00.5Z", 1_798_761_600_500),
    ] {
        assert_eq!(reset(text), Some(expected), "{text}");
    }
    for text in [
        "",
        "1970-01-01T00:00:00Z",
        "1969-12-31T23:59:59Z",
        "2026-02-29T00:00:00Z",
        "2100-02-29T00:00:00Z",
        "2026-13-01T00:00:00Z",
        "2026-12-00T00:00:00Z",
        "2026-12-01T24:00:00Z",
        "2026-12-01T00:00:00",
        "2026-12-01T00:00:00+09:00",
        "2026-12-01T00:00:00.Z",
        "2026-12-01T00:00:00.1éZ",
        "2026-12-1T00:00:00Z",
        "2026-12-01-01T00:00:00Z",
    ] {
        assert_eq!(reset(text), None, "{text}");
    }
}

#[test]
fn failures_are_classified_without_echoing_output() {
    for (stdout, stderr, expected) in [
        (SIGNED_OUT, "", QuotaStatus::NeedsLogin),
        (
            "",
            "Error: Please sign in to view account usage.",
            QuotaStatus::NeedsLogin,
        ),
        ("", "authentication required", QuotaStatus::NeedsLogin),
        (NOT_ELIGIBLE, "", QuotaStatus::NotEligible),
        (
            "",
            "Eligibility check failed: PERMISSION_DENIED (code 403)",
            QuotaStatus::NotEligible,
        ),
        // Both phrases: signing in again does not make the account eligible.
        (
            "Please sign in with another account.",
            "ELIGIBILITY CHECK FAILED",
            QuotaStatus::NotEligible,
        ),
        ("", "error: unknown command \"usage\"", QuotaStatus::Error),
        (
            "",
            "connect: 407 Proxy Authentication Required",
            QuotaStatus::Error,
        ),
        ("", "", QuotaStatus::Error),
    ] {
        assert_eq!(
            classify_usage_failure(stdout, stderr),
            expected,
            "{stdout}{stderr}"
        );
    }
}

#[test]
fn antigravity_conversion_edges_keep_ratio_and_past_reset_semantics() {
    for (remaining, expected) in [(0.0, 0.0), (0.5, 0.5), (1.0, 1.0)] {
        let output = edited(|value| {
            value["command"]["data"]["groups"][0]["buckets"][0]["remaining_fraction"] =
                json!(remaining);
        });
        let bucket =
            &parse_usage_output(&output, QuotaSource::AgyPrintUsage).unwrap()[0].buckets[0];
        assert_eq!(bucket.remaining_fraction, expected);
    }
    let tiny = edited(|value| {
        value["command"]["data"]["groups"][0]["buckets"][0]["remaining_fraction"] = json!(1e-20);
    });
    assert_eq!(
        parse_usage_output(&tiny, QuotaSource::AgyPrintUsage).unwrap()[0].buckets[0]
            .remaining_fraction,
        1e-20
    );
    for invalid in [Value::Null, json!("50")] {
        let output = edited(|value| {
            value["command"]["data"]["groups"] = json!([{
                "name": "Gemini Models",
                "buckets": [{
                    "id": "gemini-5h",
                    "window": "5h",
                    "remaining_fraction": invalid.clone()
                }]
            }]);
        });
        assert_eq!(
            parse_usage_output(&output, QuotaSource::AgyPrintUsage),
            Err(UsageParseError::NoBuckets)
        );
    }
    for with_count in [true, false] {
        let output = edited(|value| {
            let bucket = if with_count {
                json!({ "id": "gemini-5h", "window": "5h", "remaining": 1 })
            } else {
                json!({ "id": "gemini-5h", "window": "5h" })
            };
            value["command"]["data"]["groups"] = json!([{
                "name": "Gemini Models",
                "buckets": [bucket]
            }]);
        });
        assert_eq!(
            parse_usage_output(&output, QuotaSource::AgyPrintUsage),
            Err(UsageParseError::NoBuckets)
        );
    }
    let output = edited(|value| {
        value["command"]["data"]["groups"][0]["buckets"][0]["reset_time"] =
            json!("2000-01-01T00:00:00Z");
    });
    let bucket = &parse_usage_output(&output, QuotaSource::AgyPrintUsage).unwrap()[0].buckets[0];
    assert_eq!(bucket.remaining_at(2_000_000_000_000), 1.0);
}
