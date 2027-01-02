#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use ocx_contracts::spec::{ALL_MODULES, EnumSpec, ObjectSpec};
use ocx_contracts::{
    AccountQuotaMode, AntigravityModelFamilyId, ApiErrorDetail, ApiErrorEnvelope,
    ClaudeExtraUsageStatus, CodexCredits, ComboEffort, ComboStrategy, ENGINE_ROUTE_UNPORTED_CODE,
    ENGINE_ROUTE_UNPORTED_STATUS, EngineBlocker, EngineBlockerKind, EngineIdentity, EngineKind,
    EngineRouteUnportedDetail, EngineRouteUnportedEnvelope, EngineSelection,
    EngineSelectionResponse, HealthStatus, HealthzResponse, ManagementErrorEnvelope,
    PassiveKeyLimitDimension, PassiveKeyLimitWindow, QuotaBucket, QuotaCreditPair, QuotaDetail,
    QuotaGroup, QuotaSource, QuotaStatus, QuotaWindowKind, QuotaWindowScope, ReadyzResponse,
    ReadyzStatus, SystemHealthResponse, UNIFIED_QUOTA_SCHEMA, UnifiedAccountQuota,
    UnifiedAntigravityGroup, UnifiedPassiveKeyLimit, UnifiedPassiveKeyWindow,
    UnifiedProjectionAccountQuota, UnifiedProviderQuota, UnifiedQuotaCreditsUsd,
    UnifiedQuotaSnapshot, UnifiedQuotaWindow, UnifiedQuotaWindowKind, assert_no_bigint,
    emit_bundle,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn assert_roundtrip<T>(value: &T, expected: &Value)
where
    T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
{
    let serialized = serde_json::to_value(value).expect("serialize contract");
    assert_eq!(&serialized, expected);
    let decoded: T = serde_json::from_value(serialized).expect("deserialize contract");
    assert_eq!(&decoded, value);
}

fn object_spec(name: &str) -> &'static ObjectSpec {
    ALL_MODULES
        .iter()
        .flat_map(|m| m.objects.iter())
        .find(|o| o.name == name)
        .unwrap_or_else(|| panic!("missing ObjectSpec for {name}"))
}

fn enum_spec(name: &str) -> &'static EnumSpec {
    ALL_MODULES
        .iter()
        .flat_map(|m| m.enums.iter())
        .find(|e| e.name == name)
        .unwrap_or_else(|| panic!("missing EnumSpec for {name}"))
}

fn assert_enum_matches_spec<T>(name: &str, variants: &[T])
where
    T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
{
    let spec = enum_spec(name);
    let rendered: Vec<String> = variants
        .iter()
        .map(|variant| {
            let val = serde_json::to_value(variant).expect("serialize enum");
            let text = val.as_str().expect("string enum").to_owned();
            let decoded: T = serde_json::from_value(val).expect("deserialize enum");
            assert_eq!(&decoded, variant);
            text
        })
        .collect();
    let expected: Vec<String> = spec.variants.iter().map(|s| (*s).to_owned()).collect();
    assert_eq!(rendered, expected, "{name} enum variants drifted from spec");
}

fn assert_fields_match_spec(name: &str, full_instance: &Value, minimal_instance: &Value) {
    let spec = object_spec(name);
    let spec_all: BTreeSet<&str> = spec.fields.iter().map(|f| f.name).collect();
    let spec_required: BTreeSet<&str> = spec
        .fields
        .iter()
        .filter(|f| f.required)
        .map(|f| f.name)
        .collect();

    let full_keys: BTreeSet<&str> = full_instance
        .as_object()
        .expect("full instance object")
        .keys()
        .map(String::as_str)
        .collect();
    let min_keys: BTreeSet<&str> = minimal_instance
        .as_object()
        .expect("minimal instance object")
        .keys()
        .map(String::as_str)
        .collect();

    assert_eq!(full_keys, spec_all, "{name} full fields drifted from spec");
    assert_eq!(
        min_keys, spec_required,
        "{name} required fields drifted from spec"
    );
}

