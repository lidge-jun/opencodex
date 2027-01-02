use std::collections::BTreeSet;
use std::fmt;

pub const FIRST_PARTY_ANTHROPIC_HOST: &str = "api.anthropic.com";
pub const COMMAND_CODE_API_HOST: &str = "api.commandcode.ai";
const ENCODED_DECISION_MODEL_ID_FRAGMENT: &str = "typesafe-jev";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Wire {
    Responses,
    Chat,
    Messages,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum InboundWireSpelling {
    Responses,
    Chat,
    Anthropic,
}

impl Wire {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::Chat => "chat",
            Self::Messages => "messages",
        }
    }

    pub fn inbound_spelling(self) -> InboundWireSpelling {
        match self {
            Self::Responses => InboundWireSpelling::Responses,
            Self::Chat => InboundWireSpelling::Chat,
            Self::Messages => InboundWireSpelling::Anthropic,
        }
    }

    pub fn as_upstream(self) -> UpstreamWire {
        match self {
            Self::Responses => UpstreamWire::Responses,
            Self::Chat => UpstreamWire::Chat,
            Self::Messages => UpstreamWire::Messages,
        }
    }

    pub fn as_hop(self) -> ProtocolHop {
        match self {
            Self::Responses => ProtocolHop::Responses,
            Self::Chat => ProtocolHop::Chat,
            Self::Messages => ProtocolHop::Messages,
        }
    }
}

impl fmt::Display for Wire {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum UpstreamWire {
    Responses,
    Chat,
    Messages,
    Other,
}

impl UpstreamWire {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::Chat => "chat",
            Self::Messages => "messages",
            Self::Other => "other",
        }
    }

    pub fn as_hop(self) -> ProtocolHop {
        match self {
            Self::Responses => ProtocolHop::Responses,
            Self::Chat => ProtocolHop::Chat,
            Self::Messages => ProtocolHop::Messages,
            Self::Other => ProtocolHop::Other,
        }
    }
}

