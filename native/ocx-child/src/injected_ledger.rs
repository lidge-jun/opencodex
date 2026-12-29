//! What the Child wrote into config.toml, as the journal records it.

use serde::{Deserialize, Serialize};

use crate::persisted::UnknownFields;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenSubagentDefaults {
    pub default_subagent_model: String,
    pub default_subagent_reasoning_effort: Option<String>,
    #[serde(flatten)]
    pub unknown: UnknownFields,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildInjectedLedger {
    pub openai_base_url: Option<String>,
    pub experimental_realtime_ws_base_url: Option<String>,
    pub model_catalog_json: Option<String>,
    pub injected_web_search: Option<String>,
    pub replaced_user_web_search_line: Option<String>,
    pub wrote_fast_mode: Option<bool>,
    #[serde(default)]
    pub prior_user_fast_mode_line: Option<String>,
    pub wrote_multi_agent_v2: Option<bool>,
    #[serde(default)]
    pub prior_user_multi_agent_v2_line: Option<String>,
    pub wrote_subagent_defaults: Option<WrittenSubagentDefaults>,
    #[serde(flatten)]
    pub unknown: UnknownFields,
}
