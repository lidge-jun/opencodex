//! Passive read-only `GET /api/feature-safety` matching
//! `src/features/kill-switches.ts` and `src/server/management/feature-safety-routes.ts`.

use std::collections::BTreeSet;
use std::path::Path;

use serde_json::{Value, json};

use crate::mgmt_routes::sanitize::{
    MAX_FEATURE_SAFETY_BYTES, PassiveFileRead, is_secret_free, printable_feature_id,
    read_bounded_home_file,
};

pub const FEATURE_SAFETY_FILE: &str = "feature-safety.json";
pub const DISABLE_FEATURES_ENV: &str = "OCX_DISABLE_FEATURES";

pub struct FeatureKillSwitchDef {
    pub id: &'static str,
    pub summary: &'static str,
    pub when_disabled: &'static str,
    pub takes_effect: &'static str,
}

pub const FEATURE_KILL_SWITCHES: [FeatureKillSwitchDef; 8] = [
    FeatureKillSwitchDef {
        id: "parked-mcp",
        summary: "Keeps the tool calls of an ACP agent open across client requests",
        when_disabled: "ACP agents use the capture MCP server",
        takes_effect: "next-turn",
    },
    FeatureKillSwitchDef {
        id: "acp-pool",
        summary: "Chooses and switches accounts of an ACP provider automatically",
        when_disabled: "Turns run on the selected account and never switch",
        takes_effect: "next-turn",
    },
    FeatureKillSwitchDef {
        id: "wasm-core",
        summary: "Runs shared decisions in the WebAssembly core",
        when_disabled: "The TypeScript implementation runs instead",
        takes_effect: "restart",
    },
    FeatureKillSwitchDef {
        id: "codex-app-server",
        summary: "Codex (App Server) provider",
        when_disabled: "The provider is unavailable and no other provider takes over its turns",
        takes_effect: "next-turn",
    },
    FeatureKillSwitchDef {
        id: "claude-cli-sdk",
        summary: "Claude Code CLI provider",
        when_disabled: "The provider is unavailable and no other provider takes over its turns",
        takes_effect: "next-turn",
    },
    FeatureKillSwitchDef {
        id: "grok-acp",
        summary: "Grok Build (ACP) provider",
        when_disabled: "The provider is unavailable and no other provider takes over its turns",
        takes_effect: "next-turn",
    },
    FeatureKillSwitchDef {
        id: "link-ws",
        summary: "Responses WebSocket over a Remote Link",
        when_disabled: "Codex uses HTTP over the link",
        takes_effect: "next-reconnect",
    },
    FeatureKillSwitchDef {
        id: "client-writers",
        summary: "Writes OpenCodex settings into the config files of other apps",
        when_disabled: "New writes are refused. Disconnect, restore and uninstall still work",
        takes_effect: "immediate",
    },
];

pub fn is_feature_id(value: &str) -> bool {
    FEATURE_KILL_SWITCHES.iter().any(|f| f.id == value)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeatureSafetyFileState {
    pub status: &'static str,
    pub disabled: BTreeSet<String>,
    pub unknown: Vec<String>,
}

fn split_entries<'a>(
    entries: impl IntoIterator<Item = &'a str>,
) -> (BTreeSet<String>, Vec<String>) {
    let mut disabled = BTreeSet::new();
    let mut unknown = Vec::new();
    let mut seen_unknown = BTreeSet::new();
    for raw in entries {
        let trimmed = raw.trim();
        let lower = trimmed.to_ascii_lowercase();
        if is_feature_id(&lower) {
            disabled.insert(lower);
        } else if !trimmed.is_empty() && seen_unknown.insert(trimmed.to_owned()) {
            unknown.push(trimmed.to_owned());
        }
    }
    (disabled, unknown)
}

/// Parse `feature-safety.json` matching TS `parseFeatureSafetyFile`:
/// valid `{ "disabled": ["..."] }` -> `ok`; broken JSON still recovers any known
/// feature tokens (including JSON unicode escapes) under `invalid`.
pub fn parse_feature_safety_file(text: &str) -> FeatureSafetyFileState {
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text)
        && let Some(Value::Array(items)) = map.get("disabled")
        && items.iter().all(Value::is_string)
    {
        let (disabled, unknown) = split_entries(items.iter().filter_map(Value::as_str));
        return FeatureSafetyFileState {
            status: "ok",
            disabled,
            unknown,
        };
    }

    let mut disabled = BTreeSet::new();
    for token in extract_word_tokens(text) {
        let lower = token.to_ascii_lowercase();
        if is_feature_id(&lower) {
            disabled.insert(lower);
        }
    }
    recover_escaped_quoted_ids(text, &mut disabled);

    FeatureSafetyFileState {
        status: "invalid",
        disabled,
        unknown: Vec::new(),
    }
}

