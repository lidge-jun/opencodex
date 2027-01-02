#![forbid(unsafe_code)]

use std::io::{self, Read, Write};
use std::process::ExitCode;

use ocx_contracts::{
    AccountQuotaMode, AntigravityModelFamilyId, ApiErrorDetail, ApiErrorEnvelope,
    ClaudeExtraUsageStatus, CodexCredits, ComboEffort, ComboStrategy, EngineBlocker,
    EngineBlockerKind, EngineIdentity, EngineKind, EngineRouteUnportedDetail,
    EngineRouteUnportedEnvelope, EngineSelection, EngineSelectionResponse, HealthStatus,
    HealthzResponse, ManagementErrorEnvelope, PassiveKeyLimitDimension, PassiveKeyLimitWindow,
    QuotaBucket, QuotaCreditPair, QuotaDetail, QuotaGroup, QuotaSource, QuotaStatus,
    QuotaWindowKind, QuotaWindowScope, ReadyzResponse, ReadyzStatus, SystemHealthResponse,
    UnifiedAccountQuota, UnifiedAntigravityGroup, UnifiedPassiveKeyLimit, UnifiedPassiveKeyWindow,
    UnifiedProjectionAccountQuota, UnifiedProviderQuota, UnifiedQuotaCreditsUsd,
    UnifiedQuotaSnapshot, UnifiedQuotaWindow, UnifiedQuotaWindowKind, emit_bundle,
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
        "ComboStrategy" => roundtrip_type::<ComboStrategy>(input),
        "ComboEffort" => roundtrip_type::<ComboEffort>(input),
        "CodexCredits" => roundtrip_type::<CodexCredits>(input),
        "QuotaSource" => roundtrip_type::<QuotaSource>(input),
        "QuotaStatus" => roundtrip_type::<QuotaStatus>(input),
        "QuotaDetail" => roundtrip_type::<QuotaDetail>(input),
        "QuotaWindowKind" => roundtrip_type::<QuotaWindowKind>(input),
        "UnifiedQuotaWindowKind" => roundtrip_type::<UnifiedQuotaWindowKind>(input),
        "AntigravityModelFamilyId" => roundtrip_type::<AntigravityModelFamilyId>(input),
        "AccountQuotaMode" => roundtrip_type::<AccountQuotaMode>(input),
        "ClaudeExtraUsageStatus" => roundtrip_type::<ClaudeExtraUsageStatus>(input),
        "QuotaWindowScope" => roundtrip_type::<QuotaWindowScope>(input),
        "PassiveKeyLimitDimension" => roundtrip_type::<PassiveKeyLimitDimension>(input),
        "PassiveKeyLimitWindow" => roundtrip_type::<PassiveKeyLimitWindow>(input),
        "QuotaBucket" => roundtrip_type::<QuotaBucket>(input),
        "QuotaGroup" => roundtrip_type::<QuotaGroup>(input),
        "UnifiedAccountQuota" => roundtrip_type::<UnifiedAccountQuota>(input),
        "QuotaCreditPair" => roundtrip_type::<QuotaCreditPair>(input),
        "UnifiedQuotaCreditsUsd" => roundtrip_type::<UnifiedQuotaCreditsUsd>(input),
        "UnifiedQuotaWindow" => roundtrip_type::<UnifiedQuotaWindow>(input),
        "UnifiedAntigravityGroup" => roundtrip_type::<UnifiedAntigravityGroup>(input),
        "UnifiedPassiveKeyWindow" => roundtrip_type::<UnifiedPassiveKeyWindow>(input),
        "UnifiedPassiveKeyLimit" => roundtrip_type::<UnifiedPassiveKeyLimit>(input),
        "UnifiedProjectionAccountQuota" => roundtrip_type::<UnifiedProjectionAccountQuota>(input),
        "UnifiedProviderQuota" => roundtrip_type::<UnifiedProviderQuota>(input),
        "UnifiedQuotaSnapshot" => roundtrip_type::<UnifiedQuotaSnapshot>(input),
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
