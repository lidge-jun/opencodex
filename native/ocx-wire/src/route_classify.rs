mod body_scan;

use crate::ir::{
    AnthropicInstance, AuthMode, DestinationFacts, NativePassthroughMode, ProtocolFeature,
    ProtocolHop, ProtocolReasonCode, RoutePlan, UpstreamWire, Wire, feature_effects_for_path,
};
use crate::json_doc::{JsonObject, JsonValue};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum UnrepresentablePolicy {
    #[default]
    Legacy,
    Reject,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum ForcedToolChoicePolicy {
    #[default]
    Default,
    Refuse,
    Auto,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProtocolRolloutInput {
    pub native_chat_combos: Option<bool>,
    pub managed_messages_native: Option<bool>,
    pub managed_messages_native_oauth: Option<bool>,
    pub direct_encoders: Option<bool>,
    pub antigravity_direct: Option<bool>,
    pub gemini_native_antigravity: Option<bool>,
    pub shadow_plan: Option<bool>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProtocolRolloutSettings {
    pub native_chat_combos: bool,
    pub managed_messages_native: bool,
    pub managed_messages_native_oauth: bool,
    pub direct_encoders: bool,
    pub antigravity_direct: bool,
    pub gemini_native_antigravity: bool,
    pub shadow_plan: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProtocolSettings {
    pub unrepresentable: UnrepresentablePolicy,
    pub forced_tool_choice: ForcedToolChoicePolicy,
    pub rollout: ProtocolRolloutSettings,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AnthropicAccountPoolInput {
    pub enabled: Option<bool>,
    pub native_messages: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AnthropicSecondaryRowInput {
    pub disabled: bool,
    pub anthropic_oauth_instance: Option<String>,
    pub adapter: Option<String>,
    pub auth_mode: Option<String>,
    pub pool: Option<AnthropicAccountPoolInput>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolPolicyInput {
    pub protocols_container_valid: bool,
    pub rollout_container_valid: bool,
    pub unrepresentable: UnrepresentablePolicy,
    pub forced_tool_choice: ForcedToolChoicePolicy,
    pub rollout: ProtocolRolloutInput,
    pub anthropic_account_pool: Option<AnthropicAccountPoolInput>,
    pub anthropic2_row: Option<AnthropicSecondaryRowInput>,
}

impl Default for ProtocolPolicyInput {
    fn default() -> Self {
        Self {
            protocols_container_valid: true,
            rollout_container_valid: true,
            unrepresentable: UnrepresentablePolicy::Legacy,
            forced_tool_choice: ForcedToolChoicePolicy::Default,
            rollout: ProtocolRolloutInput::default(),
            anthropic_account_pool: None,
            anthropic2_row: None,
        }
    }
}

impl ProtocolPolicyInput {
    /// Parses protocol/pool policy settings from an `OcxConfig`-shaped JSON object,
    /// matching `src/protocols/settings.ts` fail-closed container semantics.
    pub fn from_config_json(config: &JsonObject) -> Self {
        let mut out = Self::default();
        if let Some(raw_protocols) = config.get("protocols") {
            let Some(protocols) = raw_protocols.as_object() else {
                out.protocols_container_valid = false;
                return Self::parse_pools_into(out, config);
            };
            if protocols.get("unrepresentable").and_then(JsonValue::as_str) == Some("reject") {
                out.unrepresentable = UnrepresentablePolicy::Reject;
            }
            out.forced_tool_choice = match protocols
                .get("forcedToolChoice")
                .and_then(JsonValue::as_str)
            {
                Some("refuse") => ForcedToolChoicePolicy::Refuse,
                Some("auto") => ForcedToolChoicePolicy::Auto,
                _ => ForcedToolChoicePolicy::Default,
            };
            if let Some(raw_rollout) = protocols.get("rollout") {
                if let Some(rollout) = raw_rollout.as_object() {
                    out.rollout = ProtocolRolloutInput {
                        native_chat_combos: read_explicit_bool(rollout, "nativeChatCombos"),
                        managed_messages_native: read_explicit_bool(
                            rollout,
                            "managedMessagesNative",
                        ),
                        managed_messages_native_oauth: read_explicit_bool(
                            rollout,
                            "managedMessagesNativeOAuth",
                        ),
                        direct_encoders: read_explicit_bool(rollout, "directEncoders"),
                        antigravity_direct: read_explicit_bool(rollout, "antigravityDirect"),
                        gemini_native_antigravity: read_explicit_bool(
                            rollout,
                            "geminiNativeAntigravity",
                        ),
                        shadow_plan: read_explicit_bool(rollout, "shadowPlan"),
                    };
                } else {
                    out.rollout_container_valid = false;
                }
            }
        }
        Self::parse_pools_into(out, config)
    }

    fn parse_pools_into(mut out: Self, config: &JsonObject) -> Self {
        if let Some(pool) = config
            .get("anthropicAccountPool")
            .and_then(JsonValue::as_object)
        {
            out.anthropic_account_pool = Some(parse_pool_obj(pool));
        }
        if let Some(row) = config
            .get("providers")
            .and_then(JsonValue::as_object)
            .and_then(|p| p.get("anthropic2"))
            .and_then(JsonValue::as_object)
        {
            out.anthropic2_row = Some(AnthropicSecondaryRowInput {
                disabled: row.get("disabled").and_then(JsonValue::as_bool) == Some(true),
                anthropic_oauth_instance: row
                    .get("anthropicOAuthInstance")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned),
                adapter: row
                    .get("adapter")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned),
                auth_mode: row
                    .get("authMode")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned),
                pool: row
                    .get("anthropicAccountPool")
                    .and_then(JsonValue::as_object)
                    .map(parse_pool_obj),
            });
        }
        out
    }
}

fn read_explicit_bool(obj: &JsonObject, key: &str) -> Option<bool> {
    obj.get(key).map(|v| v.as_bool() == Some(true))
}

fn parse_pool_obj(obj: &JsonObject) -> AnthropicAccountPoolInput {
    AnthropicAccountPoolInput {
        enabled: read_explicit_bool(obj, "enabled"),
        native_messages: read_explicit_bool(obj, "nativeMessages"),
    }
}

pub fn configured_anthropic_instance(
    config: &ProtocolPolicyInput,
    provider_name: Option<&str>,
) -> Option<AnthropicInstance> {
    match provider_name? {
        "anthropic" => Some(AnthropicInstance::Primary),
        "anthropic2" => {
            let row = config.anthropic2_row.as_ref()?;
            if row.disabled {
                return None;
            }
            if row.anthropic_oauth_instance.as_deref() == Some("anthropic2")
                && row.adapter.as_deref() == Some("anthropic")
                && row.auth_mode.as_deref() == Some("oauth")
            {
                Some(AnthropicInstance::Secondary)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Exact Rust port of `resolveProtocolSettings` (`src/protocols/settings.ts`).
/// Managed Anthropic key routes stay non-native by default unless `managedMessagesNative`
/// or the configured Anthropic account pool (`anthropic` / `anthropic2`) enables native Messages.
pub fn resolve_protocol_settings(
    config: &ProtocolPolicyInput,
    provider_name: Option<&str>,
) -> ProtocolSettings {
    let valid_containers = config.protocols_container_valid && config.rollout_container_valid;
    let instance = configured_anthropic_instance(config, provider_name);
    let pool = match instance {
        Some(AnthropicInstance::Primary) => config.anthropic_account_pool,
        Some(AnthropicInstance::Secondary) => {
            config.anthropic2_row.as_ref().and_then(|row| row.pool)
        }
        None => None,
    };
    let pooled = instance.is_some() && pool.is_some_and(|p| p.enabled == Some(true));
    let pool_preference =
        pool.is_none_or(|p| p.native_messages.is_none() || p.native_messages == Some(true));
    let native_on = |explicit: Option<bool>| -> bool {
        valid_containers && (!pooled || pool_preference) && explicit.unwrap_or(pooled)
    };
    let managed_messages_native = native_on(config.rollout.managed_messages_native);
    let managed_messages_native_oauth =
        managed_messages_native && native_on(config.rollout.managed_messages_native_oauth);

    ProtocolSettings {
        unrepresentable: config.unrepresentable,
        forced_tool_choice: config.forced_tool_choice,
        rollout: ProtocolRolloutSettings {
            native_chat_combos: config.rollout.native_chat_combos == Some(true),
            managed_messages_native,
            managed_messages_native_oauth,
            direct_encoders: config.rollout.direct_encoders == Some(true),
            antigravity_direct: valid_containers
                && config.rollout.antigravity_direct.unwrap_or(true),
            gemini_native_antigravity: config.rollout.gemini_native_antigravity == Some(true),
            shadow_plan: config.rollout.shadow_plan == Some(true),
        },
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatRouteInput {
    pub destination: DestinationFacts,
    pub is_combo_or_policy: bool,
    pub advisor_enabled: bool,
    pub advisor_internal: bool,
    pub advisor_model_resolved: bool,
    pub requires_vision_preprocessing: bool,
}

/// Exact Rust port of `nativeChatDeclineReason` (`src/server/chat-native-eligibility.ts`).
pub fn native_chat_decline_reason(
    route: &ChatRouteInput,
    raw_body: &JsonObject,
) -> Option<ProtocolReasonCode> {
    if route.destination.declared_embedding_model {
        return Some(ProtocolReasonCode::CompatibilityReject);
    }
    if route.destination.adapter != "openai-chat" {
        return Some(ProtocolReasonCode::CrossWireIr);
    }
    if route.destination.command_code_decision_route {
        return Some(ProtocolReasonCode::CompatibilityReject);
    }
    if !matches!(route.destination.auth_mode, AuthMode::Key | AuthMode::Local) {
        return Some(ProtocolReasonCode::AuthModeNotNative);
    }
    if route.advisor_enabled && !route.advisor_internal && route.advisor_model_resolved {
        return Some(ProtocolReasonCode::ResponsesOnlyFeature);
    }
    if route.is_combo_or_policy {
        return Some(ProtocolReasonCode::ComboOrPolicyRoute);
    }
    if raw_body.get("store").and_then(JsonValue::as_bool) == Some(true)
        || raw_body.get("background").and_then(JsonValue::as_bool) == Some(true)
        || raw_body
            .get("previous_response_id")
            .and_then(JsonValue::as_js_str)
            .is_some_and(|s| !s.is_empty())
        || raw_body.contains_key("compaction_trigger")
    {
        return Some(ProtocolReasonCode::ResponsesOnlyFeature);
    }
    if body_scan::chat_body_carries_anthropic_reasoning_state(raw_body) {
        return Some(ProtocolReasonCode::OpaqueStateStripped);
    }
    if body_scan::chat_body_carries_google_opaque_state(raw_body)
        && !route.destination.google_chat_destination
    {
        return Some(ProtocolReasonCode::OpaqueStateStripped);
    }
    if body_scan::chat_body_carries_tool_result_image(raw_body) {
        return Some(ProtocolReasonCode::ToolResultImage);
    }
    if body_scan::chat_body_carries_image(raw_body) && route.requires_vision_preprocessing {
        return Some(ProtocolReasonCode::VisionPreprocessing);
    }
    if body_scan::chat_body_has_hosted_tool(raw_body) {
        return Some(ProtocolReasonCode::HostedTool);
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessagesSelectorInput {
    pub effort_row: bool,
    pub fast_row: bool,
    pub has_pinned_effort: bool,
    pub elides_blocked_skill: bool,
    pub advisor_enabled: bool,
    pub advisor_model_resolved: bool,
    pub web_search_sidecar_enabled: bool,
    pub web_search_backend_available: Option<bool>,
    pub client_user_agent: Option<String>,
}

impl Default for MessagesSelectorInput {
    fn default() -> Self {
        Self {
            effort_row: false,
            fast_row: false,
            has_pinned_effort: false,
            elides_blocked_skill: false,
            advisor_enabled: false,
            advisor_model_resolved: false,
            web_search_sidecar_enabled: true,
            web_search_backend_available: None,
            client_user_agent: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessagesRouteInput {
    pub destination: DestinationFacts,
    pub is_combo_or_policy: bool,
    pub requires_vision_preprocessing: bool,
    pub policy: ProtocolPolicyInput,
    pub selector: MessagesSelectorInput,
}

fn messages_credential_decline_reason(
    route: &MessagesRouteInput,
    settings: &ProtocolSettings,
) -> Option<ProtocolReasonCode> {
    match route.destination.auth_mode {
        AuthMode::Key => None,
        AuthMode::OAuth => {
            if !settings.rollout.managed_messages_native_oauth {
                return Some(ProtocolReasonCode::AuthModeNotNative);
            }
            if configured_anthropic_instance(&route.policy, Some(&route.destination.provider_name))
                .is_none()
            {
                return Some(ProtocolReasonCode::AuthModeNotNative);
            }
            if !route.destination.first_party_anthropic {
                return Some(ProtocolReasonCode::AuthModeNotNative);
            }
            None
        }
        AuthMode::Forward | AuthMode::Local | AuthMode::Unknown => {
            Some(ProtocolReasonCode::AuthModeNotNative)
        }
    }
}

fn bridge_only_policy_applies(route: &MessagesRouteInput, body: &JsonObject) -> bool {
    if route.selector.has_pinned_effort || route.selector.elides_blocked_skill {
        return true;
    }
    if route.destination.auth_mode != AuthMode::OAuth
        && route.selector.advisor_enabled
        && route.selector.advisor_model_resolved
    {
        return true;
    }
    route.selector.web_search_backend_available != Some(false)
        && body_scan::web_search_sidecar_may_engage(body, route.selector.web_search_sidecar_enabled)
}

fn forced_messages_tool_choice_refused(
    body: &JsonObject,
    model_id: &str,
    policy: ForcedToolChoicePolicy,
    user_agent: Option<&str>,
) -> bool {
    if !body_scan::rejects_forced_tool_choice(model_id)
        || !body_scan::forces_client_messages_tool(body)
    {
        return false;
    }
    match policy {
        ForcedToolChoicePolicy::Auto => false,
        ForcedToolChoicePolicy::Refuse => true,
        ForcedToolChoicePolicy::Default => !body_scan::is_opencode_1_user_agent(user_agent),
    }
}

/// Exact Rust port of `nativeMessagesDeclineReason` (`src/server/messages-native-eligibility.ts`).
pub fn native_messages_decline_reason(
    route: &MessagesRouteInput,
    body: &JsonObject,
) -> Option<ProtocolReasonCode> {
    if route.destination.declared_embedding_model {
        return Some(ProtocolReasonCode::CompatibilityReject);
    }
    let settings = resolve_protocol_settings(&route.policy, Some(&route.destination.provider_name));
    if !settings.rollout.managed_messages_native {
        return Some(ProtocolReasonCode::RolloutDisabled);
    }
    if route.destination.adapter != "anthropic" {
        return Some(ProtocolReasonCode::CrossWireIr);
    }
    if route.destination.command_code_decision_route {
        return Some(ProtocolReasonCode::CompatibilityReject);
    }
    if let Some(reason) = messages_credential_decline_reason(route, &settings) {
        return Some(reason);
    }
    if route.is_combo_or_policy {
        return Some(ProtocolReasonCode::ComboOrPolicyRoute);
    }
    if route.selector.effort_row {
        return Some(ProtocolReasonCode::EffortRow);
    }
    if route.selector.fast_row {
        return Some(ProtocolReasonCode::FastRow);
    }
    if body_scan::features_from_messages_body(body).contains(&ProtocolFeature::RequestImages)
        && route.requires_vision_preprocessing
    {
        return Some(ProtocolReasonCode::VisionPreprocessing);
    }
    if bridge_only_policy_applies(route, body) {
        return Some(ProtocolReasonCode::BridgeOnlyPolicy);
    }
    if forced_messages_tool_choice_refused(
        body,
        &route.destination.model_id,
        settings.forced_tool_choice,
        route.selector.client_user_agent.as_deref(),
    ) {
        return Some(ProtocolReasonCode::ForcedToolChoice);
    }
    None
}

/// Whether a Messages model selector can use caller-owned Anthropic passthrough.
pub fn messages_caller_passthrough_possible(
    native_passthrough_enabled: bool,
    requested_model: &str,
    resolved_model: &str,
    targets_secondary_instance: bool,
    synthetic_row: bool,
) -> bool {
    if !native_passthrough_enabled || synthetic_row || targets_secondary_instance {
        return false;
    }
    let lower = requested_model.to_ascii_lowercase();
    if !(lower.starts_with("claude") || lower.starts_with("anthropic")) {
        return false;
    }
    resolved_model == requested_model
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteClassifyInput {
    pub inbound: Wire,
    pub surface_enabled: bool,
    pub policy: ProtocolPolicyInput,
    pub destination: Option<DestinationFacts>,
    pub is_combo_or_policy: bool,
    pub direct_ir_eligible: bool,
    pub caller_owned_passthrough: bool,
    pub requires_vision_preprocessing: bool,
    pub chat_effort_row: bool,
    pub chat_advisor_enabled: bool,
    pub chat_advisor_internal: bool,
    pub chat_advisor_model_resolved: bool,
    pub messages_selector: MessagesSelectorInput,
}

fn request_path_for_lane(
    inbound: Wire,
    native: bool,
    direct_ir: bool,
    upstream: UpstreamWire,
) -> Vec<ProtocolHop> {
    if inbound == Wire::Responses {
        return if upstream == UpstreamWire::Responses {
            vec![ProtocolHop::Responses, ProtocolHop::Responses]
        } else {
            vec![ProtocolHop::Responses, ProtocolHop::Ir, upstream.as_hop()]
        };
    }
    if native {
        return vec![inbound.as_hop(), inbound.as_hop()];
    }
    if direct_ir && upstream == UpstreamWire::Other {
        return vec![inbound.as_hop(), ProtocolHop::Ir, ProtocolHop::Other];
    }
    if upstream == UpstreamWire::Responses {
        return vec![inbound.as_hop(), ProtocolHop::Responses];
    }
    vec![
        inbound.as_hop(),
        ProtocolHop::ResponsesInternal,
        ProtocolHop::Ir,
        upstream.as_hop(),
    ]
}

/// Pure route-lane classifier producing a `RoutePlan` (`Native`, `Project`, `Ir`, `Blocked`).
pub fn classify_route_plan(input: &RouteClassifyInput, raw_body: &JsonObject) -> RoutePlan {
    if !input.surface_enabled {
        return RoutePlan::Blocked {
            reason: ProtocolReasonCode::SurfaceDisabled,
            unrepresentable: Vec::new(),
        };
    }
    if input.inbound == Wire::Messages && input.caller_owned_passthrough {
        let features = body_scan::features_from_body(Wire::Messages, raw_body);
        let mut loss = feature_effects_for_path(
            Wire::Messages,
            &[ProtocolHop::Messages, ProtocolHop::Messages],
            &features,
        );
        loss.reason_codes.push(ProtocolReasonCode::SameWireNative);
        return RoutePlan::Native {
            inbound: Wire::Messages,
            upstream: UpstreamWire::Messages,
            passthrough: NativePassthroughMode::CallerOwned,
            destination: input.destination.clone(),
            loss,
        };
    }
    let Some(destination) = input.destination.clone() else {
        return RoutePlan::Blocked {
            reason: ProtocolReasonCode::UnknownModel,
            unrepresentable: Vec::new(),
        };
    };

    let upstream = destination.upstream_wire;
    let settings = resolve_protocol_settings(&input.policy, Some(&destination.provider_name));
    let (native_eligible, decline_reason) = match input.inbound {
        Wire::Responses => (upstream == UpstreamWire::Responses, None),
        Wire::Chat => {
            let reason = if input.chat_effort_row {
                Some(ProtocolReasonCode::EffortRow)
            } else {
                native_chat_decline_reason(
                    &ChatRouteInput {
                        destination: destination.clone(),
                        is_combo_or_policy: input.is_combo_or_policy,
                        advisor_enabled: input.chat_advisor_enabled,
                        advisor_internal: input.chat_advisor_internal,
                        advisor_model_resolved: input.chat_advisor_model_resolved,
                        requires_vision_preprocessing: input.requires_vision_preprocessing,
                    },
                    raw_body,
                )
            };
            (reason.is_none() && upstream == UpstreamWire::Chat, reason)
        }
        Wire::Messages => {
            let reason = native_messages_decline_reason(
                &MessagesRouteInput {
                    destination: destination.clone(),
                    is_combo_or_policy: input.is_combo_or_policy,
                    requires_vision_preprocessing: input.requires_vision_preprocessing,
                    policy: input.policy.clone(),
                    selector: input.messages_selector.clone(),
                },
                raw_body,
            );
            (
                reason.is_none() && upstream == UpstreamWire::Messages,
                reason,
            )
        }
    };

    let direct_ir = !native_eligible && input.direct_ir_eligible && upstream == UpstreamWire::Other;
    let path = request_path_for_lane(input.inbound, native_eligible, direct_ir, upstream);
    let features = body_scan::features_from_body(input.inbound, raw_body);
    let mut loss = feature_effects_for_path(input.inbound, &path, &features);

    if native_eligible {
        loss.reason_codes.push(ProtocolReasonCode::SameWireNative);
    } else if direct_ir || (input.inbound == Wire::Responses && upstream != UpstreamWire::Responses)
    {
        loss.reason_codes.push(ProtocolReasonCode::CrossWireIr);
    } else if path.len() == 2 {
        loss.reason_codes.push(ProtocolReasonCode::CrossWireCodec);
    } else {
        loss.reason_codes.push(ProtocolReasonCode::NotMigrated);
    }
    if upstream == UpstreamWire::Other {
        loss.reason_codes.push(ProtocolReasonCode::UpstreamOther);
    }
    if let Some(reason) = decline_reason
        && input.inbound != Wire::Responses
        && upstream == input.inbound.as_upstream()
        && !loss.reason_codes.contains(&reason)
    {
        loss.reason_codes.push(reason);
    }
    if settings.unrepresentable == UnrepresentablePolicy::Reject
        && !loss.unrepresentable_features.is_empty()
    {
        return RoutePlan::Blocked {
            reason: ProtocolReasonCode::FeatureUnrepresentable,
            unrepresentable: loss.unrepresentable_features,
        };
    }

    if native_eligible {
        RoutePlan::Native {
            inbound: input.inbound,
            upstream,
            passthrough: NativePassthroughMode::Managed,
            destination: Some(destination),
            loss,
        }
    } else if input.inbound != Wire::Responses && upstream == UpstreamWire::Responses {
        RoutePlan::Project {
            inbound: input.inbound,
            upstream,
            destination,
            decline_reason,
            loss,
        }
    } else {
        RoutePlan::Ir {
            inbound: input.inbound,
            upstream,
            direct: direct_ir || input.inbound == Wire::Responses,
            destination,
            decline_reason,
            loss,
        }
    }
}