#[test]
fn enum_variants_match_spec() {
    assert_enum_matches_spec(
        "HealthStatus",
        &[HealthStatus::Ok, HealthStatus::RestartRequired],
    );
    assert_enum_matches_spec(
        "ReadyzStatus",
        &[
            ReadyzStatus::Ready,
            ReadyzStatus::Pending,
            ReadyzStatus::Failed,
        ],
    );
    assert_enum_matches_spec(
        "EngineKind",
        &[EngineKind::Ts, EngineKind::Rust, EngineKind::RustM1],
    );
    assert_enum_matches_spec(
        "EngineBlockerKind",
        &[
            EngineBlockerKind::Version,
            EngineBlockerKind::Home,
            EngineBlockerKind::Provider,
        ],
    );
    assert_enum_matches_spec(
        "QuotaSource",
        &[
            QuotaSource::AgyCli,
            QuotaSource::ClaudeAgentSdk,
            QuotaSource::CodexAppServer,
            QuotaSource::GrokAcp,
            QuotaSource::Muse,
            QuotaSource::Oauth,
        ],
    );
    assert_enum_matches_spec(
        "QuotaStatus",
        &[
            QuotaStatus::Ok,
            QuotaStatus::NeedsLogin,
            QuotaStatus::NotEligible,
            QuotaStatus::Unavailable,
            QuotaStatus::Error,
        ],
    );
    assert_enum_matches_spec(
        "QuotaDetail",
        &[
            QuotaDetail::CliMissing,
            QuotaDetail::CliOutdated,
            QuotaDetail::PollingOff,
            QuotaDetail::Checking,
            QuotaDetail::ProbeFailed,
            QuotaDetail::InvalidOutput,
        ],
    );
    assert_enum_matches_spec(
        "QuotaWindowKind",
        &[
            QuotaWindowKind::FiveHour,
            QuotaWindowKind::Daily,
            QuotaWindowKind::Weekly,
            QuotaWindowKind::Monthly,
        ],
    );
    assert_enum_matches_spec(
        "UnifiedQuotaWindowKind",
        &[
            UnifiedQuotaWindowKind::FiveHour,
            UnifiedQuotaWindowKind::Weekly,
            UnifiedQuotaWindowKind::Monthly,
            UnifiedQuotaWindowKind::Credits,
            UnifiedQuotaWindowKind::ModelFamily,
            UnifiedQuotaWindowKind::Custom,
        ],
    );
    assert_enum_matches_spec(
        "AntigravityModelFamilyId",
        &[
            AntigravityModelFamilyId::Gemini,
            AntigravityModelFamilyId::ClaudeGpt,
            AntigravityModelFamilyId::Other,
        ],
    );
    assert_enum_matches_spec(
        "AccountQuotaMode",
        &[
            AccountQuotaMode::Probe,
            AccountQuotaMode::Passive,
            AccountQuotaMode::Unsupported,
        ],
    );
    assert_enum_matches_spec(
        "ClaudeExtraUsageStatus",
        &[
            ClaudeExtraUsageStatus::Enabled,
            ClaudeExtraUsageStatus::Disabled,
            ClaudeExtraUsageStatus::Exhausted,
        ],
    );
    assert_enum_matches_spec("QuotaWindowScope", &[QuotaWindowScope::Model]);
    assert_enum_matches_spec(
        "PassiveKeyLimitDimension",
        &[
            PassiveKeyLimitDimension::Requests,
            PassiveKeyLimitDimension::Tokens,
            PassiveKeyLimitDimension::InputTokens,
            PassiveKeyLimitDimension::OutputTokens,
        ],
    );
    assert_enum_matches_spec(
        "PassiveKeyLimitWindow",
        &[
            PassiveKeyLimitWindow::Minute,
            PassiveKeyLimitWindow::Day,
            PassiveKeyLimitWindow::Month,
        ],
    );
    assert_enum_matches_spec(
        "ComboStrategy",
        &[
            ComboStrategy::Failover,
            ComboStrategy::RoundRobin,
            ComboStrategy::Random,
            ComboStrategy::LeastUsed,
            ComboStrategy::ResetWindow,
            ComboStrategy::Jev,
        ],
    );
    assert_enum_matches_spec(
        "ComboEffort",
        &[
            ComboEffort::Low,
            ComboEffort::Medium,
            ComboEffort::High,
            ComboEffort::Xhigh,
            ComboEffort::Max,
            ComboEffort::Ultra,
        ],
    );
}

