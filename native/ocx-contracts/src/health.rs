use serde::{Deserialize, Serialize};

use crate::deserialize_nullable_string;
use crate::engine::EngineSelection;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    Ok,
    RestartRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadyzStatus {
    Ready,
    Pending,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthzResponse {
    pub status: HealthStatus,
    pub service: String,
    pub version: String,
    pub uptime: f64,
    pub pid: u32,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(deserialize_with = "deserialize_nullable_string")]
    pub build_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_sha_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_schema: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyzResponse {
    pub service: String,
    pub version: String,
    pub uptime: f64,
    pub pid: u32,
    pub port: u16,
    pub status: ReadyzStatus,
    pub protocol: u32,
    pub minimum_client_protocol: u32,
    #[serde(deserialize_with = "deserialize_nullable_string")]
    pub management_url: Option<String>,
    pub features: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemHealthResponse {
    pub status: HealthStatus,
    pub service: String,
    pub version: String,
    pub uptime: f64,
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine_selection: Option<EngineSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine_selection_unavailable: Option<bool>,
}
