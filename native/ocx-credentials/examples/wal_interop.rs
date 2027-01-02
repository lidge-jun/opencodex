//! Cross-engine TS <-> Rust credential WAL & store parity driver.
#![forbid(unsafe_code)]

use ocx_credentials::auth_store::OAuthCredentials;
use ocx_credentials::{
    OwnershipClaim, RecoveryStepOutcome, RefreshProtocol, RefreshTarget, ReloadOutcome,
    SendOnceOutcome, TokenExchangeOutput, credential_generation, credential_grant,
    credential_identity, initialize_or_claim_ownership, read_auth_store, read_codex_accounts,
    recover_all_wal_records, refresh_grant_fingerprint, used_token_digest,
};
use serde_json::{Map, Value, json};
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::process::ExitCode;

fn main() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            return ExitCode::FAILURE;
        };
        if line.is_empty() {
            continue;
        }
        let reply = handle_line(&line);
        if writeln!(out, "{reply}").is_err() {
            return ExitCode::FAILURE;
        }
    }
    if out.flush().is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn handle_line(line: &str) -> String {
    let Ok(req) = serde_json::from_str::<Value>(line) else {
        return json!({ "ok": false, "error": "invalid json" }).to_string();
    };
    match dispatch(&req) {
        Ok(val) => json!({ "ok": true, "value": val }).to_string(),
        Err(err) => json!({ "ok": false, "error": err }).to_string(),
    }
}

fn str_field<'a>(req: &'a Value, key: &str) -> Result<&'a str, String> {
    req.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string field {key}"))
}

fn u64_field(req: &Value, key: &str) -> Result<u64, String> {
    req.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("missing u64 field {key}"))
}

fn i64_field(req: &Value, key: &str) -> Result<i64, String> {
    req.get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("missing i64 field {key}"))
}

fn dispatch(req: &Value) -> Result<Value, String> {
    let cmd = str_field(req, "cmd")?;
    match cmd {
        "hashes" => {
            let issuer = str_field(req, "issuer")?;
            let refresh = str_field(req, "refresh")?;
            let access = str_field(req, "access")?;
            let expires = i64_field(req, "expires")?;
            let account = str_field(req, "account")?;
            let cred = OAuthCredentials {
                refresh: refresh.to_owned(),
                access: access.to_owned(),
                expires,
                email: None,
                account_id: Some(account.to_owned()),
                source: None,
                plan: None,
                organization_name: None,
                project_id: None,
                api_base_url: None,
                github_copilot_host: req
                    .get("githubCopilotHost")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                workbuddy: req.get("workbuddy").cloned(),
                m365: req.get("m365").cloned(),
                anthropic_identity: None,
                extra: Map::new(),
            };
            Ok(json!({
                "grant": credential_grant(issuer, refresh).map_err(|e| e.to_string())?,
                "identity": credential_identity(issuer, account),
                "usedTokenDigest": used_token_digest(refresh),
                "codexFingerprint": refresh_grant_fingerprint(refresh),
                "authGeneration": credential_generation(&cred).map_err(|e| e.to_string())?,
            }))
        }
        "claim_ownership" => {
            let home = Path::new(str_field(req, "home")?);
            let engine = str_field(req, "engine")?;
            let generation = u64_field(req, "generation")?;
            initialize_or_claim_ownership(home, engine, generation).map_err(|e| e.to_string())?;
            Ok(json!({ "claimed": true }))
        }
        "recover_all" => {
            let home = Path::new(str_field(req, "home")?);
            let engine = req.get("engine").and_then(Value::as_str).unwrap_or("rust");
            let generation = req.get("generation").and_then(Value::as_u64).unwrap_or(1);
            let summary = recover_all_wal_records(home, &OwnershipClaim::new(engine, generation))
                .map_err(|e| e.to_string())?;
            Ok(json!({
                "settled": summary.settled,
                "held": summary.held,
                "blocked": summary.blocked,
                "busy": summary.busy,
            }))
        }
        "crash_after_step" => {
            let home = Path::new(str_field(req, "home")?);
            let store = str_field(req, "store")?;
            let provider = str_field(req, "provider")?;
            let account = str_field(req, "account")?;
            let stale_refresh = str_field(req, "staleRefresh")?;
            let step = u64_field(req, "step")?;
            let engine = req.get("engine").and_then(Value::as_str).unwrap_or("rust");
            let generation = req.get("generation").and_then(Value::as_u64).unwrap_or(1);

            let protocol = RefreshProtocol::new(home, OwnershipClaim::new(engine, generation));
            let target = match store {
                "auth" => RefreshTarget::auth(provider, account, stale_refresh),
                "codex" => RefreshTarget::codex(account, stale_refresh),
                other => return Err(format!("unsupported store {other}")),
            };
            let locked = protocol
                .check_ownership(target)
                .map_err(|e| e.to_string())?
                .acquire_lock()
                .map_err(|e| e.to_string())?;
            let clean = match locked.recover_wal().map_err(|e| e.to_string())? {
                RecoveryStepOutcome::Clean(c) => *c,
                other => return Err(format!("unexpected recovery outcome: {other:?}")),
            };
            let ready = match clean.reload_from_disk().map_err(|e| e.to_string())? {
                ReloadOutcome::Ready(r) => *r,
                other => return Err(format!("unexpected reload outcome: {other:?}")),
            };
            let permit = ready.persist_dispatched_wal().map_err(|e| e.to_string())?;
            let grant = permit.base_grant().to_owned();
            if step == 5 {
                drop(permit);
                return Ok(json!({ "crashedAt": 5, "grant": grant }));
            }

            let new_refresh = str_field(req, "newRefresh")?;
            let new_access = str_field(req, "newAccess")?;
            let new_expires = i64_field(req, "newExpires")?;
            let SendOnceOutcome::Rotated(rot) = permit
                .send_once(|_| {
                    Ok(TokenExchangeOutput {
                        refresh_token: Some(new_refresh.to_owned()),
                        access_token: new_access.to_owned(),
                        expires_at: new_expires,
                        partial: false,
                        unverified: None,
                        needs_login: None,
                        extra: None,
                    })
                })
                .map_err(|e| e.to_string())?
            else {
                return Err("expected rotated outcome".to_owned());
            };
            let commit_ready = rot.persist_rotated_wal().map_err(|e| e.to_string())?;
            if step == 7 {
                drop(commit_ready);
                return Ok(json!({ "crashedAt": 7, "grant": grant }));
            }

            let cleanup = commit_ready.commit_cas().map_err(|e| e.to_string())?;
            if step == 8 {
                drop(cleanup);
                return Ok(json!({ "crashedAt": 8, "grant": grant }));
            }

            let summary = cleanup.finish();
            Ok(json!({
                "crashedAt": 0,
                "grant": summary.base_grant,
                "nextGrant": summary.next_grant,
                "status": format!("{:?}", summary.status),
            }))
        }
        "inspect_stores" => {
            let home = Path::new(str_field(req, "home")?);
            let auth = read_auth_store(home).map_err(|e| e.to_string())?;
            let codex = read_codex_accounts(home).map_err(|e| e.to_string())?;
            Ok(json!({
                "auth": auth.raw,
                "codex": codex.raw,
            }))
        }
        other => Err(format!("unknown command {other}")),
    }
}
