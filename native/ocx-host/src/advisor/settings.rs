//! Advisor settings, model matching, and request/message types.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::consult::AdvisorUsage;

pub const ADVISOR_CONTEXT_SHARING_CONSENT_VERSION: &str = "v1";
pub const MAX_ADVISOR_CONSULTATIONS_PER_REQUEST: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AdvisorPolicy {
    Manual,
    Preflight,
    Adaptive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AdvisorContextMode {
    Context,
    Full,
    QuestionOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdvisorEffort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
    Ultra,
}

impl AdvisorEffort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
            Self::Ultra => "ultra",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            "xhigh" => Some(Self::Xhigh),
            "max" => Some(Self::Max),
            "ultra" => Some(Self::Ultra),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdvisorTrigger {
    Manual,
    Preflight,
    RepairFailure,
}

impl AdvisorTrigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Preflight => "preflight",
            Self::RepairFailure => "repair_failure",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdvisorSettings {
    pub enabled: bool,
    pub model: String,
    pub fallback_model: String,
    pub effort: AdvisorEffort,
    pub policy: AdvisorPolicy,
    pub context_mode: AdvisorContextMode,
    pub timeout_ms: u64,
    pub max_consultations_per_task: u32,
    pub context_sharing_consent: Option<String>,
    pub auto_mount_mcp: bool,
}

impl Default for AdvisorSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            model: String::new(),
            fallback_model: String::new(),
            effort: AdvisorEffort::Max,
            policy: AdvisorPolicy::Manual,
            context_mode: AdvisorContextMode::Context,
            timeout_ms: 600_000,
            max_consultations_per_task: 3,
            context_sharing_consent: None,
            auto_mount_mcp: false,
        }
    }
}

/// Resolve raw JSON advisor config with conservative defaults (malformed -> disabled).
pub fn resolve_advisor_settings(raw: Option<&Value>) -> AdvisorSettings {
    let mut settings = AdvisorSettings::default();
    let Some(obj) = raw.and_then(Value::as_object) else {
        return settings;
    };
    if let Some(enabled) = obj.get("enabled").and_then(Value::as_bool) {
        settings.enabled = enabled;
    }
    if let Some(model) = obj.get("model").and_then(Value::as_str) {
        settings.model = model.trim().to_owned();
    }
    if let Some(fb) = obj.get("fallbackModel").and_then(Value::as_str) {
        settings.fallback_model = fb.trim().to_owned();
    }
    if let Some(effort) = obj
        .get("effort")
        .and_then(Value::as_str)
        .and_then(AdvisorEffort::parse)
    {
        settings.effort = effort;
    }
    if let Some(policy) = obj.get("policy").and_then(Value::as_str) {
        settings.policy = match policy {
            "manual" => AdvisorPolicy::Manual,
            "preflight" => AdvisorPolicy::Preflight,
            "adaptive" => AdvisorPolicy::Adaptive,
            _ => settings.policy,
        };
    }
    if let Some(mode) = obj.get("contextMode").and_then(Value::as_str) {
        settings.context_mode = match mode {
            "context" => AdvisorContextMode::Context,
            "full" => AdvisorContextMode::Full,
            "question-only" => AdvisorContextMode::QuestionOnly,
            _ => settings.context_mode,
        };
    }
    if let Some(timeout) = obj.get("timeoutMs").and_then(Value::as_f64)
        && timeout.is_finite()
        && timeout >= 1_000.0
    {
        settings.timeout_ms = (timeout.floor() as u64).min(1_800_000);
    }
    if let Some(max_c) = obj.get("maxConsultationsPerTask").and_then(Value::as_u64)
        && (1..=3).contains(&max_c)
    {
        settings.max_consultations_per_task = max_c as u32;
    }
    if obj
        .get("contextSharingConsent")
        .and_then(Value::as_str)
        .is_some_and(|v| v == ADVISOR_CONTEXT_SHARING_CONSENT_VERSION)
    {
        settings.context_sharing_consent = Some(ADVISOR_CONTEXT_SHARING_CONSENT_VERSION.to_owned());
    }
    if let Some(auto_mount) = obj.get("autoMountMcp").and_then(Value::as_bool) {
        settings.auto_mount_mcp = auto_mount;
    }
    settings
}

