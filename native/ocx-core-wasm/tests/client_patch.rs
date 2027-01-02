//! Comprehensive tests for `ocx_core_wasm::client_patch`:
//! - All 8 target client config shapes (Claude Code, Codex TOML, OpenCode JSONC,
//!   Gemini CLI JSON + dotenv, Cursor JSON, OpenClaw JSON5, Kimi/Grok TOML, dotenv)
//! - Zero-byte round-trip invariant & user-edit preservation while enabled
//! - Traps T1–T2 (sibling key order) and T5 (TOML table boundary isolation)
//! - Adversarial inputs and JSON ABI dispatch parity

use ocx_core_wasm::abi::{ABI_VERSION, dispatch_json};
use ocx_core_wasm::client_patch::{
    DotenvUpsert, JsonUpsert, PatchErrorCode, TomlKeyPath, TomlKeyUpsert, TomlPatchRequest,
    TomlTableUpsert, missing_line_end_fingerprint, parse_dotenv, patch_dotenv, patch_jsonc,
    patch_toml,
};
use serde_json::{Map, Value, json};

fn call_abi(op: &str, payload: Value) -> Value {
    let raw = dispatch_json(&json!({ "op": op, "payload": payload }).to_string());
    serde_json::from_str(&raw).unwrap()
}

fn svec(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

fn obj(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => panic!("expected JSON object"),
    }
}

#[test]
fn claude_code_json_roundtrip_and_user_edits_preserve_sibling_order() {
    let original = "{\n  \"theme\": \"dark\",\n  \"env\": {\n    \"USER_FIRST\": \"alpha\",\n    \"USER_LAST\": \"omega\"\n  },\n  \"permissions\": {\n    \"allow\": [\"Read\"]\n  }\n}\n";
    let upserts = vec![
        JsonUpsert {
            path: svec(&["env", "HTTPS_PROXY"]),
            value: json!("http://127.0.0.1:10100"),
        },
        JsonUpsert {
            path: svec(&["env", "NO_PROXY"]),
            value: json!("localhost,127.0.0.1"),
        },
    ];
    let enabled = patch_jsonc(original, &[], &upserts, &[]).unwrap();
    let parsed: Value = serde_json::from_str(&enabled.text).unwrap();
    assert_eq!(
        parsed["env"]["HTTPS_PROXY"],
        json!("http://127.0.0.1:10100")
    );
    assert_eq!(parsed["env"]["USER_FIRST"], json!("alpha"));

    // Trap T1/T2: removing owned keys restores exact 0-byte diff and never reorders siblings.
    let disabled = patch_jsonc(
        &enabled.text,
        &[svec(&["env", "HTTPS_PROXY"]), svec(&["env", "NO_PROXY"])],
        &[],
        &[svec(&["env"])],
    )
    .unwrap();
    assert_eq!(disabled.text, original);

    // User edits unrelated keys while enabled; disabling preserves every user edit verbatim.
    let user_edited = enabled.text.replace(
        "\"USER_FIRST\": \"alpha\",",
        "\"USER_FIRST\": \"beta\",\n    \"USER_MID\": \"gamma\",",
    );
    let after_disable = patch_jsonc(
        &user_edited,
        &[svec(&["env", "HTTPS_PROXY"]), svec(&["env", "NO_PROXY"])],
        &[],
        &[svec(&["env"])],
    )
    .unwrap();
    let expected = original.replace(
        "\"USER_FIRST\": \"alpha\",",
        "\"USER_FIRST\": \"beta\",\n    \"USER_MID\": \"gamma\",",
    );
    assert_eq!(after_disable.text, expected);
}

#[test]
fn opencode_jsonc_preserves_comments_trailing_commas_and_key_order() {
    let original = "// OpenCode global config\n{\n\t\"$schema\": \"https://opencode.example/config.json\",\n\t\"provider\": {\n\t\t/* user anthropic block */\n\t\t\"anthropic\": {\n\t\t\t\"options\": { \"timeout\": 30000 },\n\t\t}, // keep trailing comma\n\t},\n\t\"theme\": \"system\",\n}\n";
    let ocx_provider = json!({
        "npm": "@ai-sdk/openai-compatible",
        "options": { "baseURL": "http://127.0.0.1:10100/v1" },
        "models": { "openai/gpt-5": { "limit": { "context": 200000 } } }
    });
    let enabled = patch_jsonc(
        original,
        &[],
        &[JsonUpsert {
            path: svec(&["provider", "opencodex"]),
            value: ocx_provider,
        }],
        &[],
    )
    .unwrap();
    assert!(enabled.text.contains("/* user anthropic block */"));
    assert!(enabled.text.contains("// keep trailing comma"));
    assert!(enabled.text.contains("\t\t\"opencodex\": {"));

    let disabled = patch_jsonc(
        &enabled.text,
        &[svec(&["provider", "opencodex"])],
        &[],
        &[svec(&["provider"])],
    )
    .unwrap();
    assert_eq!(disabled.text, original);
    assert!(disabled.retained.is_empty());
}

