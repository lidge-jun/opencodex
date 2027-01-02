//! P13-39: Codex CLI update plan, cancel-clean apply, and ambiguous/uncertain job status routes.

use hyper::{Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::auth::session::GuiSessionIssuance;
use crate::management::{RespBody, json_response};
use crate::peer_scope::{has_desktop_forwarding_headers, has_forwarding_headers};
use crate::state::now_iso8601_utc;
use crate::worker_client::{WorkerError, WorkerOp};

use super::safe_io::{
    generate_uuid_v4_like, is_valid_plan_id, is_valid_uuid_job_id, sanitize_public_error,
    sha256_hex,
};
use super::{
    Batch3Request, Batch3Services, has_valid_loopback_origin_and_host, parse_json_object_body,
};

const MAX_CLI_UPDATE_JOBS: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CliUpdateJobStatus {
    Queued,
    Running,
    Applied,
    NotApplied,
    Refused,
    Ambiguous,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliUpdateJobRecord {
    pub job_id: String,
    pub request_id: String,
    pub payload_hash: String,
    pub status: CliUpdateJobStatus,
    pub owner_state: String,
    pub lifetime_uncertain: bool,
    pub child_state: String,
    pub lease_state: String,
    pub created_at: String,
    pub updated_at: String,
    pub plan_id: String,
    pub outcome: Option<String>,
    pub reason: Option<String>,
    pub cleanup_errors: Vec<String>,
    #[serde(skip)]
    pub cancel_token: CancellationToken,
}

pub(super) async fn handle_cli_update_plan(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    match services
        .worker
        .call(WorkerOp::Ping, json!({}), None, req.cancel.clone())
        .await
    {
        Ok(ping) => {
            let plan_id = sha256_hex(format!("codex-cli-plan:{}", req.listen_port).as_bytes());
            json_response(
                StatusCode::OK,
                &json!({
                    "planId": &plan_id[..32],
                    "status": "up_to_date",
                    "workerEngine": ping.result.get("engine").cloned().unwrap_or_else(|| json!("ts")),
                    "writesDisabled": ping.result.get("writesDisabled").and_then(Value::as_bool).unwrap_or(false),
                }),
            )
        }
        Err(_) => json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({ "error": "plan_unavailable" }),
        ),
    }
}

fn is_valid_cli_update_paired_session(req: &Batch3Request) -> bool {
    req.has_human_gui_session()
        && req.gui_issuance == Some(GuiSessionIssuance::Pairing)
        && req.trusted_loopback
        && req.is_paired_session
        && req.is_current_session
        && !has_forwarding_headers(&req.headers)
        && !has_desktop_forwarding_headers(&req.headers)
        && has_valid_loopback_origin_and_host(req, true)
}

pub(super) async fn handle_cli_update_apply(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    if !is_valid_cli_update_paired_session(req) {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "local_dashboard_confirmation_required" }),
        );
    }
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(_) => {
            return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid_json" }));
        }
    };
    let keys_ok = body
        .keys()
        .all(|k| matches!(k.as_str(), "requestId" | "planId" | "confirmed"));
    let confirmed = body.get("confirmed").and_then(Value::as_bool) == Some(true);
    let Some(request_id) = body.get("requestId").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid_request" }),
        );
    };
    let Some(plan_id) = body.get("planId").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid_request" }),
        );
    };
    if !keys_ok
        || !confirmed
        || request_id.is_empty()
        || request_id.len() > 128
        || request_id.bytes().any(|b| b < 0x20 || b == 0x7f)
        || !is_valid_plan_id(plan_id)
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid_request" }),
        );
    }

    let payload_hash = sha256_hex(format!("{plan_id}:confirmed").as_bytes());
    let (job_id, job_cancel) = {
        let mut st = services
            .codex_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing_id) = st.cli_update_by_request.get(request_id).cloned()
            && let Some(existing) = st.cli_update_jobs.get(&existing_id)
        {
            if existing.payload_hash != payload_hash {
                return json_response(
                    StatusCode::CONFLICT,
                    &json!({ "error": "idempotency_conflict" }),
                );
            }
            return json_response(StatusCode::ACCEPTED, &json!({ "job": existing }));
        }
        if st.cli_update_jobs.len() >= MAX_CLI_UPDATE_JOBS {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                &json!({ "error": "store_full" }),
            );
        }
        let job_id = generate_uuid_v4_like();
        let now = now_iso8601_utc();
        let cancel_token = req.cancel.child_token();
        let record = CliUpdateJobRecord {
            job_id: job_id.clone(),
            request_id: request_id.to_owned(),
            payload_hash,
            status: CliUpdateJobStatus::Running,
            owner_state: "active".to_owned(),
            lifetime_uncertain: false,
            child_state: "active_or_not_observed".to_owned(),
            lease_state: "not_acquired_or_released".to_owned(),
            created_at: now.clone(),
            updated_at: now,
            plan_id: plan_id.to_owned(),
            outcome: None,
            reason: None,
            cleanup_errors: Vec::new(),
            cancel_token: cancel_token.clone(),
        };
        st.cli_update_by_request
            .insert(request_id.to_owned(), job_id.clone());
        st.cli_update_jobs.insert(job_id.clone(), record);
        (job_id, cancel_token)
    };

    // Delegate CLI update execution cleanly through worker_client (cancel-clean, 0 orphans).
    let worker_res = services
        .worker
        .call(
            WorkerOp::CodexAppRestart,
            json!({ "mode": "full", "port": req.listen_port }),
            None,
            job_cancel,
        )
        .await;

    let mut st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let job = st.cli_update_jobs.get_mut(&job_id).expect("admitted job");
    job.updated_at = now_iso8601_utc();
    match worker_res {
        Ok(_) => {
            job.status = CliUpdateJobStatus::Applied;
            job.owner_state = "finished".to_owned();
            job.child_state = "terminal".to_owned();
            job.outcome = Some("applied".to_owned());
        }
        Err(WorkerError::Cancelled { .. }) => {
            job.status = CliUpdateJobStatus::NotApplied;
            job.owner_state = "finished".to_owned();
            job.child_state = "terminal".to_owned();
            job.outcome = Some("not_applied".to_owned());
            job.reason = Some("cancelled".to_owned());
        }
        Err(WorkerError::Uncertain(u)) => {
            // NEVER blind-retry uncertain CLI updates; expose ambiguous status for inspection.
            job.status = CliUpdateJobStatus::Ambiguous;
            job.owner_state = "unknown".to_owned();
            job.lifetime_uncertain = true;
            job.child_state = "unknown".to_owned();
            job.lease_state = "unknown".to_owned();
            job.outcome = Some("ambiguous".to_owned());
            job.reason = Some(sanitize_public_error(&u.reason));
        }
        Err(other) => {
            job.status = CliUpdateJobStatus::Refused;
            job.owner_state = "finished".to_owned();
            job.child_state = "terminal".to_owned();
            job.outcome = Some("refused".to_owned());
            job.reason = Some(sanitize_public_error(other.message()));
        }
    }
    json_response(StatusCode::ACCEPTED, &json!({ "job": job }))
}

pub(super) fn handle_cli_update_job_get(
    services: &Batch3Services,
    job_id: &str,
) -> Response<RespBody> {
    if !is_valid_uuid_job_id(job_id) {
        return json_response(StatusCode::NOT_FOUND, &json!({ "error": "job_not_found" }));
    }
    let st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    match st.cli_update_jobs.get(job_id) {
        Some(job) => json_response(StatusCode::OK, job),
        None => json_response(StatusCode::NOT_FOUND, &json!({ "error": "job_not_found" })),
    }
}
