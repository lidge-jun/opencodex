//! The quota contract where goat2-usage, which reads the buckets, answers differently on its own.

use goat2_usage::usage_antigravity::usage_windows;
use ocx_core_wasm::quota::{
    ModelFamily, QuotaBucket, QuotaGroup, QuotaSource, QuotaStatus, QuotaWindow,
    UnifiedAccountQuota, UsageParseError, parse_usage_output,
};
use serde_json::{Value, json};

const SOURCES: [QuotaSource; 2] = [QuotaSource::AgyUsageJson, QuotaSource::AgyPrintUsage];

fn answer(groups: Value) -> Value {
    json!({
        "status": "SUCCESS",
        "num_turns": 0,
        "command": { "name": "usage", "data": { "groups": groups } }
    })
}

/// The groups of an answer, which must not depend on the command that printed it.
fn groups(answer: &Value) -> Result<Vec<QuotaGroup>, UsageParseError> {
    let [usage, print] = SOURCES.map(|source| parse_usage_output(&answer.to_string(), source));
    assert_eq!(usage, print, "{answer}");
    usage
}

fn buckets(buckets: Value) -> Result<Vec<QuotaBucket>, UsageParseError> {
    let mut groups = groups(&answer(json!([{ "name": "Gemini", "buckets": buckets }])))?;
    assert_eq!(groups.len(), 1);
    Ok(groups.remove(0).buckets)
}

fn reset(reset_time: Value) -> Option<u64> {
    let bucket =
        json!({ "id": "b", "window": "5h", "remaining_fraction": 0.5, "reset_time": reset_time });
    buckets(json!([bucket])).unwrap()[0].reset_at_ms
}

#[test]
fn a_reset_is_read_only_from_utc_to_the_second() {
    for (text, expected) in [
        ("1970-01-01T00:00:00.001Z", 1),
        ("1970-01-01T00:00:01Z", 1_000),
        ("2024-02-29T23:59:59Z", 1_709_251_199_000),
        ("2026-12-31T23:59:59.5Z", 1_798_761_599_500),
        ("2026-12-31T23:59:59.9999Z", 1_798_761_599_999),
        (" 2026-12-31T23:59:59Z\u{a0}", 1_798_761_599_000),
        ("9999-12-31T23:59:59.999Z", 253_402_300_799_999),
    ] {
        assert_eq!(reset(json!(text)), Some(expected), "{text}");
    }
    // goat2-usage reads each of these as a time.
    for text in [
        "2026-12-27T14:00:00+09:00",
        "2026-12-27T14:00:00-00:00",
        "2026-12-27T14:00Z",
        "2026-12-27T14:00.5Z",
        "2026-12-27T14:00.500Z",
        "2026-12-27t14:00:00Z",
        "2026-12-27T14:00:00z",
        "2026-12-27T24:00:00Z",
        "2026-12-27T23:59:60Z",
    ] {
        assert!(
            goat2_usage::time::parse_rfc3339_ms(text).is_some(),
            "{text}"
        );
        assert_eq!(reset(json!(text)), None, "{text}");
    }
    for value in [
        json!("1970-01-01T00:00:00Z"),
        json!("1969-12-31T23:59:59Z"),
        json!("0000-01-01T00:00:01Z"),
        json!("2026-02-29T00:00:00Z"),
        json!("2100-02-29T00:00:00Z"),
        json!("2026-12-27T14:60:00Z"),
        json!("2026-12-27T14:00:61Z"),
        json!("2026-12-27T14:00:00.Z"),
        json!("2026-12-27T14:00:00.1éZ"),
        json!("2026-12-27"),
        json!(""),
        json!(null),
        json!(1_798_761_599_000_u64),
        json!({}),
    ] {
        assert_eq!(reset(value.clone()), None, "{value}");
    }
}