#[test]
fn gemini_cli_paired_jsonc_and_dotenv_roundtrip_and_user_edits() {
    let orig_settings = "\u{FEFF}// Gemini CLI settings\r\n{\r\n  \"ui\": {\r\n    \"theme\": \"Default\"\r\n  }\r\n}\r\n";
    let orig_env =
        "\u{FEFF}# User Gemini env\r\nCUSTOM_FLAG=\"keep me\"\r\nEXPORT_ONLY='line1\r\nline2'";
    let env_fp = missing_line_end_fingerprint(orig_env);
    assert!(env_fp.is_some());

    let settings_on = patch_jsonc(
        orig_settings,
        &[],
        &[JsonUpsert {
            path: svec(&["security", "auth", "selectedType"]),
            value: json!("gemini-api-key"),
        }],
        &[],
    )
    .unwrap();
    assert!(settings_on.text.starts_with('\u{FEFF}'));
    assert!(
        settings_on
            .text
            .contains("\"selectedType\": \"gemini-api-key\"")
    );

    let env_on = patch_dotenv(
        orig_env,
        &[],
        &[
            DotenvUpsert {
                key: "GOOGLE_GEMINI_BASE_URL".to_owned(),
                value: "http://127.0.0.1:10100".to_owned(),
            },
            DotenvUpsert {
                key: "GEMINI_API_KEY".to_owned(),
                value: "opencodex-local".to_owned(),
            },
        ],
        None,
    )
    .unwrap();
    assert!(env_on.text.starts_with('\u{FEFF}'));
    let parsed_env = parse_dotenv(&env_on.text).unwrap();
    assert_eq!(
        parsed_env.get("CUSTOM_FLAG").map(String::as_str),
        Some("keep me")
    );
    assert_eq!(
        parsed_env.get("GOOGLE_GEMINI_BASE_URL").map(String::as_str),
        Some("http://127.0.0.1:10100")
    );

    // Zero-byte round-trip for both files.
    let settings_off = patch_jsonc(
        &settings_on.text,
        &[svec(&["security", "auth", "selectedType"])],
        &[],
        &[],
    )
    .unwrap();
    assert_eq!(settings_off.text, orig_settings);

    let env_off = patch_dotenv(
        &env_on.text,
        &svec(&["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"]),
        &[],
        env_fp.as_deref(),
    )
    .unwrap();
    assert_eq!(env_off.text, orig_env);
}

#[test]
fn cursor_json_shape_preserves_dotted_keys_and_sibling_order() {
    let original = "{\n  \"editor.fontSize\": 14,\n  \"cursor.general.enableShadowWorkspace\": true,\n  \"workbench.colorTheme\": \"Default Dark+\"\n}\n";
    let enabled = patch_jsonc(
        original,
        &[],
        &[JsonUpsert {
            path: svec(&["cursor.openaiBaseUrl"]),
            value: json!("http://127.0.0.1:10100/v1"),
        }],
        &[],
    )
    .unwrap();
    // Updating an existing sibling-adjacent key replaces in place without reordering.
    let updated = patch_jsonc(
        &enabled.text,
        &[],
        &[JsonUpsert {
            path: svec(&["cursor.openaiBaseUrl"]),
            value: json!("http://127.0.0.1:10200/v1"),
        }],
        &[],
    )
    .unwrap();
    let idx_font = updated.text.find("editor.fontSize").unwrap();
    let idx_shadow = updated
        .text
        .find("cursor.general.enableShadowWorkspace")
        .unwrap();
    let idx_theme = updated.text.find("workbench.colorTheme").unwrap();
    let idx_url = updated.text.find("cursor.openaiBaseUrl").unwrap();
    assert!(idx_font < idx_shadow && idx_shadow < idx_theme && idx_theme < idx_url);

    let disabled =
        patch_jsonc(&updated.text, &[svec(&["cursor.openaiBaseUrl"])], &[], &[]).unwrap();
    assert_eq!(disabled.text, original);
}