#[test]
fn roundtrips_quota_contracts() {
    let full_bucket = QuotaBucket {
        id: "gemini-5h".to_owned(),
        window: QuotaWindowKind::FiveHour,
        remaining_fraction: 0.75,
        reset_at: Some(1_700_000_000_000.0),
    };
    let min_bucket = QuotaBucket {
        id: "gemini-weekly".to_owned(),
        window: QuotaWindowKind::Weekly,
        remaining_fraction: 1.0,
        reset_at: None,
    };
    assert_roundtrip(
        &full_bucket,
        &json!({
            "id": "gemini-5h",
            "window": "5h",
            "remainingFraction": 0.75,
            "resetAt": 1_700_000_000_000.0,
        }),
    );
    assert_fields_match_spec(
        "QuotaBucket",
        &serde_json::to_value(&full_bucket).expect("full"),
        &serde_json::to_value(&min_bucket).expect("min"),
    );

    let group = QuotaGroup {
        id: "gemini".to_owned(),
        name: "Gemini".to_owned(),
        buckets: vec![full_bucket],
    };
    assert_fields_match_spec(
        "QuotaGroup",
        &serde_json::to_value(&group).expect("full"),
        &serde_json::to_value(&group).expect("min"),
    );

    let full_account = UnifiedAccountQuota {
        provider: "antigravity-acp".to_owned(),
        account_id: "acct-1".to_owned(),
        account_label: Some("user@example.com".to_owned()),
        plan_label: Some("Google AI Pro".to_owned()),
        source: QuotaSource::AgyCli,
        status: QuotaStatus::Ok,
        detail: Some(QuotaDetail::Checking),
        groups: vec![group],
        updated_at: Some(1_700_000_000_000.0),
        checked_at: Some(1_700_000_001_000.0),
        stale: false,
    };
    let min_account = UnifiedAccountQuota {
        provider: "antigravity-acp".to_owned(),
        account_id: "acct-2".to_owned(),
        account_label: None,
        plan_label: None,
        source: QuotaSource::Oauth,
        status: QuotaStatus::Unavailable,
        detail: None,
        groups: vec![],
        updated_at: None,
        checked_at: None,
        stale: true,
    };
    assert_roundtrip(
        &min_account,
        &json!({
            "provider": "antigravity-acp",
            "accountId": "acct-2",
            "source": "oauth",
            "status": "unavailable",
            "groups": [],
            "updatedAt": null,
            "checkedAt": null,
            "stale": true,
        }),
    );
    assert_fields_match_spec(
        "UnifiedAccountQuota",
        &serde_json::to_value(&full_account).expect("full"),
        &serde_json::to_value(&min_account).expect("min"),
    );

    let full_codex_credits = CodexCredits {
        has_credits: Some(true),
        unlimited: Some(false),
        overage_limit_reached: Some(false),
        balance: Some("12.50".to_owned()),
        approx_local_messages: Some([10.0, 20.0]),
        approx_cloud_messages: Some([5.0, 10.0]),
    };
    let min_codex_credits = CodexCredits {
        has_credits: None,
        unlimited: None,
        overage_limit_reached: None,
        balance: None,
        approx_local_messages: None,
        approx_cloud_messages: None,
    };
    assert_fields_match_spec(
        "CodexCredits",
        &serde_json::to_value(&full_codex_credits).expect("full"),
        &serde_json::to_value(&min_codex_credits).expect("min"),
    );

    let credit_pair = QuotaCreditPair {
        used: 12.5,
        limit: 100.0,
    };
    assert_fields_match_spec(
        "QuotaCreditPair",
        &serde_json::to_value(&credit_pair).expect("full"),
        &serde_json::to_value(&credit_pair).expect("min"),
    );

    let full_credits = UnifiedQuotaCreditsUsd {
        used: 10.0,
        limit: 50.0,
        remaining: 40.0,
        percent: 20.0,
        expires_at: Some(1_700_000_000_000.0),
        unlimited: Some(false),
    };
    let min_credits = UnifiedQuotaCreditsUsd {
        used: 0.0,
        limit: 10.0,
        remaining: 10.0,
        percent: 0.0,
        expires_at: None,
        unlimited: None,
    };
    assert_fields_match_spec(
        "UnifiedQuotaCreditsUsd",
        &serde_json::to_value(&full_credits).expect("full"),
        &serde_json::to_value(&min_credits).expect("min"),
    );

    let full_window = UnifiedQuotaWindow {
        id: "five_hour".to_owned(),
        kind: UnifiedQuotaWindowKind::FiveHour,
        label: "5h".to_owned(),
        display_label: Some("5-hour window".to_owned()),
        used_percent: Some(25.0),
        remaining_percent: Some(75.0),
        reset_at: Some(1_700_000_000_000.0),
        scope: Some(QuotaWindowScope::Model),
        model_id: Some("gpt-5".to_owned()),
        weekly_allowance_percent: Some(50.0),
        not_in_effect: Some(false),
        unknown_budget: Some(false),
        rejected: Some(false),
        group: Some(AntigravityModelFamilyId::Gemini),
        credit_pair: Some(credit_pair),
    };
    let min_window = UnifiedQuotaWindow {
        id: "weekly".to_owned(),
        kind: UnifiedQuotaWindowKind::Weekly,
        label: "Weekly".to_owned(),
        display_label: None,
        used_percent: None,
        remaining_percent: None,
        reset_at: None,
        scope: None,
        model_id: None,
        weekly_allowance_percent: None,
        not_in_effect: None,
        unknown_budget: None,
        rejected: None,
        group: None,
        credit_pair: None,
    };
    assert_fields_match_spec(
        "UnifiedQuotaWindow",
        &serde_json::to_value(&full_window).expect("full"),
        &serde_json::to_value(&min_window).expect("min"),
    );

    let agy_group = UnifiedAntigravityGroup {
        id: AntigravityModelFamilyId::Gemini,
        label: "Gemini".to_owned(),
        windows: vec![full_window.clone()],
    };
    assert_fields_match_spec(
        "UnifiedAntigravityGroup",
        &serde_json::to_value(&agy_group).expect("full"),
        &serde_json::to_value(&agy_group).expect("min"),
    );

    let full_passive_window = UnifiedPassiveKeyWindow {
        dimension: PassiveKeyLimitDimension::InputTokens,
        window: Some(PassiveKeyLimitWindow::Minute),
        observed_at: 1_700_000_000_000.0,
        limit: Some(100_000.0),
        remaining: Some(80_000.0),
        reset_at: Some(1_700_000_060_000.0),
        stale: false,
    };
    let min_passive_window = UnifiedPassiveKeyWindow {
        dimension: PassiveKeyLimitDimension::Requests,
        window: None,
        observed_at: 1_700_000_000_000.0,
        limit: None,
        remaining: None,
        reset_at: None,
        stale: true,
    };
    assert_fields_match_spec(
        "UnifiedPassiveKeyWindow",
        &serde_json::to_value(&full_passive_window).expect("full"),
        &serde_json::to_value(&min_passive_window).expect("min"),
    );

    let passive_limit = UnifiedPassiveKeyLimit {
        provider: "openai".to_owned(),
        key_id: "key-1".to_owned(),
        model: "gpt-5".to_owned(),
        windows: vec![full_passive_window],
    };
    assert_fields_match_spec(
        "UnifiedPassiveKeyLimit",
        &serde_json::to_value(&passive_limit).expect("full"),
        &serde_json::to_value(&passive_limit).expect("min"),
    );

    let full_proj_acct = UnifiedProjectionAccountQuota {
        account_id: "acct-1".to_owned(),
        label: "main".to_owned(),
        plan: Some("plus".to_owned()),
        active: true,
        paused: false,
        needs_reauth: false,
        quota_mode: AccountQuotaMode::Probe,
        quota_unavailable: Some(false),
        quota_failure: Some("rate_limited".to_owned()),
        quota_unknown_reason: Some("probe_pending".to_owned()),
        quota_read_at: Some(1_700_000_000_000.0),
        updated_at: Some(1_700_000_000_000.0),
        windows: vec![full_window.clone()],
    };
    let min_proj_acct = UnifiedProjectionAccountQuota {
        account_id: "acct-2".to_owned(),
        label: "alt".to_owned(),
        plan: None,
        active: false,
        paused: true,
        needs_reauth: true,
        quota_mode: AccountQuotaMode::Unsupported,
        quota_unavailable: None,
        quota_failure: None,
        quota_unknown_reason: None,
        quota_read_at: None,
        updated_at: None,
        windows: vec![],
    };
    assert_fields_match_spec(
        "UnifiedProjectionAccountQuota",
        &serde_json::to_value(&full_proj_acct).expect("full"),
        &serde_json::to_value(&min_proj_acct).expect("min"),
    );

    let full_provider = UnifiedProviderQuota {
        provider: "anthropic".to_owned(),
        label: "Anthropic".to_owned(),
        adapter: "anthropic".to_owned(),
        auth_mode: Some("oauth".to_owned()),
        source: Some("oauth".to_owned()),
        observed: true,
        updated_at: Some(1_700_000_000_000.0),
        windows: vec![full_window],
        accounts: vec![full_proj_acct],
        passive_key_limits: vec![passive_limit.clone()],
        credits_usd: Some(full_credits),
        claude_extra_usage: Some(ClaudeExtraUsageStatus::Enabled),
    };
    let min_provider = UnifiedProviderQuota {
        provider: "openai".to_owned(),
        label: "OpenAI".to_owned(),
        adapter: "openai".to_owned(),
        auth_mode: None,
        source: None,
        observed: false,
        updated_at: None,
        windows: vec![],
        accounts: vec![],
        passive_key_limits: vec![],
        credits_usd: None,
        claude_extra_usage: None,
    };
    assert_fields_match_spec(
        "UnifiedProviderQuota",
        &serde_json::to_value(&full_provider).expect("full"),
        &serde_json::to_value(&min_provider).expect("min"),
    );

    let snapshot = UnifiedQuotaSnapshot {
        schema: UNIFIED_QUOTA_SCHEMA.to_owned(),
        generated_at: 1_700_000_000_000.0,
        providers: vec![full_provider],
        passive_key_limits: vec![passive_limit],
    };
    assert_fields_match_spec(
        "UnifiedQuotaSnapshot",
        &serde_json::to_value(&snapshot).expect("full"),
        &serde_json::to_value(&snapshot).expect("min"),
    );
    let live_snapshot = json!({
        "schema": UNIFIED_QUOTA_SCHEMA,
        "generatedAt": 1_700_000_000_000.0,
        "providers": [{
            "provider": "openai",
            "label": "OpenAI",
            "adapter": "openai",
            "observed": true,
            "windows": [],
            "accounts": [{
                "accountId": "main",
                "label": "main",
                "active": true,
                "paused": false,
                "needsReauth": false,
                "quotaMode": "probe",
                "circuitState": { "status": "closed" },
                "windows": [],
            }],
            "passiveKeyLimits": [],
            "routingQuota": { "state": "available", "updatedAt": 1000, "validUntil": 2000 },
            "extensions": { "codexWindows": {} },
        }],
        "passiveKeyLimits": [],
    });
    let parsed_snapshot: UnifiedQuotaSnapshot =
        serde_json::from_value(live_snapshot).expect("live unified quota snapshot must parse");
    assert_eq!(parsed_snapshot.schema, UNIFIED_QUOTA_SCHEMA);
}

