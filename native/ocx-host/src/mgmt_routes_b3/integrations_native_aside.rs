//! P13-29: Native, Cursor, Hermes, Aside Profile & Gateway Client integration routes.

use hyper::{Response, StatusCode};
use serde_json::{Value, json};

use crate::management::{RespBody, json_response};
use crate::worker_client::WorkerOp;

use super::integrations::{
    handle_get_single_client, handle_journal_delete, handle_journal_list, handle_preview,
    handle_put_single_client, handle_recover, handle_restore,
};
use super::integrations_journal::{FourStepRequest, OperationKind};
use super::integrations_recovery::four_step_error_response;
use super::safe_io::{
    GATEWAY_CLIENT_IDS, NATIVE_INTEGRATION_CLIENT_IDS, is_valid_gateway_client_id,
    is_valid_native_integration_client_id, parse_aside_profile_id,
};
use super::{
    Batch3Request, Batch3Services, parse_json_object_body, parse_optional_json_object_body,
    worker_error_to_response,
};

const CURSOR_GUIDE_URL: &str =
    "https://lidge-jun.github.io/opencodex/guides/cursor-private-inference/";

pub(super) fn handle_native_list(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let clients: Vec<Value> = NATIVE_INTEGRATION_CLIENT_IDS
        .iter()
        .map(|cid| {
            let desired = match *cid {
                "claude" => st.claude_code_enabled,
                _ => false,
            };
            json!({
                "clientId": cid,
                "state": if desired { "current" } else { "absent" },
                "unifiedState": if desired { "connected" } else { "not_connected" },
                "safetyState": if desired { "current" } else { "absent" },
                "installed": true,
                "desiredEnabled": desired,
                "disableBlocked": Value::Null,
            })
        })
        .collect();
    json_response(StatusCode::OK, &json!({ "clients": clients }))
}

pub(super) async fn handle_native_toggle(
    services: &Batch3Services,
    req: &Batch3Request,
    client_id: &str,
) -> Response<RespBody> {
    if !is_valid_native_integration_client_id(client_id) {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "unknown native integration" }),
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
    let worker_res = match (client_id, enabled) {
        ("codex", true) => {
            services
                .worker
                .call(
                    WorkerOp::CodexSettingsApply,
                    json!({ "target": "config-inject", "port": req.listen_port, "explicitConnect": true }),
                    None,
                    req.cancel.clone(),
                )
                .await
        }
        ("codex", false) => {
            services
                .worker
                .call(
                    WorkerOp::RoutingRestore,
                    json!({ "targets": ["codex"], "revalidateDesiredState": true }),
                    None,
                    req.cancel.clone(),
                )
                .await
        }
        ("grok", false) => {
            services
                .worker
                .call(
                    WorkerOp::RoutingRestore,
                    json!({ "targets": ["grok"] }),
                    None,
                    req.cancel.clone(),
                )
                .await
        }
        _ => {
            let target = services
                .client_home
                .join(format!(".{client_id}"))
                .join("settings.json")
                .to_string_lossy()
                .into_owned();
            let prep = match services
                .worker
                .call(
                    WorkerOp::ClientPrepare,
                    json!({ "mode": "file-cas", "targetPath": target, "format": "json", "jsonPatch": { "opencodexEnabled": enabled } }),
                    None,
                    req.cancel.clone(),
                )
                .await
            {
                Ok(ok) => ok,
                Err(err) => return worker_error_to_response(&err),
            };
            let existed = prep
                .result
                .pointer("/preImage/existed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let sha = prep
                .result
                .pointer("/preImage/sha256")
                .cloned()
                .unwrap_or(Value::Null);
            services
                .worker
                .call(
                    WorkerOp::ClientApply,
                    json!({
                        "mode": "file-cas",
                        "targetPath": target,
                        "format": "json",
                        "jsonPatch": { "opencodexEnabled": enabled },
                        "expectedExisted": existed,
                        "expectedPreImageSha256": sha,
                    }),
                    None,
                    req.cancel.clone(),
                )
                .await
        }
    };
    match worker_res {
        Ok(done) => json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "clientId": client_id,
                "changed": done.result.get("changed").and_then(Value::as_bool).unwrap_or(true),
                "state": if enabled { "current" } else { "absent" },
                "desiredEnabled": enabled,
                "message": "native integration updated via file-editor worker",
            }),
        ),
        Err(err) => worker_error_to_response(&err),
    }
}

