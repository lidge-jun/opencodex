//! Differential parity driver for Bun TypeScript vs Rust `ocx-providers` comparison.
//!
//! Reads line-delimited commands from stdin:
//!   `RESOLVE_POLICY\t<input_json>`
//!   `SANITIZE_TOOLS\t<provider_json>\t<model_id>\t<body_json>`
//!   `OPENCODE_GO_SESSION\t<session_lane>\t<wire_protocol>`
//!   `DESTINATION_MATCH\t<provider_json>`
//!   `REGISTRY_SHA256`
//! Emits one result line per command:
//!   `OK\t<json_or_text>` or `ERR\t<error_message>`
#![forbid(unsafe_code)]

use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use ocx_providers::quirks::schema::sanitize_chat_tools_in_doc;
use ocx_providers::transport::opencode_go::derive_opencode_go_session_id;
use ocx_providers::{
    InboundWire, ModelCapabilities, ProviderAuthKind, ProviderCatalog, ProviderConfig,
    ResolveModelPolicyInput, StaticPolicySource, resolve_model_policy,
};
use ocx_wire::{JsonDoc, JsonValue};

fn load_catalog() -> Result<ProviderCatalog, String> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../data/providers");
    let reg = fs::read_to_string(dir.join("registry.v1.json"))
        .map_err(|e| format!("read registry.v1.json: {e}"))?;
    let cap = fs::read_to_string(dir.join("capability-map.json"))
        .map_err(|e| format!("read capability-map.json: {e}"))?;
    let eng = fs::read_to_string(dir.join("engine-state.v1.json"))
        .map_err(|e| format!("read engine-state.v1.json: {e}"))?;
    ProviderCatalog::load(&reg, &cap, Some(&eng))
}

fn main() -> ExitCode {
    let catalog = match load_catalog() {
        Ok(c) => c,
        Err(err) => {
            let _ = writeln!(io::stderr(), "failed to load catalog: {err}");
            return ExitCode::FAILURE;
        }
    };

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            return ExitCode::FAILURE;
        };
        if line.is_empty() {
            continue;
        }
        let response = handle_command(&catalog, &line);
        if writeln!(out, "{response}").is_err() {
            return ExitCode::FAILURE;
        }
    }
    if out.flush().is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn handle_command(catalog: &ProviderCatalog, line: &str) -> String {
    let mut parts = line.split('\t');
    let Some(cmd) = parts.next() else {
        return "ERR\tempty command".to_owned();
    };
    match cmd {
        "REGISTRY_SHA256" => format!("OK\t{}", catalog.registry_sha256),
        "OPENCODE_GO_SESSION" => {
            let (Some(lane), Some(wire)) = (parts.next(), parts.next()) else {
                return "ERR\tmissing arguments".to_owned();
            };
            format!("OK\t{}", derive_opencode_go_session_id(lane, wire))
        }
        "DESTINATION_MATCH" => {
            let Some(raw) = parts.next() else {
                return "ERR\tmissing provider json".to_owned();
            };
            match parse_provider(raw) {
                Ok(cfg) => {
                    let id = catalog
                        .registry_entry_for_provider_destination(&cfg)
                        .map(|e| e.id.as_str())
                        .unwrap_or("");
                    format!("OK\t{id}")
                }
                Err(err) => format!("ERR\t{err}"),
            }
        }
        "SANITIZE_TOOLS" => {
            let (Some(prov_raw), Some(model_id), Some(body_raw)) =
                (parts.next(), parts.next(), parts.next())
            else {
                return "ERR\tmissing arguments".to_owned();
            };
            match (parse_provider(prov_raw), JsonDoc::parse_str(body_raw)) {
                (Ok(cfg), Ok(mut body)) => {
                    sanitize_chat_tools_in_doc(&mut body, &cfg, model_id);
                    format!("OK\t{}", body.to_json_string())
                }
                (Err(err), _) => format!("ERR\t{err}"),
                (_, Err(err)) => format!("ERR\t{err}"),
            }
        }
        "RESOLVE_POLICY" => {
            let Some(raw) = parts.next() else {
                return "ERR\tmissing input json".to_owned();
            };
            match handle_resolve_policy(catalog, raw) {
                Ok(json) => format!("OK\t{json}"),
                Err(err) => format!("ERR\t{err}"),
            }
        }
        other => format!("ERR\tunknown command: {other}"),
    }
}

fn parse_provider(raw: &str) -> Result<ProviderConfig, String> {
    let doc = JsonDoc::parse_str(raw).map_err(|e| e.to_string())?;
    let obj = doc
        .root()
        .as_object()
        .ok_or_else(|| "provider must be an object".to_owned())?;
    ProviderConfig::from_json_object(obj)
}

fn handle_resolve_policy(catalog: &ProviderCatalog, raw: &str) -> Result<String, String> {
    let doc = JsonDoc::parse_str(raw).map_err(|e| e.to_string())?;
    let root = doc
        .root()
        .as_object()
        .ok_or_else(|| "input must be an object".to_owned())?;
    let provider_name = root
        .get("providerName")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "missing providerName".to_owned())?;
    let model_id = root
        .get("modelId")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "missing modelId".to_owned())?;
    let provider_obj = root
        .get("provider")
        .and_then(JsonValue::as_object)
        .ok_or_else(|| "missing provider object".to_owned())?;
    let provider = ProviderConfig::from_json_object(provider_obj)?;
    let transport_matched_registry = root
        .get("transportMatchedRegistry")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let registry_entry = root
        .get("registryEntryId")
        .and_then(JsonValue::as_str)
        .and_then(|id| catalog.get_entry(id));
    let inbound_wire = root
        .get("inboundWire")
        .and_then(JsonValue::as_str)
        .and_then(InboundWire::parse);
    let model_caps = root
        .get("modelCapabilities")
        .and_then(JsonValue::as_object)
        .map(ModelCapabilities::from_json_object);
    let effective_auth = root
        .get("effectiveAuth")
        .and_then(JsonValue::as_object)
        .and_then(|o| o.get("authMode"))
        .and_then(JsonValue::as_str)
        .and_then(ProviderAuthKind::parse);
    let effective_alias = root.get("effectiveAlias").map(|v| v.as_str());
    let effective_alias_source = root
        .get("effectiveAliasSource")
        .and_then(JsonValue::as_str)
        .and_then(StaticPolicySource::parse);

    let resolved = resolve_model_policy(&ResolveModelPolicyInput {
        provider_name,
        model_id,
        provider: &provider,
        registry_entry,
        transport_matched_registry,
        inbound_wire,
        model_capabilities: model_caps.as_ref(),
        effective_auth,
        effective_alias,
        effective_alias_source,
    })?;

    Ok(resolved.to_json_doc().to_json_string())
}