#[test]
fn roundtrips_health_and_readyz_contracts() {
    let full_healthz = HealthzResponse {
        status: HealthStatus::Ok,
        service: "opencodex".to_owned(),
        version: "2.100.0".to_owned(),
        uptime: 12.5,
        pid: 4242,
        port: 10100,
        engine: Some("rust-m1".to_owned()),
        build_sha: Some("0123456789abcdef0123456789abcdef01234567".to_owned()),
        build_sha_source: Some("git".to_owned()),
        build_dirty: Some(false),
        instance_id: Some("inst-1".to_owned()),
        boot_id: Some("boot-1".to_owned()),
        state_schema: Some(1),
    };
    assert_roundtrip(
        &full_healthz,
        &json!({
            "status": "ok",
            "service": "opencodex",
            "version": "2.100.0",
            "uptime": 12.5,
            "pid": 4242,
            "port": 10100,
            "engine": "rust-m1",
            "buildSha": "0123456789abcdef0123456789abcdef01234567",
            "buildShaSource": "git",
            "buildDirty": false,
            "instanceId": "inst-1",
            "bootId": "boot-1",
            "stateSchema": 1,
        }),
    );

    let min_healthz = HealthzResponse {
        status: HealthStatus::RestartRequired,
        service: "opencodex".to_owned(),
        version: "2.100.0".to_owned(),
        uptime: 1.0,
        pid: 100,
        port: 10100,
        engine: None,
        build_sha: None,
        build_sha_source: None,
        build_dirty: None,
        instance_id: None,
        boot_id: None,
        state_schema: None,
    };
    assert_fields_match_spec(
        "HealthzResponse",
        &serde_json::to_value(&full_healthz).unwrap(),
        &serde_json::to_value(&min_healthz).unwrap(),
    );

    let readyz = ReadyzResponse {
        service: "opencodex".to_owned(),
        version: "0.1.0-rust-m1".to_owned(),
        uptime: 3.25,
        pid: 9001,
        port: 10100,
        status: ReadyzStatus::Ready,
        protocol: 1,
        minimum_client_protocol: 1,
        management_url: Some("http://127.0.0.1:10100".to_owned()),
        features: vec![],
    };
    assert_roundtrip(
        &readyz,
        &json!({
            "service": "opencodex",
            "version": "0.1.0-rust-m1",
            "uptime": 3.25,
            "pid": 9001,
            "port": 10100,
            "status": "ready",
            "protocol": 1,
            "minimumClientProtocol": 1,
            "managementUrl": "http://127.0.0.1:10100",
            "features": [],
        }),
    );
    assert_fields_match_spec(
        "ReadyzResponse",
        &serde_json::to_value(&readyz).unwrap(),
        &serde_json::to_value(&readyz).unwrap(),
    );

    let sys_full = SystemHealthResponse {
        status: HealthStatus::Ok,
        service: "opencodex".to_owned(),
        version: "2.100.0".to_owned(),
        uptime: 10.0,
        pid: 77,
        engine_selection: Some(EngineSelection {
            requested: "ts".to_owned(),
            engine: "ts".to_owned(),
            blockers: vec![],
            requested_truncated: None,
        }),
        engine_selection_unavailable: Some(false),
    };
    let sys_min = SystemHealthResponse {
        status: HealthStatus::Ok,
        service: "opencodex".to_owned(),
        version: "0.1.0-rust-m1".to_owned(),
        uptime: 10.0,
        pid: 77,
        engine_selection: None,
        engine_selection_unavailable: None,
    };
    assert_fields_match_spec(
        "SystemHealthResponse",
        &serde_json::to_value(&sys_full).unwrap(),
        &serde_json::to_value(&sys_min).unwrap(),
    );
}