#[test]
fn openclaw_json5_preserves_unquoted_keys_single_quotes_hex_and_comments() {
    const LOOPBACK_PLACEHOLDER: &str = "opencodex-local";
    let original = "// OpenClaw JSON5\n{\n  gateway: {\n    port: 0x1F90,\n    timeout: +.5,\n    label: 'it\\'s local',\n  },\n  models: {\n    providers: {\n      custom: { apiKey: 'keep' },\n    }, /* trailing */\n  },\n}\n";
    let enabled = patch_jsonc(
        original,
        &[],
        &[
            JsonUpsert {
                path: svec(&["models", "mode"]),
                value: json!("merge"),
            },
            JsonUpsert {
                path: svec(&["models", "providers", "opencodex"]),
                value: json!({
                    "baseUrl": "http://127.0.0.1:10100/v1",
                    "apiKey": LOOPBACK_PLACEHOLDER,
                    "api": "openai-responses"
                }),
            },
        ],
        &[],
    )
    .unwrap();
    assert!(enabled.text.contains("port: 0x1F90,"));
    assert!(enabled.text.contains("label: 'it\\'s local',"));
    assert!(enabled.text.contains("/* trailing */"));

    let disabled = patch_jsonc(
        &enabled.text,
        &[
            svec(&["models", "mode"]),
            svec(&["models", "providers", "opencodex"]),
        ],
        &[],
        &[svec(&["models"]), svec(&["models", "providers"])],
    )
    .unwrap();
    assert_eq!(disabled.text, original);
}

