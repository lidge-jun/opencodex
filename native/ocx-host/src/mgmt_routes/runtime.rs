//! Read-only `GET /api/system/runtime` (`ocx.system-runtime/1`) with exact TS
//! local vs remote scope projection and defense-in-depth sanitization
//! (`src/server/management/runtime-routes.ts`).

use std::path::Path;

use hyper::{Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::management::{BUILD_SHA, RespBody, VERSION, json_response};
use crate::mgmt_routes::MgmtRouteContext;
use crate::mgmt_routes::sanitize::{
    MAX_PASSIVE_JSON_BYTES, PassiveFileRead, clean_hex, clean_ident, clean_iso_timestamp,
    clean_semver, read_bounded_home_file, sanitize_output_tree,
};
use crate::mgmt_routes::system::{
    KNOWN_STORE_FORMATS, PROTOCOL_CONTRACT_VERSION, PersistedEngineRequest, SYSTEM_RUNTIME_SCHEMA,
    clean_role, read_home_lease_view, read_persisted_engine_request, read_state_manifest_summary,
    resolve_engine_blockers,
};
use crate::state::{HostState, now_iso8601_utc};

const WASM_RESPONSIBILITIES: [&str; 6] = [
    "protocol_sse",
    "protocol_turn_eval",
    "protocol_body_veto",
    "quota_parse",
    "pool_select",
    "circuit_breaker",
];

const UPDATE_PHASES: [&str; 12] = [
    "pre_snapshot",
    "pre_spawn",
    "activating",
    "swapped",
    "probation",
    "rolling_back",
    "recovery_required",
    "installed_pending_verification",
    "verified_committed",
    "committed",
    "cancelled",
    "closed",
];

const ROLLBACK_ELIGIBLE_PHASES: [&str; 4] = ["activating", "swapped", "probation", "rolling_back"];
const JOB_STATUSES: [&str; 4] = ["running", "restarting", "succeeded", "failed"];

/// `GET /api/system/runtime` — TS-exact read-only `ocx.system-runtime/1` with
/// local vs remote scope projection and zero paths/emails/tokens.
pub fn handle_system_runtime(ctx: &MgmtRouteContext<'_>) -> Response<RespBody> {
    let local = collect_runtime_local(ctx.state);
    let payload = if ctx.is_local_runtime_caller() {
        local
    } else {
        project_remote_runtime(&local)
    };
    json_response(StatusCode::OK, &sanitize_output_tree(payload))
}

fn collect_runtime_local(state: &HostState) -> Value {
    let role = clean_role(state.config.runtime_role.as_deref());
    let observed_at = now_iso8601_utc();
    let engine = collect_engine_section(state, role);
    let wasm = collect_wasm_section();
    let helpers = collect_helpers_section(&state.home_dir, role);
    let storage = collect_storage_section(&state.home_dir);
    let update = collect_update_section(&state.home_dir);

    let sections = json!({
        "engine": engine["status"],
        "wasm": wasm["status"],
        "helpers": helpers["status"],
        "storage": storage["status"],
        "update": update["status"],
    });
    let partial = sections
        .as_object()
        .is_some_and(|m| m.values().any(|v| v.as_str() == Some("error")));

    json!({
        "schema": SYSTEM_RUNTIME_SCHEMA,
        "schemaVersion": 1,
        "scope": "local",
        "source": "proxy",
        "observedAt": observed_at,
        "partial": partial,
        "sections": sections,
        "engine": engine,
        "wasm": wasm,
        "helpers": helpers,
        "storage": storage,
        "update": update,
    })
}

fn collect_engine_section(state: &HostState, role: &'static str) -> Value {
    let lease = read_home_lease_view(state);
    let lock_blocked = lease.engine_switch_blocked.is_some();
    let selection = match read_persisted_engine_request(&state.home_dir) {
        PersistedEngineRequest::Unavailable => json!({
            "status": "unavailable",
            "requested": null,
            "engine": null,
            "blockers": [],
        }),
        PersistedEngineRequest::DefaultTs => {
            let blockers = resolve_engine_blockers("ts", lock_blocked);
            json!({
                "status": "ok",
                "requested": "ts",
                "engine": "ts",
                "blockers": blockers.into_iter().map(|b| json!({"kind": b.kind, "id": b.id, "message": b.message})).collect::<Vec<_>>(),
            })
        }
        PersistedEngineRequest::Requested(req) => {
            let blockers = resolve_engine_blockers(&req, lock_blocked);
            let clean_req = clean_ident(Some(&req)).unwrap_or_else(|| "unknown".to_owned());
            json!({
                "status": "ok",
                "requested": clean_req,
                "engine": "ts",
                "blockers": blockers.into_iter().map(|b| json!({"kind": b.kind, "id": b.id, "message": b.message})).collect::<Vec<_>>(),
            })
        }
    };
    json!({
        "status": "ok",
        "active": {
            "engine": "ts",
            "version": clean_semver(Some(VERSION)),
            "buildSha": clean_hex(Some(BUILD_SHA), 40),
            "startedAt": state.started_at_iso(),
            "protocol": PROTOCOL_CONTRACT_VERSION,
            "runtimeRole": role,
        },
        "selection": selection,
        "homeLease": {
            "state": lease.state,
            "writerEpoch": lease.writer_epoch,
            "engineSwitchBlocked": lease.engine_switch_blocked,
        },
    })
}

fn collect_wasm_section() -> Value {
    json!({
        "status": "ok",
        "enabled": false,
        "loaded": false,
        "backend": "ts-fallback",
        "abiVersion": 1,
        "fallbackReason": "wasm_disabled",
        "manifest": {
            "status": "missing",
            "buildVersion": null,
            "buildCommit": null,
            "sha256": null,
            "artifactAbi": null,
        },
        "responsibilities": {
            "supported": WASM_RESPONSIBILITIES,
            "active": [],
        },
    })
}

fn collect_helpers_section(home_dir: &Path, role: &'static str) -> Value {
    let owned =
        match read_bounded_home_file(home_dir, &["owned-processes.json"], MAX_PASSIVE_JSON_BYTES) {
            PassiveFileRead::Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(obj)) => {
                    let entries = obj
                        .get("entries")
                        .or_else(|| obj.get("processes"))
                        .and_then(Value::as_array);
                    let mut acp = 0u64;
                    let mut ssh = 0u64;
                    let mut cli = 0u64;
                    let mut total = 0u64;
                    if let Some(list) = entries {
                        for item in list {
                            total += 1;
                            match item.get("kind").and_then(Value::as_str) {
                                Some("acp") => acp += 1,
                                Some("ssh") => ssh += 1,
                                Some("cli") => cli += 1,
                                _ => {}
                            }
                        }
                    }
                    json!({
                        "status": "tracked",
                        "blocked": false,
                        "total": total,
                        "acpCount": acp,
                        "sshCount": ssh,
                        "cliCount": cli,
                        "unconfirmedCount": 0,
                    })
                }
                _ => untracked_owned_processes(),
            },
            PassiveFileRead::Missing | PassiveFileRead::Unreadable => untracked_owned_processes(),
        };

    let remote_link =
        match read_bounded_home_file(home_dir, &["link", "links.json"], MAX_PASSIVE_JSON_BYTES) {
            PassiveFileRead::Missing => {
                let link_role = if role == "client" {
                    "child"
                } else {
                    "standalone"
                };
                json!({
                    "status": "ok",
                    "role": link_role,
                    "listenerState": "unknown",
                    "totalLinks": 0,
                    "ocxChildCount": 0,
                    "fullChildCount": 0,
                    "connectedCount": null,
                    "reconnectingCount": null,
                    "failedCount": null,
                })
            }
            PassiveFileRead::Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(obj)) => {
                    let links = obj
                        .get("links")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let mut ocx_child = 0u64;
                    let mut full_child = 0u64;
                    for link in links {
                        if link.get("childKind").and_then(Value::as_str) == Some("ephemeral") {
                            ocx_child += 1;
                        } else {
                            full_child += 1;
                        }
                    }
                    let link_role = if role == "client" {
                        "child"
                    } else if !links.is_empty() {
                        "home"
                    } else {
                        "standalone"
                    };
                    json!({
                        "status": "ok",
                        "role": link_role,
                        "listenerState": "unknown",
                        "totalLinks": links.len(),
                        "ocxChildCount": ocx_child,
                        "fullChildCount": full_child,
                        "connectedCount": null,
                        "reconnectingCount": null,
                        "failedCount": null,
                    })
                }
                _ => unavailable_remote_link(),
            },
            PassiveFileRead::Unreadable => unavailable_remote_link(),
        };

    json!({
        "status": "ok",
        "ownedProcesses": owned,
        "remoteLink": remote_link,
    })
}

