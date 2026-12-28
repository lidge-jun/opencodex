//! The Rust half of the shared answer vectors in native/ocx-e2e/vectors.
//!
//! tests/lib/ocx-core-shared-vectors.test.ts reads the same files for TypeScript. The files are read when
//! the test runs, so changing one expected value fails both suites without a rebuild.

use std::collections::BTreeSet;
use std::path::PathBuf;

use ocx_core_wasm::credential::{Credential, credential_generation};
use ocx_core_wasm::dispatch_json;
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};

const FOLDERS: [&str; 2] = ["credential", "pool"];

/// The kernels of the vector files, the ABI operation that answers each, and where it takes the time.
const KERNELS: [(&str, Call); 9] = [
    ("circuit.admit", Call::Abi("circuit_admit", Clock::Input)),
    ("circuit.peek", Call::Abi("circuit_peek", Clock::Input)),
    ("circuit.record", Call::Abi("circuit_record", Clock::Input)),
    ("credential.generation", Call::CredentialGeneration),
    (
        "pool.fail_over_after_429",
        Call::Abi("fail_over_after_429", Clock::Request),
    ),
    (
        "pool.select_account",
        Call::Abi("select_account", Clock::Input),
    ),
    (
        "protocol.evaluate_turn",
        Call::Abi("protocol_evaluate_turn", Clock::Unused),
    ),
    (
        "quota.classify_usage_failure",
        Call::Abi("classify_usage_failure", Clock::Unused),
    ),
    (
        "quota.parse_usage_output",
        Call::Abi("parse_quota", Clock::Unused),
    ),
];

#[derive(Clone, Copy)]
enum Call {
    Abi(&'static str, Clock),
    CredentialGeneration,
}

#[derive(Clone, Copy)]
enum Clock {
    Input,
    Request,
    Unused,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Vector {
    v: u32,
    id: String,
    kernel: String,
    origin: Origin,
    now: String,
    random: Vec<String>,
    /// Kept as text, because a credential's generation depends on the order of its keys.
    input: Box<RawValue>,
    expect: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Origin {
    kind: String,
    refs: Vec<String>,
    license: String,
}

fn load() -> Vec<Vector> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../ocx-e2e/vectors");
    let mut vectors = Vec::new();
    for folder in FOLDERS {
        let mut paths: Vec<PathBuf> = std::fs::read_dir(root.join(folder))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        paths.sort();
        for path in paths {
            let text = std::fs::read_to_string(&path).unwrap();
            let vector: Vector = serde_json::from_str(&text)
                .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
            assert_eq!(
                path.file_name().unwrap().to_str().unwrap(),
                format!("{}.json", vector.id)
            );
            assert!(
                vector.id.starts_with(&format!("{folder}.")),
                "{}",
                vector.id
            );
            vectors.push(vector);
        }
    }
    vectors
}

/// Epoch milliseconds of a time written as 2026-12-27T00:00:00Z.
fn epoch_ms(text: &str) -> u64 {
    let digits = |range: std::ops::Range<usize>| text[range].parse::<u64>().unwrap();
    assert_eq!(text.len(), 20, "{text}");
    let punctuation: String = text.chars().filter(|c| !c.is_ascii_digit()).collect();
    assert_eq!(punctuation, "--T::Z", "{text}");
    let (year, month, day) = (digits(0..4), digits(5..7), digits(8..10));
    let leap = |y: u64| (y.is_multiple_of(4) && !y.is_multiple_of(100)) || y.is_multiple_of(400);
    let month_days = [
        31,
        if leap(year) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let days = (1970..year)
        .map(|y| if leap(y) { 366 } else { 365 })
        .sum::<u64>()
        + month_days[..month as usize - 1].iter().sum::<u64>()
        + day
        - 1;
    (((days * 24 + digits(11..13)) * 60 + digits(14..16)) * 60 + digits(17..19)) * 1000
}

/// What the kernel answers, in the shape of a vector's expect.
fn answer(vector: &Vector) -> Value {
    let id = &vector.id;
    let call = KERNELS
        .iter()
        .find(|(kernel, _)| *kernel == vector.kernel)
        .unwrap_or_else(|| panic!("{id}: unknown kernel {}", vector.kernel))
        .1;
    let (operation, clock) = match call {
        Call::Abi(operation, clock) => (operation, clock),
        Call::CredentialGeneration => {
            let credential = Credential::from_json(vector.input.get()).unwrap();
            return json!({ "ok": true, "data": { "generation": credential_generation(&credential) } });
        }
    };
    let mut payload: Value = serde_json::from_str(vector.input.get()).unwrap();
    let timed = match clock {
        Clock::Input => Some(&mut payload),
        Clock::Request => Some(&mut payload["request"]),
        Clock::Unused => None,
    };
    if let Some(timed) = timed {
        let previous = timed
            .as_object_mut()
            .unwrap()
            .insert("nowMs".to_string(), json!(epoch_ms(&vector.now)));
        assert!(previous.is_none(), "{id}: the time comes from now only");
    }
    let request = json!({ "op": operation, "payload": payload }).to_string();
    let response: Value = serde_json::from_str(&dispatch_json(&request)).unwrap();
    if response["ok"] == json!(true) {
        json!({ "ok": true, "data": response["data"] })
    } else {
        json!({ "ok": false, "error": { "code": response["error"]["code"] } })
    }
}

/// JSON equality in which 1 and 1.0 are the same number, and 0 and -0.0 are not.
fn same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => match (a.as_i64(), b.as_i64()) {
            (Some(a), Some(b)) => a == b,
            _ => a.as_f64().map(f64::to_bits) == b.as_f64().map(f64::to_bits),
        },
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| same(a, b)))
        }
        _ => left == right,
    }
}

