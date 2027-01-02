#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use ocx_contracts::spec::{ALL_MODULES, EnumSpec, ObjectSpec};
use ocx_contracts::{
    ApiErrorDetail, ApiErrorEnvelope, ENGINE_ROUTE_UNPORTED_CODE, ENGINE_ROUTE_UNPORTED_STATUS,
    EngineBlocker, EngineBlockerKind, EngineIdentity, EngineKind, EngineRouteUnportedDetail,
    EngineRouteUnportedEnvelope, EngineSelection, EngineSelectionResponse, HealthStatus,
    HealthzResponse, ManagementErrorEnvelope, ReadyzResponse, ReadyzStatus, SystemHealthResponse,
    assert_no_bigint, emit_bundle,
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
