//! Unit, boundary, property, and fuzz-style tests for `ocx_wire::JsonDoc`.
#![forbid(unsafe_code)]

use ocx_wire::{JsString, JsonDoc, JsonError, JsonObject, JsonValue, ParseLimits};

#[test]
fn preserves_insertion_order_and_ecmascript_array_index_order() {
    let doc = JsonDoc::parse_str(
        r#"{"z":1,"b":2,"10":3,"2":4,"0":5,"01":6,"4294967294":7,"4294967295":8,"-1":9,"a":10}"#,
    )
    .expect("valid json");

    assert_eq!(
        doc.to_json_string(),
        r#"{"0":5,"2":4,"10":3,"4294967294":7,"z":1,"b":2,"01":6,"4294967295":8,"-1":9,"a":10}"#
    );
}

#[test]
fn duplicate_keys_last_wins_and_preserves_first_seen_position() {
    let doc = JsonDoc::parse_str(r#"{"a":1,"b":2,"a":3,"2":10,"0":20,"2":30}"#).unwrap();
    assert_eq!(doc.get("a"), Some(&JsonValue::Number(3.0)));
    assert_eq!(doc.get("2"), Some(&JsonValue::Number(30.0)));
    assert_eq!(doc.to_json_string(), r#"{"0":20,"2":30,"a":3,"b":2}"#);

    let emoji_dup = JsonDoc::parse_str(r#"{"\ud83d\ude00":1,"😀":2}"#).unwrap();
    assert_eq!(emoji_dup.to_json_string(), r#"{"😀":2}"#);
}

#[test]
fn surgical_get_set_remove_preserve_unknown_keys_and_env_literals() {
    let raw = r#"{"unknown_first":"${OPENAI_API_KEY}","port":8080,"nested":{"keep":"${SECRET_TOKEN}","drop_me":1},"tail":true}"#;
    let mut doc = JsonDoc::parse_str(raw).unwrap();

    assert_eq!(
        doc.get("unknown_first").and_then(JsonValue::as_str),
        Some("${OPENAI_API_KEY}")
    );
    let prev = doc.set("port", JsonValue::Number(9090.0)).unwrap();
    assert_eq!(prev, Some(JsonValue::Number(8080.0)));
    assert_eq!(
        doc.to_json_string(),
        r#"{"unknown_first":"${OPENAI_API_KEY}","port":9090,"nested":{"keep":"${SECRET_TOKEN}","drop_me":1},"tail":true}"#
    );

    doc.set_path(&["nested", "added"], JsonValue::from("${NEXT_VAR}"))
        .unwrap();
    let removed = doc.remove_path(&["nested", "drop_me"]).unwrap();
    assert_eq!(removed, Some(JsonValue::Number(1.0)));
    assert_eq!(
        doc.to_json_string(),
        r#"{"unknown_first":"${OPENAI_API_KEY}","port":9090,"nested":{"keep":"${SECRET_TOKEN}","added":"${NEXT_VAR}"},"tail":true}"#
    );

    let removed_top = doc.remove("port").unwrap();
    assert_eq!(removed_top, Some(JsonValue::Number(9090.0)));
    assert_eq!(doc.get("port"), None);
    doc.set("port", JsonValue::Number(3000.0)).unwrap();
    assert_eq!(
        doc.to_json_string(),
        r#"{"unknown_first":"${OPENAI_API_KEY}","nested":{"keep":"${SECRET_TOKEN}","added":"${NEXT_VAR}"},"tail":true,"port":3000}"#
    );
}

#[test]
fn patch_merge_distinguishes_absent_from_null_deletion() {
    let mut doc = JsonDoc::parse_str(
        r#"{"a":"keep","b":"delete_me","c":{"x":1,"y":2,"env":"${API_KEY}"},"unknown":{"z":true}}"#,
    )
    .unwrap();
    let patch = JsonDoc::parse_str(
        r#"{"b":null,"c":{"y":null,"w":3},"new_obj":{"stay":"ok","stripped":null},"2":9}"#,
    )
    .unwrap();

    doc.patch_merge_doc(&patch);
    assert_eq!(doc.get("b"), None);
    assert_eq!(doc.get("a"), Some(&JsonValue::from("keep")));
    assert_eq!(
        doc.get_path(&["c", "env"]).and_then(JsonValue::as_str),
        Some("${API_KEY}")
    );
    assert_eq!(
        doc.to_json_string(),
        r#"{"2":9,"a":"keep","c":{"x":1,"env":"${API_KEY}","w":3},"unknown":{"z":true},"new_obj":{"stay":"ok"}}"#
    );

    doc.set("explicit_null", JsonValue::Null).unwrap();
    assert_eq!(doc.get("explicit_null"), Some(&JsonValue::Null));
    assert!(doc.to_json_string().ends_with(r#","explicit_null":null}"#));
}

#[test]
fn numbers_match_ecmascript_formatting_and_boundaries() {
    let cases = [
        ("1.0", "1"),
        ("-0", "0"),
        ("-0.0", "0"),
        ("9007199254740991", "9007199254740991"),
        ("9007199254740992", "9007199254740992"),
        ("9007199254740993", "9007199254740992"),
        ("-9007199254740991", "-9007199254740991"),
        ("1e20", "100000000000000000000"),
        ("1e21", "1e+21"),
        ("1e-6", "0.000001"),
        ("1e-7", "1e-7"),
        ("0.00000123", "0.00000123"),
        ("0.000000123", "1.23e-7"),
        ("5e-324", "5e-324"),
        ("1.7976931348623157e308", "1.7976931348623157e+308"),
        ("1e400", "null"),
        ("-1e400", "null"),
        ("1e-400", "0"),
        ("-1e-400", "0"),
    ];
    for (raw, expected) in cases {
        let doc = JsonDoc::parse_str(raw).unwrap_or_else(|e| panic!("failed {raw}: {e}"));
        assert_eq!(doc.to_json_string(), expected, "number {raw}");
    }

    let mut obj = JsonObject::new();
    obj.set("nan", JsonValue::Number(f64::NAN));
    obj.set("inf", JsonValue::Number(f64::INFINITY));
    obj.set("ninf", JsonValue::Number(f64::NEG_INFINITY));
    obj.set("nzero", JsonValue::Number(-0.0));
    assert_eq!(
        JsonDoc::from_value(JsonValue::Object(obj)).to_json_string(),
        r#"{"nan":null,"inf":null,"ninf":null,"nzero":0}"#
    );
}

#[test]
fn preserves_unpaired_surrogates_and_emoji_in_keys_and_values() {
    let cases = [
        (r#""\ud800""#, r#""\ud800""#),
        (r#""\udc00""#, r#""\udc00""#),
        (r#""\uD800""#, r#""\ud800""#),
        (r#""a\ud800b\udfffc""#, r#""a\ud800b\udfffc""#),
        (r#""\ud83d\ude00""#, "\"😀\""),
        (r#""\udc00\ud800""#, r#""\udc00\ud800""#),
        (r#""\ud800\ud83d\ude00""#, "\"\\ud800😀\""),
        (r#"{"\ud800":1,"a":2}"#, r#"{"\ud800":1,"a":2}"#),
        (
            r#"{"\ud800":1,"\uD800":2,"emoji":"👨‍👩‍👧‍👦"}"#,
            "{\"\\ud800\":2,\"emoji\":\"👨‍👩‍👧‍👦\"}",
        ),
    ];
    for (raw, expected) in cases {
        let doc = JsonDoc::parse_str(raw).unwrap_or_else(|e| panic!("failed {raw}: {e}"));
        assert_eq!(doc.to_json_string(), expected, "input {raw}");
    }

    let valid_utf16 = JsString::from_utf16(vec![0xD83D, 0xDE00]);
    assert_eq!(valid_utf16, JsString::from("😀"));
    assert!(!valid_utf16.has_lone_surrogate());
    assert_eq!(valid_utf16.as_str(), Some("😀"));
    assert_eq!(valid_utf16.as_utf16(), None);

    let index_from_utf16 = JsString::from_utf16(vec![u16::from(b'0')]);
    assert_eq!(index_from_utf16, JsString::from("0"));
    let mut index_doc = JsonDoc::empty_object();
    index_doc
        .set(index_from_utf16, JsonValue::Number(1.0))
        .unwrap();
    index_doc.set("0", JsonValue::Number(2.0)).unwrap();
    assert_eq!(index_doc.to_json_string(), r#"{"0":2}"#);

    let lone = JsString::from_utf16(vec![0xD800]);
    assert!(lone.has_lone_surrogate());
    assert_eq!(lone.as_str(), None);
    assert_eq!(lone.as_utf16(), Some(&[0xD800u16][..]));
    assert_eq!(lone.to_utf16(), vec![0xD800]);
}

#[test]
fn handles_deep_nesting_iteratively_and_enforces_depth_cap() {
    let depth = 500;
    let nested_arr = format!("{}1{}", "[".repeat(depth), "]".repeat(depth));
    let doc = JsonDoc::parse_str(&nested_arr).expect("depth 500 within default limit");
    assert_eq!(doc.to_json_string(), nested_arr);
    let cloned = doc.clone();
    assert_eq!(doc, cloned);
    drop(cloned);
    drop(doc);

    let too_deep = format!("{}1{}", "[".repeat(1025), "]".repeat(1025));
    let err = JsonDoc::parse_str(&too_deep).unwrap_err();
    assert!(matches!(
        err,
        JsonError::DepthLimitExceeded {
            max_depth: 1024,
            ..
        }
    ));

    let node_err = JsonDoc::parse_str_with_limits(
        "[1,2,3,4,5]",
        ParseLimits {
            max_depth: 64,
            max_nodes: 3,
        },
    )
    .unwrap_err();
    assert!(matches!(
        node_err,
        JsonError::NodeLimitExceeded { max_nodes: 3, .. }
    ));

    let mut non_obj = JsonDoc::parse_str("42").unwrap();
    assert_eq!(non_obj.remove("a"), Err(JsonError::NotAnObject));
    assert_eq!(non_obj.remove_path(&["a"]), Err(JsonError::NotAnObject));

    let very_deep = format!("{}1{}", "[".repeat(8000), "]".repeat(8000));
    let limits = ParseLimits {
        max_depth: 10_000,
        max_nodes: 20_000,
    };
    let deep_doc = JsonDoc::parse_str_with_limits(&very_deep, limits).unwrap();
    assert_eq!(deep_doc.to_json_string(), very_deep);
    let deep_clone = deep_doc.clone();
    assert_eq!(deep_doc, deep_clone);
    drop(deep_clone);
    drop(deep_doc);

    let deep_obj_depth = 2000;
    let mut base_s = String::new();
    let mut patch_s = String::new();
    for _ in 0..deep_obj_depth {
        base_s.push_str(r#"{"k":"#);
        patch_s.push_str(r#"{"k":"#);
    }
    base_s.push_str(r#"{"keep":1,"drop":2}"#);
    patch_s.push_str(r#"{"drop":null,"add":3}"#);
    for _ in 0..deep_obj_depth {
        base_s.push('}');
        patch_s.push('}');
    }
    let mut base_doc = JsonDoc::parse_str_with_limits(&base_s, limits).unwrap();
    let patch_doc = JsonDoc::parse_str_with_limits(&patch_s, limits).unwrap();
    base_doc.patch_merge_doc(&patch_doc);
    assert!(base_doc.to_json_string().contains(r#"{"keep":1,"add":3}"#));
}

#[test]
fn rejects_invalid_json_grammar_and_never_panics_on_fuzz_inputs() {
    let invalid = [
        "",
        "   ",
        "\u{feff}{}",
        "01",
        "-01",
        "+1",
        "1.",
        ".5",
        "1e",
        "1e+",
        "NaN",
        "Infinity",
        "undefined",
        "[1,]",
        r#"{"a":1,}"#,
        r#"{a:1}"#,
        "\"unterminated",
        "\"raw\nnewline\"",
        "\"raw\ttab\"",
        "\"\\x20\"",
        "\"\\u123\"",
        "\"\\uZZZZ\"",
        "1 2",
        "[",
        "{",
        "]",
        "}",
        r#"{"a" 1}"#,
    ];
    for raw in invalid {
        assert!(
            JsonDoc::parse_str(raw).is_err(),
            "expected error for {raw:?}"
        );
    }

    // Deterministic pseudo-random byte and grammar fuzzing: must never panic.
    let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
    let alphabet = b"[]{}\":,0123456789-.eE+truefalsn\\uDd89abcf \t\r\n\x00\xff";
    for case in 0..2000 {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let len = (state as usize % 96) + 1;
        let mut buf = Vec::with_capacity(len);
        for _ in 0..len {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let idx = ((state >> 32) as usize) % alphabet.len();
            buf.push(alphabet[idx]);
        }
        if let Ok(doc) = JsonDoc::parse_bytes(&buf) {
            let emitted = doc.to_json_string();
            let reparsed = JsonDoc::parse_str(&emitted)
                .unwrap_or_else(|e| panic!("case {case} emitted unparseable json {emitted}: {e}"));
            assert_eq!(reparsed.to_json_string(), emitted);
        }
    }
}

#[test]
fn large_object_index_transition_preserves_order_across_mutations() {
    let mut doc = JsonDoc::empty_object();
    for i in 0..40 {
        doc.set(format!("k{i:02}"), JsonValue::Number(i as f64))
            .unwrap();
    }
    doc.set("10", JsonValue::Number(100.0)).unwrap();
    doc.set("2", JsonValue::Number(200.0)).unwrap();
    doc.set("k05", JsonValue::Number(555.0)).unwrap();
    doc.remove("k00").unwrap();
    doc.remove("k20").unwrap();
    doc.set("k00", JsonValue::Number(999.0)).unwrap();

    let keys: Vec<String> = doc
        .root()
        .as_object()
        .unwrap()
        .keys()
        .into_iter()
        .map(|k| k.to_string())
        .collect();
    assert_eq!(keys[0], "2");
    assert_eq!(keys[1], "10");
    assert_eq!(keys[2], "k01");
    assert_eq!(keys[6], "k05");
    assert_eq!(keys.last().map(String::as_str), Some("k00"));
    assert_eq!(doc.get("k05"), Some(&JsonValue::Number(555.0)));
    assert_eq!(doc.get("k20"), None);
}

#[test]
fn crate_manifest_forbids_serde_json_preserve_order_and_sets_layer_1() {
    let manifest = include_str!("../Cargo.toml");
    assert!(
        !manifest.contains("preserve_order"),
        "serde_json/preserve_order is forbidden in ocx-wire"
    );
    assert!(manifest.contains("[package.metadata.ocx]"));
    assert!(manifest.contains("layer = 1"));
    assert!(manifest.contains("[lints]"));
    assert!(manifest.contains("workspace = true"));
    let workspace_manifest = include_str!("../../Cargo.toml");
    assert!(workspace_manifest.contains("unsafe_code = \"forbid\""));
    assert!(workspace_manifest.contains("disallowed_methods = \"deny\""));
}
