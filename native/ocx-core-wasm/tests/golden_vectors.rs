//! Mutation proof for the moved WASM ABI golden corpus.

use ocx_core_wasm::dispatch_json;
use serde_json::{Value, json};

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

fn vectors() -> Vec<Value> {
    serde_json::from_str(include_str!(
        "../../ocx-e2e/vectors/wasm/golden_parity_vectors.json"
    ))
    .unwrap()
}

#[test]
fn every_golden_expected_leaf_mutation_fails_the_rust_reader() {
    for vector in vectors() {
        let name = vector["name"].as_str().unwrap();
        let actual: Value =
            serde_json::from_str(&dispatch_json(&vector["request"].to_string())).unwrap();
        if let Some(expected) = vector.get("expected") {
            for changed in with_one_leaf_changed(expected) {
                assert_ne!(
                    &actual, &changed,
                    "golden vector `{name}` accepted a changed expected leaf"
                );
            }
        } else {
            let expected = vector["expectedErrorCode"].as_str().unwrap();
            let changed = format!("{expected}x");
            assert_ne!(
                actual["error"]["code"].as_str(),
                Some(changed.as_str()),
                "golden vector `{name}` accepted a changed expected error code"
            );
        }
    }
}
