//! P13-29: Client Integrations 4-Step Journaled Protocol Routes (34 + 3 routes).
//!
//! Covers:
//! - File integrations (`integration-routes`, 12 routes)
//! - Native integrations (`native-integration-routes`, 5 routes)
//! - Cursor integrations (`cursor-integration-routes`, 2 routes)
//! - Aside profile integrations (`aside-profile-routes`, 14 routes)
//! - Hermes profile integrations (`hermes-profile-routes`, 1 route)
//! - Gateway clients (`gateway-client-routes`, 3 routes)
//!
//! All file-mutating operations run through `IntegrationJournalCoordinator::execute_four_step`
//! (1. `client.prepare` -> 2. host journal intent + snapshot metadata -> 3. `client.apply` ->
//! 4. host completion). Worker NEVER touches `ocx.db`. Disabling delegates `operation: "disable"`
//! so ONLY OpenCodex-owned entries are removed.

use std::path::PathBuf;

use hyper::{Method, Response, StatusCode};
use serde_json::{Value, json};

use crate::management::{RespBody, json_response};
use crate::worker_client::WorkerOp;

use super::integrations_journal::{FourStepRequest, OperationKind};
use super::integrations_recovery::four_step_error_response;
use super::safe_io::{
    INTEGRATION_CLIENT_IDS, is_valid_integration_client_id, is_valid_op_id, sanitize_public_error,
};
use super::{
    Batch3Request, Batch3Services, parse_json_object_body, parse_optional_json_object_body,
    percent_decode, worker_error_to_response,
};

pub fn owns_route(method: &Method, path: &str) -> bool {
    let m = method.as_str();
    match (m, path) {
        // File integrations (12)
        ("GET", "/api/client-integrations")
        | ("GET", "/api/client-integrations/journal")
        | ("DELETE", "/api/client-integrations/journal")
        | ("POST", "/api/client-integrations/restore")
        | ("POST", "/api/client-integrations/preview")
        | ("POST", "/api/client-integrations/recover")
        | ("POST", "/api/client-integrations/restore/preview")
        | ("POST", "/api/client-integrations/commandcode/restore")
        | ("POST", "/api/client-integrations/commandcode/restore/preview")
        | ("POST", "/api/client-integrations/pi/sync")
        // Native integrations (5)
        | ("GET", "/api/native-integrations")
        | ("PUT", "/api/native-integrations/claude")
        | ("PUT", "/api/native-integrations/claude-desktop")
        | ("PUT", "/api/native-integrations/codex")
        | ("PUT", "/api/native-integrations/grok")
        // Cursor integrations (2)
        | ("GET", "/api/native-integrations/cursor")
        | ("GET", "/api/native-integrations/cursor/local-installer")
        // Aside profile fixed routes (7)
        | ("GET", "/api/client-integrations/aside")
        | ("PUT", "/api/client-integrations/aside")
        | ("GET", "/api/client-integrations/aside/profiles")
        | ("PUT", "/api/client-integrations/aside/profiles")
        | ("POST", "/api/client-integrations/aside/sync")
        | ("GET", "/api/client-integrations/aside/profiles/journal")
        | ("DELETE", "/api/client-integrations/aside/profiles/journal")
        // Hermes profiles (1)
        | ("GET", "/api/client-integrations/hermes/profiles")
        // Gateway clients collection (1)
        | ("GET", "/api/gateway-clients") => true,
        _ => {
            if super::integrations_native_aside::parse_aside_profile_subroute(m, path).is_some() {
                return true;
            }
            if super::integrations_native_aside::parse_gateway_action_route(m, path).is_some() {
                return true;
            }
            if matches!(m, "GET" | "PUT") && parse_single_client_path(path).is_some() {
                return true;
            }
            false
        }
    }
}

