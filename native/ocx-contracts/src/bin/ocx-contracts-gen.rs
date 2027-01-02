#![forbid(unsafe_code)]

use std::io::{self, Read, Write};
use std::process::ExitCode;

use ocx_contracts::{
    ApiErrorDetail, ApiErrorEnvelope, EngineBlocker, EngineBlockerKind, EngineIdentity, EngineKind,
    EngineRouteUnportedDetail, EngineRouteUnportedEnvelope, EngineSelection,
    EngineSelectionResponse, HealthStatus, HealthzResponse, ManagementErrorEnvelope,
    ReadyzResponse, ReadyzStatus, SystemHealthResponse, emit_bundle,
};
use serde::Serialize;
use serde::de::DeserializeOwned;

fn roundtrip_type<T: DeserializeOwned + Serialize>(input: &str) -> Result<String, String> {
    let value: T =
        serde_json::from_str(input).map_err(|err| format!("deserialize failed: {err}"))?;
    serde_json::to_string(&value).map_err(|err| format!("serialize failed: {err}"))
}

fn dispatch_roundtrip(contract_name: &str, input: &str) -> Result<String, String> {
    match contract_name {
        "ApiErrorDetail" => roundtrip_type::<ApiErrorDetail>(input),
        "ApiErrorEnvelope" => roundtrip_type::<ApiErrorEnvelope>(input),
        "ManagementErrorEnvelope" => roundtrip_type::<ManagementErrorEnvelope>(input),
        "EngineRouteUnportedDetail" => roundtrip_type::<EngineRouteUnportedDetail>(input),
        "EngineRouteUnportedEnvelope" => roundtrip_type::<EngineRouteUnportedEnvelope>(input),
        "EngineKind" => roundtrip_type::<EngineKind>(input),
        "EngineBlockerKind" => roundtrip_type::<EngineBlockerKind>(input),
        "EngineBlocker" => roundtrip_type::<EngineBlocker>(input),
        "EngineIdentity" => roundtrip_type::<EngineIdentity>(input),
        "EngineSelection" => roundtrip_type::<EngineSelection>(input),
        "EngineSelectionResponse" => roundtrip_type::<EngineSelectionResponse>(input),
        "HealthStatus" => roundtrip_type::<HealthStatus>(input),
        "ReadyzStatus" => roundtrip_type::<ReadyzStatus>(input),
        "HealthzResponse" => roundtrip_type::<HealthzResponse>(input),
        "ReadyzResponse" => roundtrip_type::<ReadyzResponse>(input),
        "SystemHealthResponse" => roundtrip_type::<SystemHealthResponse>(input),
        other => Err(format!("unknown contract type: {other}")),
    }
}

fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [cmd] if cmd == "emit-json" => {
            let bundle = emit_bundle()?;
            let serialized =
                serde_json::to_string(&bundle).map_err(|err| format!("encode failed: {err}"))?;
            io::stdout()
                .write_all(serialized.as_bytes())
                .map_err(|err| format!("stdout write failed: {err}"))?;
            Ok(())
        }
        [cmd, contract_name] if cmd == "roundtrip" => {
            let mut input = String::new();
            io::stdin()
                .read_to_string(&mut input)
                .map_err(|err| format!("stdin read failed: {err}"))?;
            let output = dispatch_roundtrip(contract_name, &input)?;
            io::stdout()
                .write_all(output.as_bytes())
                .map_err(|err| format!("stdout write failed: {err}"))?;
            Ok(())
        }
        _ => Err("usage: ocx-contracts-gen <emit-json | roundtrip <ContractType>>".to_owned()),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            let _ = writeln!(io::stderr(), "{message}");
            ExitCode::FAILURE
        }
    }
}
