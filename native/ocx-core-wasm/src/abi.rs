//! Versioned JSON-in / JSON-out ABI surface for `ocx-core-wasm`.
//!
//! All entrypoints take a JSON string and return a JSON [`AbiResponse`] envelope so
//! native tests, WASI `.wasm` execution, and TypeScript bridge fallbacks share one
//! exact wire contract without panicking on malformed inputs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::circuit_breaker::{
    CircuitBreakerConfig, CircuitBreakerSnapshot, CircuitOutcome, evaluate_admission,
    peek_availability, record_outcome,
};
use crate::client_link::parse_import_link;
use crate::client_patch::{
    DotenvPatchRequest, JsonPatchRequest, TomlPatchRequest, patch_dotenv_request,
    patch_jsonc_request, patch_toml_request,
};
use crate::client_project::{
    FenceRequest, McpClientId, SkillPathEntry, apply_prompt_fence, parse_canonical_mcp_server,
    parse_client_mcp_entry, parse_skill_frontmatter, project_mcp_server, validate_skill_paths,
};
use crate::cost::{
    SumProviderCostsRequest, SumProviderCostsResponse, UsageCostRequest, evaluate_usage_cost,
    provider_cost_total, sum_provider_costs,
};
use crate::input::{from_exact_json_value, from_javascript_value};
use crate::pool::{PoolSelectionRequest, fail_over_after_429, select_account};
use crate::protocol::{
    ProtocolDecodeSseRequest, ProtocolEvaluateTurnRequest, decode_sse_chunks,
    evaluate_turn_sequence, inspect_body_replay_veto,
};
use crate::quota::{QuotaSource, classify_usage_failure, parse_usage_output};

pub const ABI_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AbiError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AbiResponse<T> {
    pub ok: bool,
    pub abi_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<AbiError>,
}

impl<T: Serialize> AbiResponse<T> {
    fn success(data: T) -> String {
        encode_envelope(&Self {
            ok: true,
            abi_version: ABI_VERSION,
            data: Some(data),
            error: None,
        })
    }
}

fn error_json(code: impl Into<String>, message: impl Into<String>) -> String {
    let envelope: AbiResponse<Value> = AbiResponse {
        ok: false,
        abi_version: ABI_VERSION,
        data: None,
        error: Some(AbiError {
            code: code.into(),
            message: message.into(),
        }),
    };
    encode_envelope(&envelope)
}

fn encode_envelope<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| {
        format!(
            "{{\"ok\":false,\"abiVersion\":{ABI_VERSION},\"error\":{{\"code\":\"encode_error\",\"message\":\"failed to serialize response\"}}}}"
        )
    })
}

fn parse_input<T: for<'de> Deserialize<'de>>(input: &str) -> Result<T, String> {
    let value: Value = serde_json::from_str(input).map_err(|err| {
        format!(
            "invalid JSON input at line {} column {}",
            err.line(),
            err.column()
        )
    })?;
    from_javascript_value(value).map_err(|_| "JSON input has the wrong shape".to_string())
}