#[test]
fn roundtrips_engine_and_error_contracts() {
    let blocker = EngineBlocker {
        kind: EngineBlockerKind::Version,
        id: "rust-engine".to_owned(),
        message: "Rust is unavailable in this version. The proxy uses TypeScript.".to_owned(),
    };
    assert_fields_match_spec(
        "EngineBlocker",
        &serde_json::to_value(&blocker).unwrap(),
        &serde_json::to_value(&blocker).unwrap(),
    );

    let identity_full = EngineIdentity {
        engine: "rust-m1".to_owned(),
        version: "0.1.0-rust-m1".to_owned(),
        build_sha: Some("abcdef0123456789abcdef0123456789abcdef01".to_owned()),
        build_sha_source: Some("git".to_owned()),
        build_dirty: Some(false),
        pid: Some(42),
        port: Some(10100),
    };
    let identity_min = EngineIdentity {
        engine: "ts".to_owned(),
        version: "2.100.0".to_owned(),
        build_sha: None,
        build_sha_source: None,
        build_dirty: None,
        pid: None,
        port: None,
    };
    assert_fields_match_spec(
        "EngineIdentity",
        &serde_json::to_value(&identity_full).unwrap(),
        &serde_json::to_value(&identity_min).unwrap(),
    );

    let selection_full = EngineSelection {
        requested: "rust".to_owned(),
        engine: "ts".to_owned(),
        blockers: vec![blocker.clone()],
        requested_truncated: Some(true),
    };
    let selection_min = EngineSelection {
        requested: "ts".to_owned(),
        engine: "ts".to_owned(),
        blockers: vec![],
        requested_truncated: None,
    };
    assert_fields_match_spec(
        "EngineSelection",
        &serde_json::to_value(&selection_full).unwrap(),
        &serde_json::to_value(&selection_min).unwrap(),
    );

    let selection_resp_full = EngineSelectionResponse {
        ok: false,
        engine_selection: selection_full,
        code: Some("engine_blocked".to_owned()),
        error: Some("Engine change blocked. Configuration was not changed.".to_owned()),
    };
    let selection_resp_min = EngineSelectionResponse {
        ok: true,
        engine_selection: selection_min,
        code: None,
        error: None,
    };
    assert_fields_match_spec(
        "EngineSelectionResponse",
        &serde_json::to_value(&selection_resp_full).unwrap(),
        &serde_json::to_value(&selection_resp_min).unwrap(),
    );

    let api_err_full = ApiErrorEnvelope {
        error: ApiErrorDetail {
            error_type: "invalid_request_error".to_owned(),
            message: "bad field".to_owned(),
            code: Some("invalid_field".to_owned()),
            param: Some("model".to_owned()),
        },
    };
    let api_err_min = ApiErrorEnvelope::new("not_found", "Unknown endpoint");
    assert_fields_match_spec(
        "ApiErrorDetail",
        &serde_json::to_value(&api_err_full.error).unwrap(),
        &serde_json::to_value(&api_err_min.error).unwrap(),
    );
    assert_fields_match_spec(
        "ApiErrorEnvelope",
        &serde_json::to_value(&api_err_full).unwrap(),
        &serde_json::to_value(&api_err_min).unwrap(),
    );

    let mgmt_full = ManagementErrorEnvelope::with_code("blocked", "config_unavailable");
    let mgmt_min = ManagementErrorEnvelope::new("opencodex admin token required");
    assert_fields_match_spec(
        "ManagementErrorEnvelope",
        &serde_json::to_value(&mgmt_full).unwrap(),
        &serde_json::to_value(&mgmt_min).unwrap(),
    );

    let unported_full = EngineRouteUnportedEnvelope::new(
        "rust-m1",
        "POST",
        "/v1/messages",
        "Route /v1/messages is not yet ported to rust-m1",
    );
    assert_eq!(ENGINE_ROUTE_UNPORTED_STATUS, 501);
    assert_roundtrip(
        &unported_full,
        &json!({
            "error": {
                "type": "not_implemented",
                "code": ENGINE_ROUTE_UNPORTED_CODE,
                "message": "Route /v1/messages is not yet ported to rust-m1",
                "engine": "rust-m1",
                "method": "POST",
                "path": "/v1/messages",
                "fallbackEngine": "ts",
            }
        }),
    );
    let unported_min = EngineRouteUnportedEnvelope {
        error: EngineRouteUnportedDetail {
            error_type: "not_implemented".to_owned(),
            code: ENGINE_ROUTE_UNPORTED_CODE.to_owned(),
            message: "Route not ported".to_owned(),
            engine: "rust-m1".to_owned(),
            method: "GET".to_owned(),
            path: "/v1/videos".to_owned(),
            fallback_engine: None,
        },
    };
    assert_fields_match_spec(
        "EngineRouteUnportedDetail",
        &serde_json::to_value(&unported_full.error).unwrap(),
        &serde_json::to_value(&unported_min.error).unwrap(),
    );
    assert_fields_match_spec(
        "EngineRouteUnportedEnvelope",
        &serde_json::to_value(&unported_full).unwrap(),
        &serde_json::to_value(&unported_min).unwrap(),
    );
}