#[test]
fn only_a_numeric_fraction_makes_a_bucket() {
    for fraction in [json!(null), json!("0.5"), json!(true), json!([]), json!({})] {
        let bucket = json!({ "id": "b", "window": "5h", "remaining_fraction": fraction });
        assert_eq!(
            buckets(json!([bucket])),
            Err(UsageParseError::NoBuckets),
            "{bucket}"
        );
    }
    // goat2-usage reads these from their counts.
    for bucket in [
        json!({ "id": "b", "window": "5h", "remaining": 12, "limit": 48 }),
        json!({ "id": "b", "window": "5h", "remaining": 0 }),
        json!({ "id": "b", "window": "5h", "remaining": 1, "remaining_fraction": null }),
    ] {
        let output = answer(json!([{ "name": "Gemini", "buckets": [bucket] }]));
        assert!(usage_windows(&output).is_some(), "{output}");
        assert_eq!(groups(&output), Err(UsageParseError::NoBuckets), "{output}");
    }
}

#[test]
fn a_fraction_stays_the_same_double_from_zero_to_one() {
    for (text, expected) in [
        ("-0.0", 0.0),
        ("-3", 0.0),
        ("1", 1.0),
        ("1.25", 1.0),
        ("18446744073709551615", 1.0),
        ("5e-324", 5e-324),
        ("1e-20", 1e-20),
        ("0.1", 0.1),
        ("0.6200118660926819", 0.6200118660926819),
    ] {
        let fraction: Value = serde_json::from_str(text).unwrap();
        let read = buckets(json!([{ "id": "b", "remaining_fraction": fraction }])).unwrap()[0]
            .remaining_fraction;
        assert_eq!(read.to_bits(), f64::to_bits(expected), "{text}");
    }
}

#[test]
fn ids_belong_to_their_group_and_the_first_one_stays() {
    let bucket = |id: &str, fraction: f64| json!({ "id": id, "window": "5h", "remaining_fraction": fraction });
    let output = answer(json!([
        { "name": "Gemini", "buckets": [bucket("shared", 0.9), bucket("shared", 0.1)] },
        { "name": "Claude", "buckets": [bucket("shared", 0.2)] },
        { "name": "Empty", "buckets": [] },
        { "name": "No list" },
        null
    ]));
    // goat2-usage keeps one list for all groups, and the last bucket of an id.
    assert_eq!(usage_windows(&output).unwrap().len(), 1);
    let read: Vec<_> = groups(&output)
        .unwrap()
        .into_iter()
        .map(|group| {
            let fractions: Vec<f64> = group.buckets.iter().map(|b| b.remaining_fraction).collect();
            (group.family, group.name, fractions)
        })
        .collect();
    assert_eq!(
        read,
        [
            (ModelFamily::Gemini, "Gemini".to_string(), vec![0.9]),
            (ModelFamily::ClaudeGpt, "Claude".to_string(), vec![0.2]),
        ]
    );
}

#[test]
fn labels_are_trimmed_cut_and_replaced_by_the_window() {
    // The cut leaves the space before "tail", and it stays part of the id.
    let long = format!("{} tail", "x".repeat(99));
    // Here it leaves spaces only, which must not turn another window into one of the two known ones.
    let [session, weekly] = ["5h", "weekly"].map(|name| format!("{name}{}tail", " ".repeat(100)));
    let read: Vec<_> = buckets(json!([
        { "id": long, "window": " weekly ", "remaining_fraction": 1 },
        { "id": " ", "window": "5h", "remaining_fraction": 1 },
        { "id": null, "window": "monthly", "remaining_fraction": 1 },
        { "id": "no window", "remaining_fraction": 1 },
        { "id": 7, "window": null, "remaining_fraction": 1 },
        { "id": "long session", "window": session, "remaining_fraction": 1 },
        { "window": weekly, "remaining_fraction": 1 }
    ]))
    .unwrap()
    .into_iter()
    .map(|bucket| (bucket.id, bucket.window))
    .collect();
    assert_eq!(
        read,
        [
            (format!("{} ", "x".repeat(99)), QuotaWindow::Weekly),
            ("5h".to_string(), QuotaWindow::FiveHour),
            ("monthly".to_string(), QuotaWindow::Other),
            ("no window".to_string(), QuotaWindow::Other),
            ("long session".to_string(), QuotaWindow::Other),
            (format!("weekly{}", " ".repeat(94)), QuotaWindow::Other),
        ]
    );
}

