//! Provider capability inventory, capability-map validation, and fail-closed refusal.
//! Mirrors `src/providers/registry/load.ts` and `src/providers/registry/model-ids.ts`.

use std::collections::BTreeSet;
use std::fmt;

use ocx_wire::JsonDoc;

use crate::ordered_map::OrderedMap;

pub const SUPPORTED_ADAPTERS: &[&str] = &[
    "m365-copilot",
    "workbuddy-ai",
    "codebuddy",
    "command-code",
    "openai-chat",
    "ollama-native",
    "anthropic",
    "openai-responses",
    "google",
    "kiro",
    "azure",
    "azure-openai",
    "cursor",
    "cursor-acp",
    "devin",
    "zed",
    "mimo-free",
    "qoder",
    "agy-acp",
    "vibe-acp",
    "claude-cli",
    "step-cli",
    "dsh-account",
    "codex-app-server",
    "grok-acp",
];

pub const KNOWN_REGISTRY_FIELDS: &[&str] = &[
    "id",
    "label",
    "adapter",
    "baseUrl",
    "apiKeyTransport",
    "alias",
    "authKind",
    "credentialOnly",
    "codexAccountMode",
    "allowKeyAuthOverride",
    "allowPrivateNetworkByDefault",
    "keyOptional",
    "apiKeyValidation",
    "freeTier",
    "allowBaseUrlOverride",
    "preserveCustomDestination",
    "baseUrlChoices",
    "staticHeaders",
    "modelSuffixBracketStrip",
    "featured",
    "sponsor",
    "dashboardPreset",
    "deprecated",
    "note",
    "dashboardUrl",
    "defaultModel",
    "models",
    "liveModels",
    "modelWireDefaults",
    "fastWire",
    "modelResponsesUpstreamStreaming",
    "modelResponsesTerminalRepair",
    "responsesItemIdRepair",
    "responsesPath",
    "chatCompletionsPath",
    "destinationAliases",
    "statelessResponses",
    "requiresAdjacentResponsesToolResults",
    "requiresPairedResponsesToolResults",
    "annotateEmptyToolOutputs",
    "supportsServiceTier",
    "supportsOpenAiWebSearchToolFields",
    "minImageEdge",
    "reserveReasoningOutputHeadroom",
    "supportsResponsesCustomTools",
    "modelSupportsServiceTier",
    "keyAuthServiceTier",
    "fastTierDescription",
    "fastOptIn",
    "modelServiceTierCapabilityBaseUrlGuard",
    "preserveResponsesReasoningContent",
    "preserveResponsesInputItemIds",
    "preserveResponsesMessageMetadata",
    "dropResponsesReasoningItems",
    "modelSupportsReasoningSummaries",
    "modelSupportsVerbosity",
    "supportsVerbosity",
    "modelDiscovery",
    "contextWindow",
    "modelContextWindows",
    "modelDisplayNames",
    "modelInputModalities",
    "inputModalities",
    "modelCapabilities",
    "defaultMaxOutputTokens",
    "modelMaxOutputTokens",
    "reasoningEfforts",
    "modelReasoningEfforts",
    "modelDefaultReasoningEfforts",
    "reasoningEffortMap",
    "modelReasoningEffortMap",
    "directReasoningEffortModels",
    "reasoningWireFormat",
    "noVisionModels",
    "noReasoningModels",
    "noTemperatureModels",
    "noTopPModels",
    "noStopModels",
    "noPenaltyModels",
    "noJsonSchemaModels",
    "noStructuredOutputModels",
    "parallelToolCalls",
    "promptCacheKey",
    "chatServiceTier",
    "openaiChatEofTolerance",
    "foldDeveloperRoleToSystem",
    "singleLeadingSystemMessage",
    "messagePhaseInference",
    "autoToolChoiceOnlyModels",
    "preserveReasoningContentModels",
    "requiresReasoningPlaceholderModels",
    "showThinkingSummary",
    "reasoningSplitModels",
    "inlineThinkTagModels",
    "reasoningDetailsModels",
    "thinkingToggleModels",
    "thinkingBudgetModels",
    "escapeBuiltinToolNames",
    "oauthId",
    "oauthFamily",
    "virtualModels",
    "modelMaxInputTokens",
    "jawcodeBundle",
    "extraMetadataAliases",
    "metadataModelIdNormalize",
    "googleMode",
    "project",
    "location",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderCapabilityError {
    pub code: &'static str,
    pub provider_id: String,
    pub missing: String,
}

impl ProviderCapabilityError {
    pub fn new(provider_id: impl Into<String>, missing: impl Into<String>) -> Self {
        Self {
            code: "provider_capability_unsupported",
            provider_id: provider_id.into(),
            missing: missing.into(),
        }
    }
}

impl fmt::Display for ProviderCapabilityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}: {} requires a newer engine",
            self.code, self.provider_id
        )
    }
}

impl std::error::Error for ProviderCapabilityError {}

pub fn is_supported_adapter(adapter: &str) -> bool {
    SUPPORTED_ADAPTERS.contains(&adapter)
}

pub fn is_implemented_capability(capability: &str) -> bool {
    capability
        .strip_prefix("provider.")
        .is_some_and(|field| KNOWN_REGISTRY_FIELDS.contains(&field))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityMap {
    fields: OrderedMap<String>,
}

impl CapabilityMap {
    pub fn parse_str(input: &str) -> Result<Self, String> {
        let doc = JsonDoc::parse_str(input)
            .map_err(|err| format!("invalid capability-map JSON: {err}"))?;
        let obj = doc
            .root()
            .as_object()
            .ok_or_else(|| "capability-map root must be a JSON object".to_owned())?;
        let mut fields = OrderedMap::new();
        for (k, v) in obj.iter() {
            let key = k.to_string_lossy().into_owned();
            let val = v
                .as_str()
                .ok_or_else(|| format!("capability-map value for {key} must be a string"))?
                .to_owned();
            fields.insert(key, val);
        }
        Self::validate_against_engine(&fields)?;
        Ok(Self { fields })
    }

    fn validate_against_engine(fields: &OrderedMap<String>) -> Result<(), String> {
        let mut union = BTreeSet::new();
        for &f in KNOWN_REGISTRY_FIELDS {
            union.insert(f.to_owned());
        }
        for k in fields.keys() {
            union.insert(k.to_owned());
        }
        for field in union {
            let expected = format!("provider.{field}");
            if !KNOWN_REGISTRY_FIELDS.contains(&field.as_str())
                || fields.get(&field).map(String::as_str) != Some(expected.as_str())
            {
                return Err(format!("Invalid provider capability mapping for {field}"));
            }
        }
        Ok(())
    }

    pub fn capability_for_field(&self, field: &str) -> Option<&str> {
        self.fields.get(field).map(String::as_str)
    }
}

pub fn unsupported_capability(
    provider_id: &str,
    adapter: &str,
    credential_only: bool,
    destination_alias_adapters: &[&str],
    requires: &[String],
) -> Option<String> {
    let decision_service = adapter == "jev-decision" && provider_id == "jev" && credential_only;
    if !decision_service && !is_supported_adapter(adapter) {
        return Some(format!("adapter.{adapter}"));
    }
    for alias_adapter in destination_alias_adapters {
        if !is_supported_adapter(alias_adapter) {
            return Some(format!("adapter.{alias_adapter}"));
        }
    }
    requires
        .iter()
        .find(|cap| !is_implemented_capability(cap))
        .cloned()
}