impl fmt::Display for UpstreamWire {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

pub fn upstream_wire_for_adapter(adapter: &str) -> UpstreamWire {
    match adapter {
        "openai-responses" => UpstreamWire::Responses,
        "openai-chat" => UpstreamWire::Chat,
        "anthropic" => UpstreamWire::Messages,
        _ => UpstreamWire::Other,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProtocolHop {
    Responses,
    Chat,
    Messages,
    Other,
    Ir,
    ResponsesInternal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DeliveryMode {
    Native,
    Translated,
    LegacyBridge,
    Blocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Fidelity {
    Preserved,
    Degraded,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FeatureDisposition {
    Passthrough,
    Translated,
    Degraded,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ProtocolFeature {
    RequestTools,
    RequestHostedTools,
    RequestImages,
    RequestDocuments,
    RequestMultipleChoices,
    RequestLogprobs,
    RequestLogitBias,
    RequestSeed,
    RequestAudio,
    RequestPrediction,
    RequestResponseFormat,
    RequestReasoning,
    RequestThinkingBudget,
    RequestTopK,
    RequestCacheControl,
    RequestPreviousResponseId,
    RequestStore,
    RequestBackground,
    RequestCompaction,
}

impl ProtocolFeature {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RequestTools => "request.tools",
            Self::RequestHostedTools => "request.hosted_tools",
            Self::RequestImages => "request.images",
            Self::RequestDocuments => "request.documents",
            Self::RequestMultipleChoices => "request.multiple_choices",
            Self::RequestLogprobs => "request.logprobs",
            Self::RequestLogitBias => "request.logit_bias",
            Self::RequestSeed => "request.seed",
            Self::RequestAudio => "request.audio",
            Self::RequestPrediction => "request.prediction",
            Self::RequestResponseFormat => "request.response_format",
            Self::RequestReasoning => "request.reasoning",
            Self::RequestThinkingBudget => "request.thinking_budget",
            Self::RequestTopK => "request.top_k",
            Self::RequestCacheControl => "request.cache_control",
            Self::RequestPreviousResponseId => "request.previous_response_id",
            Self::RequestStore => "request.store",
            Self::RequestBackground => "request.background",
            Self::RequestCompaction => "request.compaction",
        }
    }

    pub fn supported_on_inbound(self, inbound: Wire) -> bool {
        match self {
            Self::RequestTools
            | Self::RequestImages
            | Self::RequestDocuments
            | Self::RequestReasoning => true,
            Self::RequestHostedTools
            | Self::RequestPreviousResponseId
            | Self::RequestStore
            | Self::RequestBackground
            | Self::RequestCompaction => inbound == Wire::Responses,
            Self::RequestMultipleChoices
            | Self::RequestLogitBias
            | Self::RequestSeed
            | Self::RequestAudio
            | Self::RequestPrediction => inbound == Wire::Chat,
            Self::RequestLogprobs | Self::RequestResponseFormat => {
                matches!(inbound, Wire::Responses | Wire::Chat)
            }
            Self::RequestThinkingBudget | Self::RequestTopK | Self::RequestCacheControl => {
                inbound == Wire::Messages
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProtocolReasonCode {
    SameWireNative,
    CrossWireCodec,
    CrossWireIr,
    ComboOrPolicyRoute,
    ResponsesOnlyFeature,
    HostedTool,
    VisionPreprocessing,
    ToolResultImage,
    AuthModeNotNative,
    EffortRow,
    FastRow,
    CallerCredentialRequired,
    NotMigrated,
    SurfaceDisabled,
    FeatureUnrepresentable,
    CompatibilityReject,
    UnknownModel,
    UpstreamOther,
    RolloutDisabled,
    BridgeOnlyPolicy,
    OAuthAccountPool,
    AnthropicBetaDropped,
    OpaqueStateStripped,
    AdvisorToolShadowedByProxyAdvisor,
    AdvisorToolOutsideModelScope,
    AdvisorToolWithheldBySpendPolicy,
    AutoModeReviewUnavailable,
    ForcedToolChoice,
    ForcedToolChoiceAutoBySetting,
    ForcedToolChoiceAutoForOpenCode1,
}

impl ProtocolReasonCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SameWireNative => "same-wire-native",
            Self::CrossWireCodec => "cross-wire-codec",
            Self::CrossWireIr => "cross-wire-ir",
            Self::ComboOrPolicyRoute => "combo-or-policy-route",
            Self::ResponsesOnlyFeature => "responses-only-feature",
            Self::HostedTool => "hosted-tool",
            Self::VisionPreprocessing => "vision-preprocessing",
            Self::ToolResultImage => "tool-result-image",
            Self::AuthModeNotNative => "auth-mode-not-native",
            Self::EffortRow => "effort-row",
            Self::FastRow => "fast-row",
            Self::CallerCredentialRequired => "caller-credential-required",
            Self::NotMigrated => "not-migrated",
            Self::SurfaceDisabled => "surface-disabled",
            Self::FeatureUnrepresentable => "feature-unrepresentable",
            Self::CompatibilityReject => "compatibility-reject",
            Self::UnknownModel => "unknown-model",
            Self::UpstreamOther => "upstream-other",
            Self::RolloutDisabled => "rollout-disabled",
            Self::BridgeOnlyPolicy => "bridge-only-policy",
            Self::OAuthAccountPool => "oauth-account-pool",
            Self::AnthropicBetaDropped => "anthropic-beta-dropped",
            Self::OpaqueStateStripped => "opaque-state-stripped",
            Self::AdvisorToolShadowedByProxyAdvisor => "advisor-tool-shadowed-by-proxy-advisor",
            Self::AdvisorToolOutsideModelScope => "advisor-tool-outside-model-scope",
            Self::AdvisorToolWithheldBySpendPolicy => "advisor-tool-withheld-by-spend-policy",
            Self::AutoModeReviewUnavailable => "auto-mode-review-unavailable",
            Self::ForcedToolChoice => "forced-tool-choice",
            Self::ForcedToolChoiceAutoBySetting => "forced-tool-choice-auto-by-setting",
            Self::ForcedToolChoiceAutoForOpenCode1 => "forced-tool-choice-auto-for-opencode-1",
        }
    }
}

impl fmt::Display for ProtocolReasonCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FeatureEffect {
    pub feature: ProtocolFeature,
    pub disposition: FeatureDisposition,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LossReport {
    pub effects: Vec<FeatureEffect>,
    pub unknown_features: Vec<ProtocolFeature>,
    pub unrepresentable_features: Vec<ProtocolFeature>,
    pub fidelity: Fidelity,
    pub opaque_state_stripped: bool,
    pub reason_codes: Vec<ProtocolReasonCode>,
}

impl LossReport {
    pub fn preserved(reason_codes: Vec<ProtocolReasonCode>) -> Self {
        Self {
            effects: Vec::new(),
            unknown_features: Vec::new(),
            unrepresentable_features: Vec::new(),
            fidelity: Fidelity::Preserved,
            opaque_state_stripped: false,
            reason_codes,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum AuthMode {
    #[default]
    Key,
    OAuth,
    Forward,
    Local,
    Unknown,
}

impl AuthMode {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw {
            None | Some("key") => Self::Key,
            Some("oauth") => Self::OAuth,
            Some("forward") => Self::Forward,
            Some("local") => Self::Local,
            Some(_) => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AnthropicInstance {
    Primary,
    Secondary,
}

impl AnthropicInstance {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "anthropic",
            Self::Secondary => "anthropic2",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialDomain {
    pub host: String,
    pub auth_class: AuthMode,
    pub first_party_anthropic: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DestinationFacts {
    pub provider_name: String,
    pub model_id: String,
    pub adapter: String,
    pub upstream_wire: UpstreamWire,
    pub auth_mode: AuthMode,
    pub base_url: String,
    pub first_party_anthropic: bool,
    pub google_chat_destination: bool,
    pub command_code_decision_route: bool,
    pub declared_embedding_model: bool,
    pub anthropic_instance: Option<AnthropicInstance>,
    pub credential_domain: Option<CredentialDomain>,
}

impl DestinationFacts {
    pub fn new(
        provider_name: impl Into<String>,
        model_id: impl Into<String>,
        adapter: impl Into<String>,
        auth_mode: AuthMode,
        base_url: impl Into<String>,
        declared_embedding_model: bool,
        anthropic_instance: Option<AnthropicInstance>,
    ) -> Self {
        let provider_name = provider_name.into();
        let model_id = model_id.into();
        let adapter = adapter.into();
        let base_url = base_url.into();
        let upstream_wire = upstream_wire_for_adapter(&adapter);
        let credential_domain = credential_domain_for(&base_url, auth_mode);
        let first_party_anthropic = credential_domain
            .as_ref()
            .is_some_and(|d| d.first_party_anthropic);
        let google_chat_destination = is_google_chat_destination(&base_url);
        let command_code_decision_route = is_command_code_decision_route(&base_url, &model_id);
        Self {
            provider_name,
            model_id,
            adapter,
            upstream_wire,
            auth_mode,
            base_url,
            first_party_anthropic,
            google_chat_destination,
            command_code_decision_route,
            declared_embedding_model,
            anthropic_instance,
            credential_domain,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NativePassthroughMode {
    Managed,
    CallerOwned,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoutePlan {
    Native {
        inbound: Wire,
        upstream: UpstreamWire,
        passthrough: NativePassthroughMode,
        destination: Option<DestinationFacts>,
        loss: LossReport,
    },
    Project {
        inbound: Wire,
        upstream: UpstreamWire,
        destination: DestinationFacts,
        decline_reason: Option<ProtocolReasonCode>,
        loss: LossReport,
    },
    Ir {
        inbound: Wire,
        upstream: UpstreamWire,
        direct: bool,
        destination: DestinationFacts,
        decline_reason: Option<ProtocolReasonCode>,
        loss: LossReport,
    },
    Blocked {
        reason: ProtocolReasonCode,
        unrepresentable: Vec<ProtocolFeature>,
    },
}

pub fn feature_hop_disposition(
    feature: ProtocolFeature,
    from: UpstreamWire,
    to: UpstreamWire,
) -> Option<FeatureDisposition> {
    if from == UpstreamWire::Other || to == UpstreamWire::Other {
        return None;
    }
    if from == to {
        return Some(FeatureDisposition::Passthrough);
    }
    use FeatureDisposition::{Degraded as D, Translated as T, Unsupported as U};
    use ProtocolFeature as F;
    use UpstreamWire::{Chat as C, Messages as M, Responses as R};
    match (feature, from, to) {
        (F::RequestTools | F::RequestImages, _, _) => Some(T),
        (F::RequestHostedTools, R, C | M) => Some(D),
        (F::RequestDocuments, M, R) | (F::RequestDocuments, R, M) => Some(T),
        (F::RequestDocuments, C, R | M) | (F::RequestDocuments, R | M, C) => Some(D),
        (
            F::RequestMultipleChoices
            | F::RequestLogitBias
            | F::RequestSeed
            | F::RequestAudio
            | F::RequestPrediction,
            C,
            R | M,
        ) => Some(U),
        (F::RequestLogprobs, C, R | M) | (F::RequestLogprobs, R, C | M) => Some(U),
        (F::RequestResponseFormat, C, R | M) | (F::RequestResponseFormat, R, C | M) => Some(T),
        (F::RequestReasoning, M, R | C) => Some(D),
        (F::RequestReasoning, C, R | M) | (F::RequestReasoning, R, C | M) => Some(T),
        (F::RequestThinkingBudget | F::RequestCacheControl, M, R | C) => Some(D),
        (F::RequestTopK, M, R | C) => Some(U),
        (F::RequestPreviousResponseId | F::RequestCompaction, R, C | M) => Some(T),
        (F::RequestStore, R, C | M) => Some(D),
        (F::RequestBackground, R, C | M) => Some(U),
        _ => None,
    }
}

pub fn feature_effects_for_path(
    inbound: Wire,
    path: &[ProtocolHop],
    present: &BTreeSet<ProtocolFeature>,
) -> LossReport {
    let nodes = protocol_nodes(path);
    let direct_ir_decode = inbound != Wire::Responses
        && path.len() == 3
        && path[0] == inbound.as_hop()
        && path[1] == ProtocolHop::Ir
        && path[2] == ProtocolHop::Other;

    let mut effects = Vec::new();
    let mut unknown_features = Vec::new();

    for &feature in present {
        if !feature.supported_on_inbound(inbound) {
            continue;
        }
        let mut worst = FeatureDisposition::Passthrough;
        let mut unknown_hop = false;
        if direct_ir_decode {
            if let Some(d) =
                feature_hop_disposition(feature, inbound.as_upstream(), UpstreamWire::Responses)
                && d > worst
            {
                worst = d;
            }
            unknown_hop = true;
        } else {
            for pair in nodes.windows(2) {
                match feature_hop_disposition(feature, pair[0], pair[1]) {
                    Some(d) => {
                        if d > worst {
                            worst = d;
                        }
                    }
                    None => unknown_hop = true,
                }
            }
        }
        if unknown_hop && worst < FeatureDisposition::Degraded {
            unknown_features.push(feature);
        } else {
            effects.push(FeatureEffect {
                feature,
                disposition: worst,
            });
        }
    }

    let unrepresentable_features: Vec<ProtocolFeature> = effects
        .iter()
        .filter(|e| e.disposition == FeatureDisposition::Unsupported)
        .map(|e| e.feature)
        .collect();
    let degraded = effects
        .iter()
        .any(|e| e.disposition >= FeatureDisposition::Degraded);
    let fidelity = if degraded {
        Fidelity::Degraded
    } else if !unknown_features.is_empty() {
        Fidelity::Unknown
    } else {
        Fidelity::Preserved
    };

    LossReport {
        effects,
        unknown_features,
        unrepresentable_features,
        fidelity,
        opaque_state_stripped: false,
        reason_codes: Vec::new(),
    }
}

fn protocol_nodes(path: &[ProtocolHop]) -> Vec<UpstreamWire> {
    let mut nodes = Vec::new();
    for &hop in path {
        let node = match hop {
            ProtocolHop::Ir => continue,
            ProtocolHop::Responses | ProtocolHop::ResponsesInternal => UpstreamWire::Responses,
            ProtocolHop::Chat => UpstreamWire::Chat,
            ProtocolHop::Messages => UpstreamWire::Messages,
            ProtocolHop::Other => UpstreamWire::Other,
        };
        if nodes.last().copied() != Some(node) {
            nodes.push(node);
        }
    }
    nodes
}

struct ParsedHttpUrl {
    scheme: String,
    has_userinfo: bool,
    hostname: String,
    port: Option<u16>,
}

fn parse_url_authority(raw: &str) -> Option<ParsedHttpUrl> {
    let trimmed = raw.trim();
    let scheme_end = trimmed.find("://")?;
    let scheme = trimmed[..scheme_end].to_ascii_lowercase();
    if scheme.is_empty()
        || !scheme.as_bytes()[0].is_ascii_alphabetic()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let after_scheme = &trimmed[scheme_end + 3..];
    let is_special = matches!(
        scheme.as_str(),
        "http" | "https" | "ws" | "wss" | "ftp" | "file"
    );
    let authority_end = if is_special {
        after_scheme
            .find(['/', '\\', '?', '#'])
            .unwrap_or(after_scheme.len())
    } else {
        after_scheme
            .find(['/', '?', '#'])
            .unwrap_or(after_scheme.len())
    };
    let authority = &after_scheme[..authority_end];
    if authority.is_empty() {
        return None;
    }
    let (has_userinfo, hostport) = match authority.rsplit_once('@') {
        Some((userinfo, rest)) => {
            let non_empty = match userinfo.split_once(':') {
                Some((u, p)) => !u.is_empty() || !p.is_empty(),
                None => !userinfo.is_empty(),
            };
            (non_empty, rest)
        }
        None => (false, authority),
    };
    if hostport.is_empty() {
        return None;
    }
    let (raw_host, port_str) = if let Some(rest) = hostport.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = &hostport[..close + 2];
        let tail = &rest[close + 1..];
        if tail.is_empty() {
            (host, None)
        } else if let Some(p) = tail.strip_prefix(':') {
            (host, Some(p))
        } else {
            return None;
        }
    } else if let Some((h, p)) = hostport.rsplit_once(':') {
        if h.contains(':') {
            return None;
        }
        (h, Some(p))
    } else {
        (hostport, None)
    };
    if raw_host.is_empty() || raw_host.contains(char::is_whitespace) {
        return None;
    }
    let port = match port_str {
        None | Some("") => None,
        Some(p) => {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let parsed = p.parse::<u16>().ok()?;
            let is_default =
                (scheme == "http" && parsed == 80) || (scheme == "https" && parsed == 443);
            if is_default { None } else { Some(parsed) }
        }
    };
    Some(ParsedHttpUrl {
        scheme,
        has_userinfo,
        hostname: raw_host.to_ascii_lowercase(),
        port,
    })
}

pub fn credential_domain_for(base_url: &str, auth_mode: AuthMode) -> Option<CredentialDomain> {
    let parsed = parse_url_authority(base_url)?;
    let first_party_anthropic = parsed.scheme == "https"
        && parsed.hostname == FIRST_PARTY_ANTHROPIC_HOST
        && parsed.port.is_none()
        && !parsed.has_userinfo;
    let host = match parsed.port {
        Some(port) => format!("{}:{port}", parsed.hostname),
        None => parsed.hostname,
    };
    Some(CredentialDomain {
        host,
        auth_class: auth_mode,
        first_party_anthropic,
    })
}

pub fn is_google_chat_destination(base_url: &str) -> bool {
    let Some(parsed) = parse_url_authority(base_url) else {
        return false;
    };
    parsed.hostname == "generativelanguage.googleapis.com"
        || parsed.hostname == "aiplatform.googleapis.com"
        || parsed.hostname.ends_with("-aiplatform.googleapis.com")
}

pub fn is_command_code_host(base_url: &str) -> bool {
    parse_url_authority(base_url).is_some_and(|parsed| parsed.hostname == COMMAND_CODE_API_HOST)
}

pub fn is_command_code_decision_model(model_id: &str) -> bool {
    model_id
        .to_ascii_lowercase()
        .replace('/', "-")
        .contains(ENCODED_DECISION_MODEL_ID_FRAGMENT)
}

pub fn is_command_code_decision_route(base_url: &str, model_id: &str) -> bool {
    is_command_code_host(base_url) && is_command_code_decision_model(model_id)
}