#[test]
fn a_refusal_names_its_reason() {
    let good = answer(json!([{ "name": "Gemini", "buckets": [
        { "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.5 }
    ] }]));
    let edited = |key: &str, value: Value| {
        let mut output = good.clone();
        *output.pointer_mut(key).unwrap() = value;
        output
    };
    for (output, expected) in [
        (edited("/num_turns", json!(1)), UsageParseError::ModelTurn),
        (edited("/num_turns", json!(null)), UsageParseError::NotUsage),
        (edited("/num_turns", json!("0")), UsageParseError::NotUsage),
        (edited("/num_turns", json!(-1)), UsageParseError::NotUsage),
        // goat2-usage trims the status.
        (
            edited("/status", json!(" SUCCESS ")),
            UsageParseError::NotUsage,
        ),
        (edited("/command", json!(null)), UsageParseError::NotUsage),
        (
            edited("/command/data/groups", json!(null)),
            UsageParseError::NotUsage,
        ),
        (
            edited("/command/data/groups", json!([])),
            UsageParseError::NoBuckets,
        ),
    ] {
        assert_eq!(groups(&output), Err(expected), "{output}");
    }
    let mut no_turns = good.clone();
    no_turns.as_object_mut().unwrap().remove("num_turns");
    let [usage, print] = SOURCES.map(|source| parse_usage_output(&no_turns.to_string(), source));
    assert_eq!(usage, groups(&good));
    assert_eq!(print, Err(UsageParseError::NotUsage));
}

#[test]
fn a_window_past_its_reset_is_read_and_no_longer_current() {
    let read = groups(&answer(json!([{ "name": "Gemini", "buckets": [
        { "id": "past", "window": "5h", "remaining_fraction": 0, "reset_time": "2000-01-01T00:00:00Z" },
        { "id": "ahead", "window": "weekly", "remaining_fraction": 0, "reset_time": "2100-01-01T00:00:00Z" }
    ] }])))
    .unwrap();
    assert_eq!(read[0].buckets[0].reset_at_ms, Some(946_684_800_000));
    let now_ms = 1_798_761_599_000;
    let quota = UnifiedAccountQuota {
        provider: "antigravity".to_string(),
        status: QuotaStatus::Ok,
        source: Some(QuotaSource::AgyUsageJson),
        checked_at_ms: now_ms,
        groups: read,
        refused: None,
        detail: None,
        stale: false,
    };
    let current: Vec<_> = quota
        .current_buckets(ModelFamily::Gemini, None, now_ms)
        .map(|bucket| bucket.id.as_str())
        .collect();
    assert_eq!(current, ["ahead"]);
}

/// This crate turns on float_roundtrip of serde_json, so Cargo builds goat2-usage with it too. Without it,
/// as when that crate is tested on its own, serde_json reads each of these fractions one bit off.
#[test]
fn goat2_usage_shares_the_exact_float_reading_of_this_crate() {
    for text in [
        "0.9073038322028689",
        "0.48183792520110524",
        "0.09066012848436433",
    ] {
        let expected: f64 = text.parse().unwrap();
        let stdout = answer(json!([{ "name": "Gemini", "buckets": [
            { "id": "b", "window": "5h", "remaining_fraction": "FRACTION" }
        ] }]))
        .to_string()
        .replace("\"FRACTION\"", text);
        let read = parse_usage_output(&stdout, QuotaSource::AgyPrintUsage).unwrap();
        assert_eq!(
            read[0].buckets[0].remaining_fraction.to_bits(),
            expected.to_bits(),
            "{text}"
        );
        let windows = usage_windows(&serde_json::from_str(&stdout).unwrap()).unwrap();
        assert_eq!(
            windows[0].used_percent.to_bits(),
            ((1.0 - expected) * 100.0).to_bits(),
            "{text}"
        );
    }
}