fn extract_word_tokens(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut start: Option<usize> = None;
    for (i, &b) in bytes.iter().enumerate() {
        let word_char = b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
        match (start, word_char) {
            (None, true) => start = Some(i),
            (Some(s), false) => {
                out.push(&text[s..i]);
                start = None;
            }
            _ => {}
        }
    }
    if let Some(s) = start {
        out.push(&text[s..]);
    }
    out
}

fn recover_escaped_quoted_ids(text: &str, disabled: &mut BTreeSet<String>) {
    let bytes = text.as_bytes();
    let mut quotes = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i = (i + 2).min(bytes.len());
            continue;
        }
        if bytes[i] == b'"' {
            quotes.push(i);
        }
        i += 1;
    }
    for pair in quotes.windows(2) {
        let slice = &text[pair[0]..=pair[1]];
        if !slice.contains("\\u") {
            continue;
        }
        if let Ok(decoded) = serde_json::from_str::<String>(slice) {
            let lower = decoded.trim().to_ascii_lowercase();
            if is_feature_id(&lower) {
                disabled.insert(lower);
            }
        }
    }
}

pub fn read_feature_safety_file(home_dir: &Path) -> FeatureSafetyFileState {
    match read_bounded_home_file(home_dir, &[FEATURE_SAFETY_FILE], MAX_FEATURE_SAFETY_BYTES) {
        PassiveFileRead::Missing => FeatureSafetyFileState {
            status: "missing",
            disabled: BTreeSet::new(),
            unknown: Vec::new(),
        },
        PassiveFileRead::Ok(text) => parse_feature_safety_file(&text),
        PassiveFileRead::Unreadable => FeatureSafetyFileState {
            status: "unreadable",
            disabled: BTreeSet::new(),
            unknown: Vec::new(),
        },
    }
}

pub fn parse_disable_features_env(raw: Option<&str>) -> (BTreeSet<String>, Vec<String>) {
    let Some(raw) = raw else {
        return (BTreeSet::new(), Vec::new());
    };
    split_entries(raw.split(|c: char| c.is_ascii_whitespace() || c == ','))
}

pub fn feature_safety_status_json(home_dir: &Path, raw_env: Option<&str>) -> Value {
    let file = read_feature_safety_file(home_dir);
    let (env_disabled, env_unknown) = parse_disable_features_env(raw_env);
    let features: Vec<Value> = FEATURE_KILL_SWITCHES
        .iter()
        .map(|def| {
            let mut disabled_by = Vec::new();
            if env_disabled.contains(def.id) {
                disabled_by.push("env");
            }
            if file.disabled.contains(def.id) {
                disabled_by.push("file");
            }
            let disabled = !disabled_by.is_empty();
            json!({
                "id": def.id,
                "disabled": disabled,
                "disabledBy": disabled_by,
                "restartRequired": false,
                "summary": def.summary,
                "whenDisabled": def.when_disabled,
                "takesEffect": def.takes_effect,
            })
        })
        .collect();
    let sanitize_unknown = |u: &str| {
        if is_secret_free(u) {
            printable_feature_id(u)
        } else {
            "unknown".to_owned()
        }
    };
    let file_unknown: Vec<String> = file.unknown.iter().map(|u| sanitize_unknown(u)).collect();
    let env_unknown: Vec<String> = env_unknown.iter().map(|u| sanitize_unknown(u)).collect();
    json!({
        "file": {
            "status": file.status,
            "unknown": file_unknown,
        },
        "env": {
            "variable": DISABLE_FEATURES_ENV,
            "unknown": env_unknown,
        },
        "features": features,
    })
}

#[cfg(test)]
mod tests {
    use super::{feature_safety_status_json, parse_feature_safety_file};

    #[test]
    fn parses_valid_and_malformed_feature_safety_files() {
        let ok = parse_feature_safety_file(r#"{"disabled":["wasm-core","future-flag"]}"#);
        assert_eq!(ok.status, "ok");
        assert!(ok.disabled.contains("wasm-core"));
        assert_eq!(ok.unknown, vec!["future-flag"]);

        let broken =
            parse_feature_safety_file(r#"{"disabled": ["client-writers", "\u006cink-ws",]}"#);
        assert_eq!(broken.status, "invalid");
        assert!(broken.disabled.contains("client-writers"));
        assert!(broken.disabled.contains("link-ws"));
    }

    #[test]
    fn missing_file_reports_all_eight_features_enabled_by_default() {
        let dir = std::env::temp_dir().join("ocx-nonexistent-fs-test-dir-000");
        let v = feature_safety_status_json(&dir, Some("acp-pool, weird/name"));
        assert_eq!(v["file"]["status"], "missing");
        assert_eq!(v["env"]["variable"], "OCX_DISABLE_FEATURES");
        assert_eq!(v["env"]["unknown"], serde_json::json!(["weird?name"]));
        let features = v["features"].as_array().unwrap();
        assert_eq!(features.len(), 8);
        let acp = features.iter().find(|f| f["id"] == "acp-pool").unwrap();
        assert_eq!(acp["disabled"], true);
        assert_eq!(acp["disabledBy"], serde_json::json!(["env"]));
    }
}