/// Every copy of value in which exactly one leaf is changed. An empty list or object counts as a leaf.
fn with_one_leaf_changed(value: &Value) -> Vec<Value> {
    match value {
        Value::Object(fields) if !fields.is_empty() => fields
            .iter()
            .flat_map(|(key, field)| {
                with_one_leaf_changed(field)
                    .into_iter()
                    .map(move |changed| {
                        let mut copy = fields.clone();
                        copy.insert(key.clone(), changed);
                        Value::Object(copy)
                    })
            })
            .collect(),
        Value::Array(items) if !items.is_empty() => items
            .iter()
            .enumerate()
            .flat_map(|(index, item)| {
                with_one_leaf_changed(item).into_iter().map(move |changed| {
                    let mut copy = items.clone();
                    copy[index] = changed;
                    Value::Array(copy)
                })
            })
            .collect(),
        Value::Number(number) => vec![json!(number.as_f64().unwrap() + 1.0)],
        Value::String(text) => vec![json!(format!("{text}x"))],
        Value::Bool(flag) => vec![json!(!flag)],
        _ => vec![json!("changed")],
    }
}

#[test]
fn every_vector_uses_the_agreed_format() {
    let vectors = load();
    for vector in &vectors {
        let id = &vector.id;
        assert_eq!(vector.v, 1, "{id}");
        assert_eq!(vector.origin.kind, "contract", "{id}");
        assert_eq!(vector.origin.license, "MIT", "{id}");
        assert!(!vector.origin.refs.is_empty(), "{id}");
        assert!(epoch_ms(&vector.now) > 0, "{id}");
        assert!(
            vector.random.is_empty(),
            "{id}: no kernel draws a random number"
        );
    }
    let covered: BTreeSet<&str> = vectors
        .iter()
        .map(|vector| vector.kernel.as_str())
        .collect();
    assert_eq!(covered, KERNELS.iter().map(|(kernel, _)| *kernel).collect());
}

#[test]
fn every_vector_has_the_expected_answer() {
    let failures: Vec<String> = load()
        .iter()
        .filter_map(|vector| {
            let actual = answer(vector);
            (!same(&actual, &vector.expect)).then(|| {
                format!(
                    "{}\n  expected {}\n  actual   {actual}",
                    vector.id, vector.expect
                )
            })
        })
        .collect();
    assert!(
        failures.is_empty(),
        "{} failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn a_change_to_any_expected_leaf_is_noticed() {
    for vector in load() {
        let actual = answer(&vector);
        for changed in with_one_leaf_changed(&vector.expect) {
            assert!(!same(&actual, &changed), "{}: {changed}", vector.id);
        }
    }
}