pub async fn try_dispatch(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Option<Response<RespBody>> {
    let m = req.method.as_str();
    let path = req.path.as_str();

    // Aside profile routes MUST match before generic `/api/client-integrations/{clientId}`.
    if path == "/api/client-integrations/aside"
        || path.starts_with("/api/client-integrations/aside/")
    {
        return Some(super::integrations_native_aside::handle_aside_routes(services, req).await);
    }
    if path == "/api/client-integrations/hermes/profiles" && m == "GET" {
        return Some(super::integrations_native_aside::handle_hermes_profiles_get(services, req));
    }

    match (m, path) {
        ("GET", "/api/client-integrations") => Some(handle_list_integrations(services)),
        ("GET", "/api/client-integrations/journal") => {
            Some(handle_journal_list(services, req, None))
        }
        ("DELETE", "/api/client-integrations/journal") => {
            Some(handle_journal_delete(services, req, None))
        }
        ("POST", "/api/client-integrations/preview") => {
            Some(handle_preview(services, req, None, None).await)
        }
        ("POST", "/api/client-integrations/restore") => {
            Some(handle_restore(services, req, None, None).await)
        }
        ("POST", "/api/client-integrations/restore/preview") => {
            Some(handle_restore_preview(services, req, None).await)
        }
        ("POST", "/api/client-integrations/recover") => {
            Some(handle_recover(services, req, None).await)
        }
        ("POST", "/api/client-integrations/commandcode/restore") => {
            Some(handle_restore(services, req, Some("commandcode"), None).await)
        }
        ("POST", "/api/client-integrations/commandcode/restore/preview") => {
            Some(handle_restore_preview(services, req, Some("commandcode")).await)
        }
        ("POST", "/api/client-integrations/pi/sync") => Some(handle_pi_sync(services, req).await),
        ("GET", "/api/native-integrations") => Some(
            super::integrations_native_aside::handle_native_list(services),
        ),
        ("PUT", "/api/native-integrations/claude") => Some(
            super::integrations_native_aside::handle_native_toggle(services, req, "claude").await,
        ),
        ("PUT", "/api/native-integrations/claude-desktop") => Some(
            super::integrations_native_aside::handle_native_toggle(services, req, "claude-desktop")
                .await,
        ),
        ("PUT", "/api/native-integrations/codex") => Some(
            super::integrations_native_aside::handle_native_toggle(services, req, "codex").await,
        ),
        ("PUT", "/api/native-integrations/grok") => Some(
            super::integrations_native_aside::handle_native_toggle(services, req, "grok").await,
        ),
        ("GET", "/api/native-integrations/cursor") => {
            Some(super::integrations_native_aside::handle_cursor_get(req))
        }
        ("GET", "/api/native-integrations/cursor/local-installer") => {
            Some(super::integrations_native_aside::handle_cursor_local_installer(req))
        }
        ("GET", "/api/gateway-clients") => {
            Some(super::integrations_native_aside::handle_gateway_list(req))
        }
        _ => {
            if let Some((id, action)) =
                super::integrations_native_aside::parse_gateway_action_route(m, path)
            {
                return Some(
                    super::integrations_native_aside::handle_gateway_action(
                        services, req, id, action,
                    )
                    .await,
                );
            }
            if let Some(client_id) = parse_single_client_path(path) {
                return match m {
                    "GET" => Some(handle_get_single_client(services, &client_id)),
                    "PUT" => Some(handle_put_single_client(services, req, &client_id, None).await),
                    _ => None,
                };
            }
            None
        }
    }
}

fn parse_single_client_path(path: &str) -> Option<String> {
    let tail = path.strip_prefix("/api/client-integrations/")?;
    if tail.is_empty() || tail.contains('/') {
        return None;
    }
    if matches!(
        tail,
        "journal" | "restore" | "preview" | "recover" | "aside"
    ) {
        return None;
    }
    percent_decode(tail)
}

fn handle_list_integrations(services: &Batch3Services) -> Response<RespBody> {
    let records = services.journal.read_ts_ownership_records(None);
    let clients: Vec<Value> = INTEGRATION_CLIENT_IDS
        .iter()
        .map(|cid| {
            let owned = records.get(*cid).is_some_and(|v| !v.is_null());
            json!({
                "clientId": cid,
                "state": if owned { "current" } else { "absent" },
                "safetyState": if owned { "current" } else { "absent" },
                "installed": owned,
            })
        })
        .collect();
    json_response(StatusCode::OK, &json!({ "clients": clients }))
}

pub(super) fn handle_get_single_client(
    services: &Batch3Services,
    client_id: &str,
) -> Response<RespBody> {
    if !is_valid_integration_client_id(client_id) {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": format!("unknown integration client: {client_id}"), "code": "unknown_client" }),
        );
    }
    let records = services.journal.read_ts_ownership_records(None);
    let owned = records.get(client_id).is_some_and(|v| !v.is_null());
    json_response(
        StatusCode::OK,
        &json!({
            "clientId": client_id,
            "state": if owned { "current" } else { "absent" },
            "safetyState": if owned { "current" } else { "absent" },
            "installed": owned,
        }),
    )
}