pub(super) fn handle_cursor_get(req: &Batch3Request) -> Response<RespBody> {
    json_response(
        StatusCode::OK,
        &json!({
            "state": "not_connected",
            "unifiedState": "not_connected",
            "safetyState": "absent",
            "privateInference": { "installed": false, "path": Value::Null, "version": Value::Null },
            "regularCursor": { "installed": false, "path": Value::Null },
            "gateway": {
                "baseUrl": format!("http://127.0.0.1:{}/v1", req.listen_port),
                "apiKeyMode": "placeholder",
                "placeholder": "opencodex-loopback",
            },
            "lastSeen": Value::Null,
            "effortTable": { "source": "static", "version": Value::Null, "families": Value::Null },
            "models": [],
            "guideUrl": CURSOR_GUIDE_URL,
        }),
    )
}

pub(super) fn handle_cursor_local_installer(req: &Batch3Request) -> Response<RespBody> {
    json_response(
        StatusCode::OK,
        &json!({
            "available": false,
            "gatewayBaseUrl": format!("http://127.0.0.1:{}/v1", req.listen_port),
            "guideUrl": CURSOR_GUIDE_URL,
        }),
    )
}

pub(super) fn handle_hermes_profiles_get(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    if req.query.as_deref().is_some_and(|q| !q.is_empty()) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({
                "error": "The profile list takes no selectors",
                "code": "invalid_hermes_profile",
                "clientId": "hermes",
            }),
        );
    }
    let records = services.journal.read_ts_ownership_records(None);
    let owned = records.get("hermes").is_some_and(|v| !v.is_null());
    json_response(
        StatusCode::OK,
        &json!({
            "profiles": [{
                "clientId": "hermes",
                "hermesProfile": "default",
                "state": if owned { "current" } else { "absent" },
                "installed": owned,
            }]
        }),
    )
}

pub(super) async fn handle_aside_routes(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let m = req.method.as_str();
    let path = req.path.as_str();
    match (m, path) {
        ("GET", "/api/client-integrations/aside") => handle_get_single_client(services, "aside"),
        ("PUT", "/api/client-integrations/aside") => {
            handle_put_single_client(services, req, "aside", None).await
        }
        ("GET", "/api/client-integrations/aside/profiles") => json_response(
            StatusCode::OK,
            &json!({ "clientId": "aside", "profiles": [] }),
        ),
        ("PUT", "/api/client-integrations/aside/profiles") => {
            handle_put_single_client(services, req, "aside", None).await
        }
        ("POST", "/api/client-integrations/aside/sync") => {
            let fs_req = FourStepRequest {
                client_id: "aside".to_owned(),
                operation: OperationKind::Apply,
                port: req.listen_port,
                models: Vec::new(),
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
                    &json!({ "ok": true, "clientId": "aside", "intentId": done.intent_id }),
                ),
                Err(err) => four_step_error_response("aside", &err),
            }
        }
        ("GET", "/api/client-integrations/aside/profiles/journal") => {
            handle_journal_list(services, req, None)
        }
        ("DELETE", "/api/client-integrations/aside/profiles/journal") => {
            handle_journal_delete(services, req, None)
        }
        _ => {
            let Some((raw_id, action)) = parse_aside_profile_subroute(m, path) else {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "Invalid Aside profile path", "code": "invalid_aside_profile" }),
                );
            };
            let Some(profile_id) = parse_aside_profile_id(&raw_id) else {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({
                        "error": "profile must be a nonnegative integer account ID",
                        "code": "invalid_aside_profile",
                        "clientId": "aside",
                    }),
                );
            };
            let profile_store = services
                .journal
                .integrations_dir()
                .join("aside-profiles")
                .join(profile_id.to_string());
            match action {
                AsideSubAction::GetProfile => json_response(
                    StatusCode::OK,
                    &json!({ "clientId": "aside", "profileId": profile_id, "state": "absent" }),
                ),
                AsideSubAction::PutProfile => {
                    handle_put_single_client(services, req, "aside", Some(profile_store)).await
                }
                AsideSubAction::GetJournal => {
                    handle_journal_list(services, req, Some(profile_store))
                }
                AsideSubAction::DeleteJournal => {
                    handle_journal_delete(services, req, Some(profile_store))
                }
                AsideSubAction::Preview => {
                    handle_preview(services, req, Some("aside"), Some(profile_store)).await
                }
                AsideSubAction::Recover => handle_recover(services, req, Some(profile_store)).await,
                AsideSubAction::Restore => {
                    handle_restore(services, req, Some("aside"), Some(profile_store)).await
                }
            }
        }
    }
}