fn untracked_owned_processes() -> Value {
    json!({
        "status": "untracked",
        "blocked": null,
        "total": null,
        "acpCount": null,
        "sshCount": null,
        "cliCount": null,
        "unconfirmedCount": null,
    })
}

fn unavailable_remote_link() -> Value {
    json!({
        "status": "unavailable",
        "role": "unknown",
        "listenerState": "unknown",
        "totalLinks": null,
        "ocxChildCount": null,
        "fullChildCount": null,
        "connectedCount": null,
        "reconnectingCount": null,
        "failedCount": null,
    })
}

fn collect_storage_section(home_dir: &Path) -> Value {
    let manifest = read_state_manifest_summary(home_dir);
    if manifest.status == "unknown" {
        return json!({
            "status": "error",
            "stateManifestSchema": null,
            "manifestStatus": "unknown",
            "writtenBy": { "version": null, "engine": null },
            "knownStoreCount": null,
            "recordedStoreCount": null,
            "formatVersions": null,
        });
    }
    let mut format_versions = Map::new();
    for (id, ver) in KNOWN_STORE_FORMATS {
        format_versions.insert(id.to_owned(), json!(ver));
    }
    json!({
        "status": "ok",
        "stateManifestSchema": manifest.schema,
        "manifestStatus": manifest.status,
        "writtenBy": {
            "version": manifest.written_by_version,
            "engine": manifest.written_by_engine,
        },
        "knownStoreCount": KNOWN_STORE_FORMATS.len(),
        "recordedStoreCount": manifest.recorded_store_count,
        "formatVersions": Value::Object(format_versions),
    })
}