pub(super) async fn handle_put_single_client(
    services: &Batch3Services,
    req: &Batch3Request,
    client_id: &str,
    forced_store: Option<PathBuf>,
) -> Response<RespBody> {
    if !is_valid_integration_client_id(client_id) {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": format!("unknown integration client: {client_id}"), "code": "unknown_client" }),
        );
    }
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "enabled must be a boolean" }),
        );
    };
    let overwrite = body
        .get("overwrite")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let models = body
        .get("models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let operation = if !enabled {
        OperationKind::Disable
    } else if overwrite {
        OperationKind::Overwrite
    } else {
        OperationKind::Apply
    };
    let fs_req = FourStepRequest {
        client_id: client_id.to_owned(),
        operation,
        port: req.listen_port,
        models,
        home: Some(services.client_home.to_string_lossy().into_owned()),
        env: Some(services.effective_worker_env()),
        store_root: forced_store.unwrap_or_else(|| services.journal.integrations_dir()),
        op_id: None,
        confirm_drift: None,
    };
    match services
        .journal
        .execute_four_step(services.worker.as_ref(), &fs_req, req.cancel.clone())
        .await
    {
        Ok(done) => json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "clientId": done.client_id,
                "intentId": done.intent_id,
                "changed": done.worker_result.get("changed").and_then(Value::as_bool).unwrap_or(true),
                "outcome": done.worker_result.get("outcome").cloned().unwrap_or_else(|| json!("applied")),
                "opId": done.worker_result.get("opId").cloned().unwrap_or(Value::Null),
                "state": done.worker_result.get("state").cloned().unwrap_or_else(|| json!(if enabled { "current" } else { "absent" })),
                "backupSnapshot": done.backup_snapshot,
            }),
        ),
        Err(err) => four_step_error_response(client_id, &err),
    }
}

pub(super) fn handle_journal_list(
    services: &Batch3Services,
    req: &Batch3Request,
    forced_store: Option<PathBuf>,
) -> Response<RespBody> {
    let client_filter = req.query_param("client");
    if let Some(ref cid) = client_filter
        && !is_valid_integration_client_id(cid)
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid client filter", "code": "invalid_client" }),
        );
    }
    let limit = req
        .query_param("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(50)
        .clamp(1, 500);
    let all_rows = match services.journal.try_list_ts_journal_operations(
        client_filter.as_deref(),
        usize::MAX,
        forced_store.as_deref(),
    ) {
        Ok(r) => r,
        Err(err) => return four_step_error_response("journal", &err),
    };
    let mut newest_seen = std::collections::HashSet::new();
    let operations: Vec<Value> = all_rows
        .into_iter()
        .take(limit)
        .map(|row| {
            let is_newest = newest_seen.insert(row.client_id.clone());
            json!({
                "opId": row.op_id,
                "clientId": row.client_id,
                "kind": row.kind,
                "at": row.at,
                "configPath": sanitize_public_error(&row.config_path),
                "snapshot": row.snapshot.kind_label(),
                "undoable": !matches!(row.snapshot, super::integrations_journal::SnapshotRef::Expired),
                "deletable": !is_newest,
            })
        })
        .collect();
    json_response(StatusCode::OK, &json!({ "operations": operations }))
}