pub(super) fn handle_gateway_list(req: &Batch3Request) -> Response<RespBody> {
    let clients: Vec<Value> = GATEWAY_CLIENT_IDS
        .iter()
        .map(|id| {
            json!({
                "id": id,
                "connected": false,
                "target": format!("http://127.0.0.1:{}", req.listen_port),
            })
        })
        .collect();
    json_response(StatusCode::OK, &json!({ "clients": clients }))
}

pub(super) async fn handle_gateway_action(
    services: &Batch3Services,
    req: &Batch3Request,
    id: String,
    action: &str,
) -> Response<RespBody> {
    if !is_valid_gateway_client_id(&id) {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({
                "ok": false,
                "code": "unknown-client",
                "message": format!("Unknown gateway client \"{id}\""),
            }),
        );
    }
    if action == "connect" {
        let body = match parse_optional_json_object_body(&req.body) {
            Ok(b) => b,
            Err(resp) => return resp,
        };
        if id == "agy" && body.contains_key("model") {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({
                    "ok": false,
                    "code": "invalid-body",
                    "message": "model is only supported by Antigravity connect.",
                }),
            );
        }
    }
    let target = services
        .client_home
        .join(format!(".{id}"))
        .join("gateway.json")
        .to_string_lossy()
        .into_owned();
    let patch = json!({ "connected": action == "connect", "port": req.listen_port });
    let prep = match services
        .worker
        .call(
            WorkerOp::ClientPrepare,
            json!({ "mode": "file-cas", "targetPath": target, "format": "json", "jsonPatch": patch }),
            None,
            req.cancel.clone(),
        )
        .await
    {
        Ok(ok) => ok,
        Err(err) => return worker_error_to_response(&err),
    };
    let existed = prep
        .result
        .pointer("/preImage/existed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let sha = prep
        .result
        .pointer("/preImage/sha256")
        .cloned()
        .unwrap_or(Value::Null);
    match services
        .worker
        .call(
            WorkerOp::ClientApply,
            json!({
                "mode": "file-cas",
                "targetPath": target,
                "format": "json",
                "jsonPatch": patch,
                "expectedExisted": existed,
                "expectedPreImageSha256": sha,
            }),
            None,
            req.cancel.clone(),
        )
        .await
    {
        Ok(_) => json_response(
            StatusCode::OK,
            &json!({ "ok": true, "id": id, "action": action }),
        ),
        Err(err) => worker_error_to_response(&err),
    }
}

#[derive(Debug, Clone, Copy)]
pub(super) enum AsideSubAction {
    GetProfile,
    PutProfile,
    GetJournal,
    DeleteJournal,
    Preview,
    Recover,
    Restore,
}

pub(super) fn parse_aside_profile_subroute(
    method: &str,
    path: &str,
) -> Option<(String, AsideSubAction)> {
    let rest = path.strip_prefix("/api/client-integrations/aside/profiles/")?;
    if rest == "journal" {
        return None;
    }
    let parts: Vec<&str> = rest.split('/').collect();
    match (method, parts.as_slice()) {
        ("GET", [id]) => Some(((*id).to_owned(), AsideSubAction::GetProfile)),
        ("PUT", [id]) => Some(((*id).to_owned(), AsideSubAction::PutProfile)),
        ("GET", [id, "journal"]) => Some(((*id).to_owned(), AsideSubAction::GetJournal)),
        ("DELETE", [id, "journal"]) => Some(((*id).to_owned(), AsideSubAction::DeleteJournal)),
        ("POST", [id, "preview"]) => Some(((*id).to_owned(), AsideSubAction::Preview)),
        ("POST", [id, "recover"]) => Some(((*id).to_owned(), AsideSubAction::Recover)),
        ("POST", [id, "restore"]) => Some(((*id).to_owned(), AsideSubAction::Restore)),
        _ => None,
    }
}

pub(super) fn parse_gateway_action_route(
    method: &str,
    path: &str,
) -> Option<(String, &'static str)> {
    if method != "POST" {
        return None;
    }
    let rest = path.strip_prefix("/api/gateway-clients/")?;
    let (id, action) = rest.split_once('/')?;
    if id.is_empty() || action.contains('/') {
        return None;
    }
    match action {
        "connect" => Some((id.to_owned(), "connect")),
        "disconnect" => Some((id.to_owned(), "disconnect")),
        _ => None,
    }
}