#[test]
fn codex_toml_isolates_root_keys_features_and_provider_tables_trap_t5() {
    let original = "\u{FEFF}# User Codex config\nmodel = \"gpt-5\"\nnote = \"\"\"\n[model_providers.opencodex]\nopenai_base_url = \"https://not-real.example\"\n\"\"\"\n\n[mcp_servers.\"user-tool\"]\ncommand = \"tool\"\n";
    let enabled = patch_toml(&TomlPatchRequest {
        before: original.to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![TomlTableUpsert {
            path: svec(&["model_providers", "opencodex"]),
            value: obj(json!({
                "name": "OpenCodex Proxy",
                "base_url": "http://127.0.0.1:10100/v1",
                "wire_api": "responses",
                "requires_openai_auth": true,
                "headers": { "X-Client": "ocx" }
            })),
        }],
        remove_keys: vec![],
        upsert_keys: vec![
            TomlKeyUpsert {
                table: vec![],
                key: "openai_base_url".to_owned(),
                value: json!("http://127.0.0.1:10100/v1"),
            },
            TomlKeyUpsert {
                table: svec(&["features"]),
                key: "fast_mode".to_owned(),
                value: json!(true),
            },
        ],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();

    // Trap T5: root key MUST sit strictly before `[mcp_servers."user-tool"]`, never inside it.
    let idx_root_url = enabled
        .text
        .find("openai_base_url = \"http://127.0.0.1:10100/v1\"")
        .unwrap();
    let idx_mcp = enabled.text.find("[mcp_servers.\"user-tool\"]").unwrap();
    let idx_features = enabled.text.find("[features]").unwrap();
    let idx_provider = enabled.text.rfind("[model_providers.opencodex]").unwrap();
    assert!(idx_root_url < idx_mcp);
    assert!(idx_mcp < idx_features);
    assert!(idx_features < idx_provider);
    assert!(
        enabled.text.find("[model_providers.opencodex]").unwrap() < idx_root_url,
        "decoy inside multiline string must remain intact before injected root key"
    );
    assert!(
        enabled
            .text
            .contains("openai_base_url = \"https://not-real.example\"")
    );

    // Zero-byte round-trip restoration.
    let disabled = patch_toml(&TomlPatchRequest {
        before: enabled.text.clone(),
        remove_tables: vec![svec(&["model_providers", "opencodex"])],
        upsert_tables: vec![],
        remove_keys: vec![
            TomlKeyPath {
                table: vec![],
                key: "openai_base_url".to_owned(),
            },
            TomlKeyPath {
                table: svec(&["features"]),
                key: "fast_mode".to_owned(),
            },
        ],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    assert_eq!(disabled.text, original);

    // User edits unrelated root key and adds a new section while enabled -> preserved verbatim.
    let user_edited = enabled.text.replace(
        "model = \"gpt-5\"\n",
        "model = \"gpt-5.4\"\napproval_policy = \"on-request\"\n",
    ) + "\n[user_section]\nflag = 42\n";
    let disabled_after_edit = patch_toml(&TomlPatchRequest {
        before: user_edited,
        remove_tables: vec![svec(&["model_providers", "opencodex"])],
        upsert_tables: vec![],
        remove_keys: vec![
            TomlKeyPath {
                table: vec![],
                key: "openai_base_url".to_owned(),
            },
            TomlKeyPath {
                table: svec(&["features"]),
                key: "fast_mode".to_owned(),
            },
        ],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    let expected = original.replace(
        "model = \"gpt-5\"\n",
        "model = \"gpt-5.4\"\napproval_policy = \"on-request\"\n",
    ) + "\n[user_section]\nflag = 42\n";
    assert_eq!(disabled_after_edit.text, expected);
}

#[test]
fn kimi_and_grok_toml_preserve_user_tables_and_array_tables_trap_t5() {
    // Kimi config with quoted model key segment and user provider.
    let kimi_orig = "# Kimi Code config\r\n[providers.moonshot]\r\nbase_url = \"https://api.moonshot.example/v1\"\r\n";
    let kimi_on = patch_toml(&TomlPatchRequest {
        before: kimi_orig.to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![
            TomlTableUpsert {
                path: svec(&["providers", "opencodex"]),
                value: obj(json!({
                    "type": "openai_legacy",
                    "base_url": "http://127.0.0.1:10100/v1"
                })),
            },
            TomlTableUpsert {
                path: svec(&["models", "opencodex/gpt-5"]),
                value: obj(json!({
                    "provider": "opencodex",
                    "model": "openai/gpt-5",
                    "max_context_size": 200000
                })),
            },
        ],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    assert!(kimi_on.text.contains("[models.\"opencodex/gpt-5\"]\r\n"));
    let kimi_off = patch_toml(&TomlPatchRequest {
        before: kimi_on.text,
        remove_tables: vec![
            svec(&["providers", "opencodex"]),
            svec(&["models", "opencodex/gpt-5"]),
        ],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    assert_eq!(kimi_off.text, kimi_orig);

    // Grok config with `[[array]]` tables and absent EOF newline.
    let grok_orig = "# Grok config\n[model_providers.xai]\nbase_url = \"https://api.x.example/v1\"\n\n[[model.grok.reasoning_efforts]]\neffort = \"high\"";
    let fp = missing_line_end_fingerprint(grok_orig);
    let grok_on = patch_toml(&TomlPatchRequest {
        before: grok_orig.to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![
            TomlTableUpsert {
                path: svec(&["model_providers", "opencodex"]),
                value: obj(json!({ "base_url": "http://127.0.0.1:10100/v1" })),
            },
            TomlTableUpsert {
                path: svec(&["model", "opencodex/grok-4"]),
                value: obj(json!({ "provider": "opencodex", "model": "grok-4" })),
            },
        ],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    assert!(grok_on.text.contains("[[model.grok.reasoning_efforts]]"));
    let grok_off = patch_toml(&TomlPatchRequest {
        before: grok_on.text,
        remove_tables: vec![
            svec(&["model_providers", "opencodex"]),
            svec(&["model", "opencodex/grok-4"]),
        ],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: fp,
    })
    .unwrap();
    assert_eq!(grok_off.text, grok_orig);
}

#[test]
fn dotenv_linear_time_grammar_and_surgical_edits() {
    // 400k empty lines must complete in linear time without regex backtracking.
    let huge = format!("{}# end\n", "\n".repeat(400_000));
    assert!(parse_dotenv(&huge).unwrap().is_empty());

    let parsed = parse_dotenv(
        "A=1\nexport B = 'x y' # c\nC=\"l1\\nl2\"\nD: yaml\nE=\nexport = 1\nF=a#b\nG=`q'\"`\n",
    )
    .unwrap();
    assert_eq!(parsed["A"], "1");
    assert_eq!(parsed["B"], "x y");
    assert_eq!(parsed["C"], "l1\nl2");
    assert_eq!(parsed["D"], "yaml");
    assert_eq!(parsed["E"], "");
    assert_eq!(parsed["export"], "1");
    assert_eq!(parsed["F"], "a");
    assert_eq!(parsed["G"], "q'\"");

    let text = "# top\n\nexport U=old # mine\nA='1\n2'\n\nK=k\n";
    let removed = patch_dotenv(text, &svec(&["U", "K"]), &[], None).unwrap();
    assert_eq!(removed.text, "# top\n\n# mine\nA='1\n2'\n\n");

    let updated = patch_dotenv(
        text,
        &[],
        &[
            DotenvUpsert {
                key: "U".to_owned(),
                value: "new".to_owned(),
            },
            DotenvUpsert {
                key: "N".to_owned(),
                value: "n".to_owned(),
            },
        ],
        None,
    )
    .unwrap();
    assert_eq!(
        updated.text,
        "# top\n\nU=new # mine\nA='1\n2'\n\nK=k\nN=n\n"
    );
}

#[test]
fn jsonc_zero_byte_roundtrip_matrix_and_deterministic_fuzz() {
    let cases = [
        ("{}\n", false),
        ("{\n  \"a\": 1\n}\n", false),
        ("{\n\t\"a\": 1, // note\n\t// tail\n}\n", false),
        ("{\"a\":1}", false),
        ("{ \"a\": 1 }", false),
        ("{\r\n  \"a\": 1\r\n}\r\n", false),
        ("{\n  \"a\": 1\n  /* tail */ }", false),
        ("{\n  \"provider\": {}\n}\n", true),
        ("{\n  \"provider\": {\n    // keep\n  }\n}\n", true),
        ("{ /* mine */ }", false),
        ("{  }\n", false),
        ("{\n}\n", false),
        ("{\n\n\t\n}\n", false),
        ("{\"provider\":{  }}\n", true),
        ("{\r\n  \"provider\": {\r\n  }\r\n}\r\n", true),
        ("{\"theme\":\"system\" \n}\n", false),
        ("{\n  \"a\": 1,  \n  \"b\": 2\t \n}\n", false),
        ("{\n  \"a\": 1, \n}\n", false),
        ("{ /* mine */  \n}\n", false),
        ("{\n  // mine \n}\n", false),
        ("{\n  /* mine */ }", false),
        ("\u{FEFF}{\n  \"a\": 1\n}\n", false),
        ("\u{FEFF}{  }\n", false),
        ("\u{FEFF}{\"a\":1\n}", false),
        ("{\"a\":\"}//{\",\"b\":\"/*\"}", false),
    ];
    let path = svec(&["provider", "opencodex"]);
    let payload = json!({ "npm": "x", "models": { "a/b": { "limit": 1, "list": [1, { "deep": null }], "empty": {} } } });
    for (source, keep_provider) in cases {
        let added = patch_jsonc(
            source,
            &[],
            &[JsonUpsert {
                path: path.clone(),
                value: payload.clone(),
            }],
            &[],
        )
        .unwrap_or_else(|e| panic!("add failed on {source:?}: {e}"));
        let kept = if keep_provider {
            vec![svec(&["provider"])]
        } else {
            vec![]
        };
        let removed = patch_jsonc(&added.text, std::slice::from_ref(&path), &[], &kept)
            .unwrap_or_else(|e| panic!("remove failed on {source:?}: {e}"));
        assert_eq!(removed.text, source, "roundtrip mismatch for {source:?}");
        assert!(removed.retained.is_empty());
    }

    // Deterministic LCG fuzz over 400 JSON5 documents.
    let mut seed: u64 = 20261228;
    let mut next = |limit: usize| -> usize {
        seed = (seed.wrapping_mul(1103515245).wrapping_add(12345)) % 2147483648;
        ((seed / 65536) as usize) % limit
    };
    let gaps = [
        "",
        " ",
        "\n",
        "\n  ",
        " \n",
        " /* c */ ",
        " // c\n",
        " // c \n  ",
        "\n\n\t",
    ];
    let scalars = [
        "1", "-0.5e3", "'q\\'}'", "\"//\"", "null", "true", "Infinity", "0xF",
    ];
    for round in 0..400 {
        let keep_provider = round % 2 == 0;
        let bom = if next(2) == 0 { "" } else { "\u{FEFF}" };
        let g1 = gaps[next(gaps.len())];
        let g2 = gaps[next(gaps.len())];
        let g3 = gaps[next(gaps.len())];
        let g4 = gaps[next(gaps.len())];
        let v0 = scalars[next(scalars.len())];
        let v1 = scalars[next(scalars.len())];
        let trailing = if next(2) == 0 { "" } else { "," };
        let prov = if keep_provider {
            format!(",provider:{g2}{{{g3}mine:{g4}{v1}{trailing}{g2}}}")
        } else {
            String::new()
        };
        let doc = format!("{bom}{g1}{{{g2}'k0'{g3}:{g4}{v0}{prov}{trailing}{g2}}}{g1}");
        let added = patch_jsonc(
            &doc,
            &[],
            &[JsonUpsert {
                path: path.clone(),
                value: payload.clone(),
            }],
            &[],
        )
        .unwrap_or_else(|e| panic!("fuzz add failed on round {round} ({doc:?}): {e}"));
        let kept = if keep_provider {
            vec![svec(&["provider"])]
        } else {
            vec![]
        };
        let removed = patch_jsonc(&added.text, std::slice::from_ref(&path), &[], &kept)
            .unwrap_or_else(|e| panic!("fuzz remove failed on round {round} ({doc:?}): {e}"));
        assert_eq!(
            removed.text, doc,
            "fuzz roundtrip mismatch on round {round}"
        );
    }
}

#[test]
fn adversarial_inputs_refuse_without_corruption() {
    // Comment inside owned JSON member or value -> CommentConflict.
    let err = patch_jsonc(
        "{\"provider\":{\"opencodex\":{/* mine */}}}",
        &[svec(&["provider", "opencodex"])],
        &[],
        &[svec(&["provider"])],
    )
    .unwrap_err();
    assert_eq!(err.code, PatchErrorCode::CommentConflict);

    // Comment inside created container -> retained empty container.
    let retained = patch_jsonc(
        "{\n  \"provider\": {\n    // mine\n    \"opencodex\": {}\n  }\n}\n",
        &[svec(&["provider", "opencodex"])],
        &[],
        &[],
    )
    .unwrap();
    assert_eq!(retained.text, "{\n  \"provider\": {\n    // mine\n  }\n}\n");
    assert_eq!(retained.retained, vec![svec(&["provider"])]);

    // Duplicate keys (including unicode escape spelling).
    let dup1 = patch_jsonc("{\"a\":1,\"a\":2}", &[], &[], &[]).unwrap_err();
    assert_eq!(dup1.code, PatchErrorCode::DuplicateKey);
    let dup2 = patch_jsonc("{\"a\":1,\"\\u0061\":2}", &[], &[], &[]).unwrap_err();
    assert_eq!(dup2.code, PatchErrorCode::DuplicateKey);

    // Nested/unterminated block comments, non-object root, bad syntax, deep nesting.
    for bad in [
        "/* outer /* inner */ still bad */ {}",
        "{\"a\": 1",
        "{\"a\": \"unterminated}",
        "{\"a\": 01}",
        "{\"a\": foo}",
        "{\"a\": 1} trailing",
        " \u{FEFF}{}",
        "\u{FEFF}\u{FEFF}{}",
    ] {
        assert_eq!(
            patch_jsonc(bad, &[], &[], &[]).unwrap_err().code,
            PatchErrorCode::InvalidSyntax,
            "expected InvalidSyntax for {bad:?}"
        );
    }
    assert_eq!(
        patch_jsonc("[1, 2]", &[], &[], &[]).unwrap_err().code,
        PatchErrorCode::NonObjectRoot
    );
    let deep = format!(
        "{}{}",
        "{\"a\":".repeat(1002),
        "1".to_owned() + &"}".repeat(1002)
    );
    assert_eq!(
        patch_jsonc(&deep, &[], &[], &[]).unwrap_err().code,
        PatchErrorCode::NestingLimitExceeded
    );

    // TOML adversarial inputs: invalid syntax, duplicate keys, inline/dotted owned tables,
    // comment conflict inside owned table, array-of-tables collision, integer overflow.
    for bad_toml in [
        "key = \"unterminated\n",
        "key = \"\"\"\nunterminated\n",
        "[unclosed\na = 1\n",
        "a = 1\na = 2\n",
        "[t]\na = 1\n[t]\nb = 2\n",
        "x = 99999999999999999999999999999\n",
        "arr = [1, 2\n",
        "arr = [1, invalid_bare]\n",
        "arr = [1 2]\n",
        "bad line without equals\n",
        "a = 1\n[a]\nb = 2\n",
        "a = 1\na.b = 2\n",
        "x = 2026-01-01 broken\n",
        "\u{FEFF}\u{FEFF}a = 1\n",
        "café = 1\n",
        "a = café\n",
    ] {
        assert!(
            patch_toml(&TomlPatchRequest {
                before: bad_toml.to_owned(),
                remove_tables: vec![],
                upsert_tables: vec![],
                remove_keys: vec![],
                upsert_keys: vec![],
                keep_empty_tables: vec![],
                restore_absent_trailing_newline_fingerprint: None,
            })
            .is_err(),
            "expected TOML error for {bad_toml:?}"
        );
    }

    let dotted_err = patch_toml(&TomlPatchRequest {
        before: "model_providers.opencodex.base_url = \"http://127.0.0.1:10100/v1\"\n".to_owned(),
        remove_tables: vec![svec(&["model_providers", "opencodex"])],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap_err();
    assert_eq!(dotted_err.code, PatchErrorCode::UnsupportedLayout);

    let comment_toml_err = patch_toml(&TomlPatchRequest {
        before:
            "[model_providers.opencodex]\n# user note\nbase_url = \"http://127.0.0.1:10100/v1\"\n"
                .to_owned(),
        remove_tables: vec![svec(&["model_providers", "opencodex"])],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap_err();
    assert_eq!(comment_toml_err.code, PatchErrorCode::CommentConflict);

    // Dotenv adversarial inputs: duplicate managed key, unclosed quote, value needing quotes.
    assert_eq!(
        patch_dotenv("U=1\nU=2\n", &svec(&["U"]), &[], None)
            .unwrap_err()
            .code,
        PatchErrorCode::DuplicateKey
    );
    assert_eq!(
        patch_dotenv("A=\"unclosed\n", &[], &[], None)
            .unwrap_err()
            .code,
        PatchErrorCode::InvalidSyntax
    );
    assert_eq!(
        patch_dotenv(
            "",
            &[],
            &[DotenvUpsert {
                key: "U".to_owned(),
                value: "needs quotes".to_owned(),
            }],
            None,
        )
        .unwrap_err()
        .code,
        PatchErrorCode::InvalidValue
    );
}

#[test]
fn json_abi_exposes_client_patch_ops_with_exact_numbers_and_error_codes() {
    let jsonc_res = call_abi(
        "client_patch_jsonc",
        json!({
            "before": "{\n  \"a\": 1\n}\n",
            "upsert": [{ "path": ["offset"], "value": -1 }]
        }),
    );
    assert_eq!(jsonc_res["ok"], json!(true));
    assert_eq!(jsonc_res["abiVersion"], json!(ABI_VERSION));
    assert_eq!(
        jsonc_res["data"]["text"],
        json!("{\n  \"a\": 1,\n  \"offset\": -1\n}\n")
    );

    let toml_res = call_abi(
        "client_patch_toml",
        json!({
            "before": "model = \"gpt-5\"\n",
            "upsertKeys": [{ "table": [], "key": "retry_offset", "value": -2 }]
        }),
    );
    assert_eq!(toml_res["ok"], json!(true));
    assert_eq!(
        toml_res["data"]["text"],
        json!("model = \"gpt-5\"\nretry_offset = -2\n")
    );

    let dotenv_res = call_abi(
        "client_patch_dotenv",
        json!({
            "before": "A=1\n",
            "upsert": [{ "key": "B", "value": "2" }]
        }),
    );
    assert_eq!(dotenv_res["ok"], json!(true));
    assert_eq!(dotenv_res["data"]["text"], json!("A=1\nB=2\n"));

    let bad_res = call_abi(
        "client_patch_jsonc",
        json!({ "before": "{\"a\":1,\"a\":2}" }),
    );
    assert_eq!(bad_res["ok"], json!(false));
    assert_eq!(bad_res["error"]["code"], json!("duplicate_key"));

    // Nested structs must reject tuple/array encoding under strict ABI object rules.
    let bad_shape = call_abi(
        "client_patch_jsonc",
        json!({ "before": "{}", "upsert": [[["a"], 1]] }),
    );
    assert_eq!(bad_shape["ok"], json!(false));
    assert_eq!(bad_shape["error"]["code"], json!("invalid_json"));
}

#[test]
fn toml_handles_multibyte_utf8_del_escapes_and_array_table_boundaries() {
    // Non-ASCII UTF-8 inside multiline basic/literal strings and arrays must never panic.
    let utf8_doc = "note = \"\"\"café — 한국어\"\"\"\narr = ['''日本語''', \"emoji\"]\n\n[[servers]]\nname = \"alpha\"\n[servers.env]\nA = \"1\"\n\n[[servers]]\nname = \"beta\"\n[servers.env]\nA = \"2\"\n";
    let patched = patch_toml(&TomlPatchRequest {
        before: utf8_doc.to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![TomlTableUpsert {
            path: svec(&["model_providers", "opencodex"]),
            value: obj(json!({
                "base_url": "http://127.0.0.1:10100/v1",
                "label": "a\u{007f}b"
            })),
        }],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    assert!(patched.text.contains("label = \"a\\u007Fb\""));
    let restored = patch_toml(&TomlPatchRequest {
        before: patched.text,
        remove_tables: vec![svec(&["model_providers", "opencodex"])],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    assert_eq!(restored.text, utf8_doc);

    // Array-of-tables collisions must fail closed with UnsupportedLayout.
    let key_vs_array = patch_toml(&TomlPatchRequest {
        before: "[[features]]\nname = \"x\"\n".to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![TomlKeyUpsert {
            table: svec(&["features"]),
            key: "fast_mode".to_owned(),
            value: json!(true),
        }],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap_err();
    assert_eq!(key_vs_array.code, PatchErrorCode::UnsupportedLayout);

    let subtable_under_array = patch_toml(&TomlPatchRequest {
        before: "[[model_providers]]\nname = \"x\"\n".to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![TomlTableUpsert {
            path: svec(&["model_providers", "opencodex"]),
            value: obj(json!({ "base_url": "http://127.0.0.1:10100/v1" })),
        }],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap_err();
    assert_eq!(subtable_under_array.code, PatchErrorCode::UnsupportedLayout);
}

fn patch_toml_noop(
    before: &str,
) -> Result<ocx_core_wasm::client_patch::PatchResult, ocx_core_wasm::client_patch::PatchError> {
    patch_toml(&TomlPatchRequest {
        before: before.to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
}

#[test]
fn toml_skips_nested_array_comments_without_corrupting_quotes() {
    let doc = "arr = [[1, # \"\n2], 3]\nother = [[1, # ]\n2], 3] # tail\n";
    let patched = patch_toml(&TomlPatchRequest {
        before: doc.to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![TomlKeyUpsert {
            table: svec(&["features"]),
            key: "fast_mode".to_owned(),
            value: json!(true),
        }],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    assert!(patched.text.starts_with(doc));
    assert!(patched.text.contains("[features]\nfast_mode = true\n"));
}

#[test]
fn toml_allows_newlines_inside_inline_table_values_and_rejects_outside() {
    let valid = "x = { text = \"\"\"\nhello, } world\n\"\"\", lit = '''\nline1\nline2\n''', nested = { inner = \"\"\"\na\nb\n\"\"\" }, list = [\n  1, # \"\n  2,\n] }\n";
    let patched = patch_toml(&TomlPatchRequest {
        before: valid.to_owned(),
        remove_tables: vec![],
        upsert_tables: vec![],
        remove_keys: vec![],
        upsert_keys: vec![TomlKeyUpsert {
            table: vec![],
            key: "added".to_owned(),
            value: json!(1),
        }],
        keep_empty_tables: vec![],
        restore_absent_trailing_newline_fingerprint: None,
    })
    .unwrap();
    assert!(patched.text.starts_with(valid));
    assert!(patched.text.contains("added = 1\n"));

    for bad in [
        "x = {\n a = 1 }\n",
        "x = { a = 1,\n b = 2 }\n",
        "x = { a = 1\n}\n",
        "x = { a\n= 1 }\n",
        "x = { a =\n 1 }\n",
        "x = { a = 1 # comment\n}\n",
        "x = { text = \"\"\"\nhi\n\"\"\"\n}\n",
    ] {
        assert_eq!(
            patch_toml_noop(bad).unwrap_err().code,
            PatchErrorCode::InvalidSyntax,
            "expected InvalidSyntax for {bad:?}"
        );
    }
}

#[test]
fn toml_rejects_conflicting_dotted_paths_inside_inline_tables() {
    assert!(patch_toml_noop("x = { a.b = 1, a.c = 2, d.e.f = 3, d.e.g = 4 }\n").is_ok());

    for conflicting in [
        "x = { a = 1, a.b = 2 }\n",
        "x = { a.b = 2, a = 1 }\n",
        "x = { a = { c = 1 }, a.b = 2 }\n",
        "x = { a.b = 2, a = { c = 1 } }\n",
        "x = { a.b.c = 1, a.b = 2 }\n",
        "x = { a.b = { c = 1 }, a.b.d = 2 }\n",
    ] {
        assert_eq!(
            patch_toml_noop(conflicting).unwrap_err().code,
            PatchErrorCode::DuplicateKey,
            "expected DuplicateKey for {conflicting:?}"
        );
    }
}