#[test]
fn open_and_closed_schema_semantics_match_serde() {
    let live_ts_healthz = json!({
        "status": "ok",
        "service": "opencodex",
        "version": "2.100.0",
        "uptime": 5.5,
        "pid": 200,
        "port": 10100,
        "engine": "ts",
        "buildSha": null,
        "bootId": "boot-abc",
        "stateSchema": 1,
        "restartCapability": 1,
        "providerReloadCapability": 1,
        "asideSyncCapability": 1,
        "guiPairCapability": 1,
    });
    let parsed_healthz: HealthzResponse =
        serde_json::from_value(live_ts_healthz).expect("live TS healthz must deserialize");
    assert_eq!(parsed_healthz.build_sha, None);

    let live_ts_system_health = json!({
        "status": "ok",
        "service": "opencodex",
        "version": "2.100.0",
        "uptime": 5.5,
        "pid": 200,
        "spendLedger": { "ok": true },
        "homeLease": { "role": "owner" },
        "coreBrain": { "mode": "js" },
    });
    let parsed_sys: SystemHealthResponse = serde_json::from_value(live_ts_system_health)
        .expect("live TS system health must deserialize");
    assert_eq!(parsed_sys.pid, 200);

    let missing_build_sha = json!({
        "status": "ok",
        "service": "opencodex",
        "version": "2.100.0",
        "uptime": 1.0,
        "pid": 1,
        "port": 10100,
    });
    assert!(serde_json::from_value::<HealthzResponse>(missing_build_sha).is_err());

    let missing_management_url = json!({
        "service": "opencodex",
        "version": "2.100.0",
        "uptime": 1.0,
        "pid": 1,
        "port": 10100,
        "status": "ready",
        "protocol": 1,
        "minimumClientProtocol": 1,
        "features": [],
    });
    assert!(serde_json::from_value::<ReadyzResponse>(missing_management_url).is_err());

    let closed_with_extra = json!({
        "error": {
            "type": "not_found",
            "message": "nope",
            "unexpected": true,
        }
    });
    assert!(serde_json::from_value::<ApiErrorEnvelope>(closed_with_extra).is_err());

    let blocker_with_extra = json!({
        "kind": "version",
        "id": "rust-engine",
        "message": "blocked",
        "unexpected": 1,
    });
    assert!(serde_json::from_value::<EngineBlocker>(blocker_with_extra).is_err());
}