fn parse_exact_object_input<T: for<'de> Deserialize<'de>>(input: &str) -> Result<T, String> {
    let value: Value = serde_json::from_str(input).map_err(|err| {
        format!(
            "invalid JSON input at line {} column {}",
            err.line(),
            err.column()
        )
    })?;
    from_exact_json_value(value).map_err(|_| "JSON input has the wrong shape".to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DispatchEnvelope {
    op: String,
    payload: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ParseQuotaInput {
    stdout: String,
    source: QuotaSource,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClassifyFailureInput {
    stdout: String,
    stderr: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FailOver429Input {
    request: PoolSelectionRequest,
    failed_account_id: String,
    cooldown_until_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FailOver429Output {
    decision: crate::pool::PoolSelectionDecision,
    request: PoolSelectionRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CircuitAdmitInput {
    #[serde(default)]
    snapshot: CircuitBreakerSnapshot,
    #[serde(default)]
    config: CircuitBreakerConfig,
    now_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CircuitRecordInput {
    #[serde(default)]
    snapshot: CircuitBreakerSnapshot,
    #[serde(default)]
    config: CircuitBreakerConfig,
    outcome: CircuitOutcome,
    now_ms: u64,
    #[serde(default)]
    generation: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BodyVetoInput {
    payload: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectMcpInput {
    client: McpClientId,
    server_id: String,
    server: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ParseMcpInput {
    #[serde(default)]
    client: Option<McpClientId>,
    entry: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ParseFrontmatterInput {
    markdown: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ValidateSkillPathsInput {
    entries: Vec<SkillPathEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ParseLinkInput {
    uri: String,
}

/// Dispatch one versioned JSON command envelope `{"op": "...", "payload": ...}`.
pub fn dispatch_json(input: &str) -> String {
    let envelope: DispatchEnvelope = match parse_exact_object_input(input) {
        Ok(env) => env,
        Err(message) => return error_json("invalid_json", message),
    };
    let payload_str = match serde_json::to_string(&envelope.payload) {
        Ok(s) => s,
        Err(_) => return error_json("invalid_json", "payload could not be encoded"),
    };
    match envelope.op.as_str() {
        "parse_quota" => parse_quota_json(&payload_str),
        "classify_usage_failure" => classify_usage_failure_json(&payload_str),
        "select_account" => select_account_json(&payload_str),
        "fail_over_after_429" => fail_over_after_429_json(&payload_str),
        "circuit_admit" => circuit_breaker_admit_json(&payload_str),
        "circuit_peek" => circuit_breaker_peek_json(&payload_str),
        "circuit_record" => circuit_breaker_record_json(&payload_str),
        "protocol_decode_sse" => protocol_decode_sse_json(&payload_str),
        "protocol_inspect_body_veto" => protocol_inspect_body_veto_json(&payload_str),
        "protocol_evaluate_turn" => protocol_evaluate_turn_json(&payload_str),
        "client_patch_jsonc" => client_patch_jsonc_json(&payload_str),
        "client_patch_toml" => client_patch_toml_json(&payload_str),
        "client_patch_dotenv" => client_patch_dotenv_json(&payload_str),
        "client_project_mcp" => client_project_mcp_json(&payload_str),
        "client_parse_mcp" => client_parse_mcp_json(&payload_str),
        "client_parse_frontmatter" => client_parse_frontmatter_json(&payload_str),
        "client_validate_skill_paths" => client_validate_skill_paths_json(&payload_str),
        "client_fence_prompt" => client_fence_prompt_json(&payload_str),
        "client_parse_link" => client_parse_link_json(&payload_str),
        "calculate_usage_cost" => calculate_usage_cost_json(&payload_str),
        "sum_provider_costs" => sum_provider_costs_json(&payload_str),
        _ => error_json("unknown_op", "unsupported ABI operation"),
    }
}

pub fn parse_quota_json(input: &str) -> String {
    let req: ParseQuotaInput = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match parse_usage_output(&req.stdout, req.source) {
        Ok(groups) => AbiResponse::success(serde_json::json!({ "groups": groups })),
        Err(err) => {
            let code = serde_json::to_value(err)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "usage_parse_error".to_string());
            error_json(code, err.to_string())
        }
    }
}

pub fn classify_usage_failure_json(input: &str) -> String {
    let req: ClassifyFailureInput = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    let status = classify_usage_failure(&req.stdout, &req.stderr);
    AbiResponse::success(serde_json::json!({ "status": status }))
}

pub fn select_account_json(input: &str) -> String {
    let req: PoolSelectionRequest = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match select_account(&req) {
        Ok(decision) => AbiResponse::success(decision),
        Err(err) => {
            let code = serde_json::to_value(err)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "pool_request_error".to_string());
            error_json(code, err.to_string())
        }
    }
}

pub fn fail_over_after_429_json(input: &str) -> String {
    let mut req: FailOver429Input = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match fail_over_after_429(
        &mut req.request,
        &req.failed_account_id,
        req.cooldown_until_ms,
    ) {
        Ok(decision) => AbiResponse::success(FailOver429Output {
            decision,
            request: req.request,
        }),
        Err(err) => {
            let code = serde_json::to_value(err)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "pool_request_error".to_string());
            error_json(code, err.to_string())
        }
    }
}

pub fn circuit_breaker_peek_json(input: &str) -> String {
    let req: CircuitAdmitInput = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match peek_availability(&req.snapshot, &req.config, req.now_ms) {
        Ok(availability) => AbiResponse::success(availability),
        Err(err) => {
            let code = serde_json::to_value(err)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "circuit_breaker_error".to_string());
            error_json(code, err.to_string())
        }
    }
}

pub fn circuit_breaker_admit_json(input: &str) -> String {
    let req: CircuitAdmitInput = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match evaluate_admission(&req.snapshot, &req.config, req.now_ms) {
        Ok(decision) => AbiResponse::success(decision),
        Err(err) => {
            let code = serde_json::to_value(err)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "circuit_breaker_error".to_string());
            error_json(code, err.to_string())
        }
    }
}

pub fn circuit_breaker_record_json(input: &str) -> String {
    let req: CircuitRecordInput = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match record_outcome(
        &req.snapshot,
        &req.config,
        req.outcome,
        req.now_ms,
        req.generation,
    ) {
        Ok(result) => AbiResponse::success(result),
        Err(err) => {
            let code = serde_json::to_value(err)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "circuit_breaker_error".to_string());
            error_json(code, err.to_string())
        }
    }
}

pub fn protocol_decode_sse_json(input: &str) -> String {
    let req: ProtocolDecodeSseRequest = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match decode_sse_chunks(&req) {
        Ok(response) => AbiResponse::success(response),
        Err(err) => error_json("sse_decode_error", err.to_string()),
    }
}

pub fn protocol_inspect_body_veto_json(input: &str) -> String {
    let req: BodyVetoInput = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    AbiResponse::success(serde_json::json!({
        "veto": inspect_body_replay_veto(&req.payload),
    }))
}

pub fn protocol_evaluate_turn_json(input: &str) -> String {
    let req: ProtocolEvaluateTurnRequest = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    AbiResponse::success(evaluate_turn_sequence(&req))
}

pub fn client_patch_jsonc_json(input: &str) -> String {
    let req: JsonPatchRequest = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match patch_jsonc_request(&req) {
        Ok(result) => AbiResponse::success(result),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn client_patch_toml_json(input: &str) -> String {
    let req: TomlPatchRequest = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match patch_toml_request(&req) {
        Ok(result) => AbiResponse::success(result),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn client_patch_dotenv_json(input: &str) -> String {
    let req: DotenvPatchRequest = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match patch_dotenv_request(&req) {
        Ok(result) => AbiResponse::success(result),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn client_project_mcp_json(input: &str) -> String {
    let req: ProjectMcpInput = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    let canonical = match parse_canonical_mcp_server(&req.server) {
        Ok(server) => server,
        Err(err) => return error_json(err.code_str(), err.message),
    };
    match project_mcp_server(req.client, &req.server_id, &canonical) {
        Ok(projection) => AbiResponse::success(projection),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn client_parse_mcp_json(input: &str) -> String {
    let req: ParseMcpInput = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    let parsed = match req.client {
        Some(client) => parse_client_mcp_entry(client, &req.entry),
        None => parse_canonical_mcp_server(&req.entry),
    };
    match parsed {
        Ok(server) => AbiResponse::success(server),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn client_parse_frontmatter_json(input: &str) -> String {
    let req: ParseFrontmatterInput = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match parse_skill_frontmatter(&req.markdown) {
        Ok(fm) => AbiResponse::success(fm),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn client_validate_skill_paths_json(input: &str) -> String {
    let req: ValidateSkillPathsInput = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match validate_skill_paths(&req.entries) {
        Ok(()) => AbiResponse::success(serde_json::json!({ "valid": true })),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn client_fence_prompt_json(input: &str) -> String {
    let req: FenceRequest = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match apply_prompt_fence(&req) {
        Ok(result) => AbiResponse::success(result),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn client_parse_link_json(input: &str) -> String {
    let req: ParseLinkInput = match parse_exact_object_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    match parse_import_link(&req.uri) {
        Ok(envelope) => AbiResponse::success(envelope),
        Err(err) => error_json(err.code_str(), err.message),
    }
}

pub fn calculate_usage_cost_json(input: &str) -> String {
    let req: UsageCostRequest = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    AbiResponse::success(evaluate_usage_cost(&req))
}

pub fn sum_provider_costs_json(input: &str) -> String {
    let req: SumProviderCostsRequest = match parse_input(input) {
        Ok(req) => req,
        Err(message) => return error_json("invalid_json", message),
    };
    let cost = sum_provider_costs(&req.readings);
    let total = cost.as_ref().map(provider_cost_total);
    AbiResponse::success(SumProviderCostsResponse { cost, total })
}