fn collect_update_section(home_dir: &Path) -> Value {
    let channel = if VERSION.contains('-') {
        "preview"
    } else {
        "latest"
    };
    let job = match read_bounded_home_file(home_dir, &["update-job.json"], MAX_PASSIVE_JSON_BYTES) {
        PassiveFileRead::Missing => {
            json!({ "status": "idle", "targetVersion": null, "updatedAt": null })
        }
        PassiveFileRead::Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(obj)) => {
                let st = obj
                    .get("status")
                    .and_then(Value::as_str)
                    .filter(|s| JOB_STATUSES.contains(s))
                    .unwrap_or("unknown");
                json!({
                    "status": st,
                    "targetVersion": clean_semver(obj.get("latestVersion").and_then(Value::as_str)),
                    "updatedAt": clean_iso_timestamp(obj.get("updatedAt").and_then(Value::as_str)),
                })
            }
            _ => json!({ "status": "unknown", "targetVersion": null, "updatedAt": null }),
        },
        PassiveFileRead::Unreadable => {
            json!({ "status": "unknown", "targetVersion": null, "updatedAt": null })
        }
    };
    let rollback = match read_bounded_home_file(
        home_dir,
        &["update", "journal.json"],
        MAX_PASSIVE_JSON_BYTES,
    ) {
        PassiveFileRead::Missing => json!({
            "journalStatus": "absent",
            "phase": null,
            "eligible": false,
            "reason": "journal-absent",
        }),
        PassiveFileRead::Unreadable => json!({
            "journalStatus": "unreadable",
            "phase": null,
            "eligible": null,
            "reason": null,
        }),
        PassiveFileRead::Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(obj)) => {
                let raw_phase = obj.get("phase").and_then(Value::as_str);
                let phase = raw_phase
                    .filter(|p| UPDATE_PHASES.contains(p))
                    .unwrap_or("unknown");
                let kind_ok = obj.get("kind").and_then(Value::as_str) == Some("update");
                let schema_ok = obj.get("schema").and_then(Value::as_u64) == Some(1);
                let eligible = kind_ok
                    && schema_ok
                    && raw_phase.is_some_and(|p| ROLLBACK_ELIGIBLE_PHASES.contains(&p));
                json!({
                    "journalStatus": "known",
                    "phase": phase,
                    "eligible": eligible,
                    "reason": if eligible { "journal-phase" } else { "journal-not-rollback-eligible" },
                })
            }
            _ => json!({
                "journalStatus": "malformed",
                "phase": null,
                "eligible": null,
                "reason": null,
            }),
        },
    };
    json!({
        "status": "ok",
        "installer": "standalone",
        "channel": channel,
        "job": job,
        "rollback": rollback,
    })
}

fn project_remote_runtime(local: &Value) -> Value {
    let blocker_count = if local["engine"]["selection"]["status"] == "ok" {
        local["engine"]["selection"]["blockers"]
            .as_array()
            .map(|a| json!(a.len()))
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    json!({
        "schema": local["schema"],
        "schemaVersion": local["schemaVersion"],
        "scope": "remote",
        "source": local["source"],
        "observedAt": local["observedAt"],
        "partial": local["partial"],
        "sections": local["sections"],
        "engine": {
            "status": local["engine"]["status"],
            "active": {
                "engine": local["engine"]["active"]["engine"],
                "version": local["engine"]["active"]["version"],
                "buildSha": local["engine"]["active"]["buildSha"],
                "startedAt": local["engine"]["active"]["startedAt"],
                "runtimeRole": local["engine"]["active"]["runtimeRole"],
            },
            "selection": {
                "status": local["engine"]["selection"]["status"],
                "engine": local["engine"]["selection"]["engine"],
                "blockerCount": blocker_count,
            },
        },
        "wasm": {
            "status": local["wasm"]["status"],
            "enabled": local["wasm"]["enabled"],
            "backend": local["wasm"]["backend"],
            "abiVersion": local["wasm"]["abiVersion"],
        },
        "helpers": {
            "status": local["helpers"]["status"],
            "remoteLinkRole": local["helpers"]["remoteLink"]["role"],
            "remoteLinkListenerState": local["helpers"]["remoteLink"]["listenerState"],
        },
        "storage": {
            "status": local["storage"]["status"],
            "stateManifestSchema": local["storage"]["stateManifestSchema"],
            "manifestStatus": local["storage"]["manifestStatus"],
        },
        "update": {
            "status": local["update"]["status"],
            "jobStatus": local["update"]["job"]["status"],
            "rollbackEligible": local["update"]["rollback"]["eligible"],
        },
    })
}