pub(super) fn handle_journal_delete(
    services: &Batch3Services,
    req: &Batch3Request,
    forced_store: Option<PathBuf>,
) -> Response<RespBody> {
    let op_id = req.query_param("opId").or_else(|| {
        parse_optional_json_object_body(&req.body)
            .ok()
            .and_then(|b| b.get("opId").and_then(Value::as_str).map(ToOwned::to_owned))
    });
    let Some(op_id) = op_id else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "opId is required", "code": "invalid_op_id" }),
        );
    };
    if !is_valid_op_id(&op_id) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid opId", "code": "invalid_op_id" }),
        );
    }
    // Fail closed on unreadable/symlink journal, scan full bounded log, reject missing opId (404),
    // and protect newest live operation per client (409 integration_journal_newest_protected).
    let existing_rows = match services.journal.try_list_ts_journal_operations(
        None,
        usize::MAX,
        forced_store.as_deref(),
    ) {
        Ok(r) => r,
        Err(err) => return four_step_error_response("journal", &err),
    };
    let Some(target) = existing_rows.iter().find(|r| r.op_id == op_id) else {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({
                "error": "journal operation not found",
                "code": "integration_journal_not_found",
            }),
        );
    };
    let newest_for_client = existing_rows
        .iter()
        .find(|r| r.client_id == target.client_id);
    if newest_for_client.is_some_and(|newest| newest.op_id == op_id) {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "error": "the newest operation for this client cannot be deleted",
                "code": "integration_journal_newest_protected",
                "clientId": target.client_id,
            }),
        );
    }
    match services.journal.retire_ts_journal_operation(
        &op_id,
        req.principal_label(),
        forced_store.as_deref(),
    ) {
        Ok(()) => json_response(StatusCode::OK, &json!({ "ok": true, "opId": op_id })),
        Err(err) => four_step_error_response("journal", &err),
    }
}

pub(super) async fn handle_preview(
    services: &Batch3Services,
    req: &Batch3Request,
    forced_client: Option<&str>,
    forced_store: Option<PathBuf>,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let client_id = forced_client
        .map(ToOwned::to_owned)
        .or_else(|| {
            body.get("clientId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .unwrap_or_default();
    if !is_valid_integration_client_id(&client_id) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "valid clientId is required" }),
        );
    }
    let operation = body
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("apply");
    let models = body
        .get("models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let store_root = forced_store.unwrap_or_else(|| services.journal.integrations_dir());
    match services
        .worker
        .call(
            WorkerOp::ClientPrepare,
            json!({
                "mode": "integration",
                "clientId": client_id,
                "operation": operation,
                "port": req.listen_port,
                "models": models,
                "home": services.client_home.to_string_lossy(),
                "env": services.effective_worker_env(),
                "storeRoot": store_root.to_string_lossy(),
            }),
            None,
            req.cancel.clone(),
        )
        .await
    {
        Ok(res) => json_response(StatusCode::OK, &res.result),
        Err(err) => worker_error_to_response(&err),
    }
}