#[test]
fn emitter_is_deterministic_and_rejects_bigint() {
    let first = emit_bundle().expect("first emit");
    let second = emit_bundle().expect("second emit");
    assert_eq!(first, second);
    assert!(first.ts.contains_key("index.ts"));
    assert!(first.schemas.contains_key("contracts.schema.json"));

    assert!(assert_no_bigint("bad.ts", "export interface X { id: bigint; }\n").is_err());
    assert!(assert_no_bigint("bad.ts", "const n = BigInt(1);\n").is_err());
    assert!(assert_no_bigint("ok.ts", "export interface X { id: number; }\n").is_ok());
}

fn assert_dir_matches_exact(dir: &Path, expected: &BTreeMap<String, String>) {
    let mut actual_entries = BTreeSet::new();
    for entry in fs::read_dir(dir).unwrap_or_else(|err| panic!("read_dir {}: {err}", dir.display()))
    {
        let entry = entry.expect("dir entry");
        let name = entry.file_name().to_string_lossy().into_owned();
        let file_type = entry.file_type().expect("file_type");
        assert!(
            file_type.is_file(),
            "unexpected non-file entry in {}: {name}",
            dir.display()
        );
        actual_entries.insert(name);
    }
    let expected_entries: BTreeSet<String> = expected.keys().cloned().collect();
    assert_eq!(
        actual_entries,
        expected_entries,
        "generated file set drifted in {}",
        dir.display()
    );
    for (name, want) in expected {
        let path = dir.join(name);
        let raw = fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("read {}: {err}", path.display()));
        assert_eq!(
            raw.replace("\r\n", "\n"),
            *want,
            "checked-in generated artifact drifted: {}",
            path.display()
        );
    }
}

#[test]
fn checked_in_ts_and_schemas_match_emitter() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("repo root two levels above native/ocx-contracts");
    let bundle = emit_bundle().expect("emit bundle");
    assert_dir_matches_exact(&repo_root.join("src/generated/contracts"), &bundle.ts);
    assert_dir_matches_exact(&repo_root.join("schemas"), &bundle.schemas);
}