pub fn advisor_runnable(settings: &AdvisorSettings) -> bool {
    settings.enabled
        && !settings.model.trim().is_empty()
        && settings.context_sharing_consent.as_deref()
            == Some(ADVISOR_CONTEXT_SHARING_CONSENT_VERSION)
}

pub fn advisor_context_sharing_blocked(settings: &AdvisorSettings) -> bool {
    settings.enabled
        && !settings.model.trim().is_empty()
        && settings.context_sharing_consent.as_deref()
            != Some(ADVISOR_CONTEXT_SHARING_CONSENT_VERSION)
}

pub fn resolve_effective_advisor_model<'a>(
    settings: &'a AdvisorSettings,
    worker_provider: Option<&str>,
    worker_model: &str,
) -> Option<&'a str> {
    let primary = settings.model.trim();
    if primary.is_empty() {
        return None;
    }
    if !advisor_model_matches_worker(primary, worker_provider, worker_model) {
        return Some(primary);
    }
    let fallback = settings.fallback_model.trim();
    if !fallback.is_empty()
        && !advisor_model_matches_worker(fallback, worker_provider, worker_model)
    {
        return Some(fallback);
    }
    None
}

fn advisor_model_matches_worker(
    candidate: &str,
    worker_provider: Option<&str>,
    worker_model: &str,
) -> bool {
    let cand = candidate.trim();
    let wm = worker_model.trim();
    if cand.eq_ignore_ascii_case(wm) {
        return true;
    }
    if let Some(wp) = worker_provider
        && cand.eq_ignore_ascii_case(&format!("{wp}/{wm}"))
    {
        return true;
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdvisorRole {
    User,
    Assistant,
    Developer,
    ToolResult,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AdvisorContentPart {
    Text(String),
    Thinking(String),
    ToolCall {
        id: String,
        name: String,
        arguments: serde_json::Map<String, Value>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct AdvisorMessage {
    pub role: AdvisorRole,
    pub content: Vec<AdvisorContentPart>,
    pub tool_name: Option<String>,
    pub tool_call_id: Option<String>,
    pub is_error: bool,
    pub timestamp_ms: i64,
}

impl AdvisorMessage {
    pub fn text(role: AdvisorRole, text: impl Into<String>, timestamp_ms: i64) -> Self {
        Self {
            role,
            content: vec![AdvisorContentPart::Text(text.into())],
            tool_name: None,
            tool_call_id: None,
            is_error: false,
            timestamp_ms,
        }
    }

    pub fn text_content(&self) -> String {
        let mut out = String::new();
        for part in &self.content {
            if let AdvisorContentPart::Text(t) = part {
                out.push_str(t);
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdvisorToolDef {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AdvisorConversationIds {
    pub codex_own_thread_id: Option<String>,
    pub client_thread_id: Option<String>,
    pub cursor_conversation_id: Option<String>,
    pub cursor_client_thread_id: Option<String>,
    pub reasoning_replay_thread_id: Option<String>,
    pub advisor_session_identity: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AdvisorParsedRequest {
    pub messages: Vec<AdvisorMessage>,
    pub tools: Vec<AdvisorToolDef>,
    pub identities: AdvisorConversationIds,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdvisorBlockReason {
    Settings,
    Consent,
    Cooldown,
    Limit,
    Budget,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdvisorConsultOutcome {
    pub ok: bool,
    pub is_error: bool,
    pub cancelled: bool,
    pub blocked: Option<AdvisorBlockReason>,
    pub content: String,
    pub usage: Option<AdvisorUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdvisorActivity {
    pub trigger: AdvisorTrigger,
    pub worker_model: String,
    pub advisor_model: String,
    pub requested_effort: AdvisorEffort,
    pub status: &'static str,
    pub duration_ms: u64,
    pub block_reason: Option<AdvisorBlockReason>,
    pub started_at_ms: i64,
}