async fn handle_restore_preview(
    services: &Batch3Services,
    req: &Batch3Request,
    forced_client: Option<&str>,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let client_id = forced_client
        .map(ToOwned::to_owned)
        .or_else(|| {
            body.get("clientId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .unwrap_or_default();
    let Some(op_id) = body.get("opId").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "opId is required" }),
        );
    };
    if !is_valid_integration_client_id(&client_id) || !is_valid_op_id(op_id) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid clientId or opId" }),
        );
    }
    match services
        .worker
        .call(
            WorkerOp::ClientPrepare,
            json!({
                "mode": "integration",
                "clientId": client_id,
                "operation": "restore",
                "opId": op_id,
                "confirmDrift": body.get("confirmDrift").and_then(Value::as_bool).unwrap_or(false),
                "port": req.listen_port,
                "models": [],
                "home": services.client_home.to_string_lossy(),
                "env": services.effective_worker_env(),
                "storeRoot": services.journal.integrations_dir().to_string_lossy(),
            }),
            None,
            req.cancel.clone(),
        )
        .await
    {
        Ok(res) => json_response(StatusCode::OK, &res.result),
        Err(err) => worker_error_to_response(&err),
    }
}

pub(super) async fn handle_restore(
    services: &Batch3Services,
    req: &Batch3Request,
    forced_client: Option<&str>,
    forced_store: Option<PathBuf>,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let client_id = forced_client
        .map(ToOwned::to_owned)
        .or_else(|| {
            body.get("clientId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .unwrap_or_default();
    let Some(op_id) = body.get("opId").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "opId is required" }),
        );
    };
    if !is_valid_integration_client_id(&client_id) || !is_valid_op_id(op_id) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid clientId or opId" }),
        );
    }
    let fs_req = FourStepRequest {
        client_id: client_id.clone(),
        operation: OperationKind::Restore,
        port: req.listen_port,
        models: Vec::new(),
        home: Some(services.client_home.to_string_lossy().into_owned()),
        env: Some(services.effective_worker_env()),
        store_root: forced_store.unwrap_or_else(|| services.journal.integrations_dir()),
        op_id: Some(op_id.to_owned()),
        confirm_drift: body.get("confirmDrift").and_then(Value::as_bool),
    };
    match services
        .journal
        .execute_four_step(services.worker.as_ref(), &fs_req, req.cancel.clone())
        .await
    {
        Ok(done) => json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "clientId": done.client_id,
                "intentId": done.intent_id,
                "outcome": done.worker_result.get("outcome").cloned().unwrap_or_else(|| json!("applied")),
            }),
        ),
        Err(err) => four_step_error_response(&client_id, &err),
    }
}

pub(super) async fn handle_recover(
    services: &Batch3Services,
    req: &Batch3Request,
    forced_store: Option<PathBuf>,
) -> Response<RespBody> {
    let store_root = forced_store.unwrap_or_else(|| services.journal.integrations_dir());
    let home = services.client_home.to_string_lossy().into_owned();
    let env = services.effective_worker_env();
    match services
        .journal
        .recover_interrupted_intents(
            services.worker.as_ref(),
            req.listen_port,
            Some(&home),
            Some(&env),
            &store_root,
            req.cancel.clone(),
        )
        .await
    {
        Ok(actions) => json_response(
            StatusCode::OK,
            &json!({ "ok": true, "recovered": actions.len(), "actions": actions }),
        ),
        Err(err) => four_step_error_response("recover", &err),
    }
}

async fn handle_pi_sync(services: &Batch3Services, req: &Batch3Request) -> Response<RespBody> {
    let body = match parse_optional_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let models = body
        .get("models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let fs_req = FourStepRequest {
        client_id: "pi".to_owned(),
        operation: OperationKind::Apply,
        port: req.listen_port,
        models,
        home: Some(services.client_home.to_string_lossy().into_owned()),
        env: Some(services.effective_worker_env()),
        store_root: services.journal.integrations_dir(),
        op_id: None,
        confirm_drift: None,
    };
    match services
        .journal
        .execute_four_step(services.worker.as_ref(), &fs_req, req.cancel.clone())
        .await
    {
        Ok(done) => json_response(
            StatusCode::OK,
            &json!({ "ok": true, "clientId": "pi", "intentId": done.intent_id, "result": done.worker_result }),
        ),
        Err(err) => four_step_error_response("pi", &err),
    }
}
