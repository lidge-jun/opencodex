//! Line-delimited JSON parity driver exercising `ocx_host::link_caps` and
//! `ocx_host::combo_engine` against Bun TypeScript authority implementations.
#![forbid(unsafe_code)]

use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use ocx_host::combo_engine::{
    CallerMeteredPolicy, ComboEngine, ComboSpec, ComboStrategy, ComboTargetSpec, CoolTargetOptions,
    CooldownScope, CooldownWaitPolicy, FailoverDecision, FailoverFailure, MeteredAdmissionKind,
    MeteredPolicyContext, PickOptions, TargetKey, admission_may_use_metered_combo_targets,
};
use ocx_host::link_caps::{
    CapabilityVerification, ChallengeIdentity, ChallengeRequest, ClientPreflightOutcome,
    HomeAnswerOptions, LinkAuthNegotiationCache, LinkRelaySessionBook, RelayDirection,
    WsAdvertState, link_capability_proof, link_connection_proof, link_relay_proof,
    link_websocket_state_proof, signed_link_capabilities, valid_link_offer,
    verified_link_capabilities,
};
use ocx_protocol::{SealReason, TurnReplaySeal};
use serde_json::{Value, json};

fn main() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            return ExitCode::FAILURE;
        };
        if line.trim().is_empty() {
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

fn handle_line(line: &str) -> Value {
    let Ok(req) = serde_json::from_str::<Value>(line) else {
        return json!({ "error": "invalid_json" });
    };
    let op = req["op"].as_str().unwrap_or("");
    match op {
        "relay_proof" => handle_relay_proof(&req),
        "caps_proof" => handle_caps_proof(&req),
        "conn_proof" => handle_conn_proof(&req),
        "ws_proof" => handle_ws_proof(&req),
        "valid_offer" => json!({ "valid": valid_link_offer(req["raw"].as_str()) }),
        "sign_caps" => handle_sign_caps(&req),
        "verify_caps" => handle_verify_caps(&req),
        "home_challenge" => handle_home_challenge(&req),
        "negotiation_seq" => handle_negotiation_seq(&req),
        "metered_policy" => handle_metered_policy(&req),
        "combo_scenario" => handle_combo_scenario(&req),
        _ => json!({ "error": format!("unknown op: {op}") }),
    }
}

fn handle_relay_proof(req: &Value) -> Value {
    let dir = match req["direction"].as_str() {
        Some("caller") => RelayDirection::Caller,
        Some("listener") => RelayDirection::Listener,
        _ => return json!({ "proof": Value::Null }),
    };
    let proof = link_relay_proof(
        req["fingerprint"].as_str().unwrap_or(""),
        dir,
        req["keyId"].as_str().unwrap_or(""),
        req["linkId"].as_str().unwrap_or(""),
        req["nonce"].as_str().unwrap_or(""),
    );
    json!({ "proof": proof })
}

fn handle_caps_proof(req: &Value) -> Value {
    let id = ChallengeIdentity {
        fingerprint: req["fingerprint"].as_str().unwrap_or(""),
        key_id: req["keyId"].as_str().unwrap_or(""),
        link_id: req["linkId"].as_str().unwrap_or(""),
        nonce: req["nonce"].as_str().unwrap_or(""),
    };
    let proof = link_capability_proof(&id, req["raw"].as_str().unwrap_or(""));
    json!({ "proof": proof })
}

fn handle_conn_proof(req: &Value) -> Value {
    let id = ChallengeIdentity {
        fingerprint: req["fingerprint"].as_str().unwrap_or(""),
        key_id: req["keyId"].as_str().unwrap_or(""),
        link_id: req["linkId"].as_str().unwrap_or(""),
        nonce: req["nonce"].as_str().unwrap_or(""),
    };
    let proof = link_connection_proof(&id, req["generation"].as_str().unwrap_or(""));
    json!({ "proof": proof })
}

fn handle_ws_proof(req: &Value) -> Value {
    let id = ChallengeIdentity {
        fingerprint: req["fingerprint"].as_str().unwrap_or(""),
        key_id: req["keyId"].as_str().unwrap_or(""),
        link_id: req["linkId"].as_str().unwrap_or(""),
        nonce: req["nonce"].as_str().unwrap_or(""),
    };
    let state = match req["state"].as_str() {
        Some("on") => WsAdvertState::On,
        Some("off") => WsAdvertState::Off,
        _ => return json!({ "proof": Value::Null }),
    };
    json!({ "proof": link_websocket_state_proof(&id, state) })
}

fn handle_sign_caps(req: &Value) -> Value {
    let id = ChallengeIdentity {
        fingerprint: req["fingerprint"].as_str().unwrap_or(""),
        key_id: req["keyId"].as_str().unwrap_or(""),
        link_id: req["linkId"].as_str().unwrap_or(""),
        nonce: req["nonce"].as_str().unwrap_or(""),
    };
    let features: Vec<&str> = req["features"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    match signed_link_capabilities(&id, &features) {
        Some((raw, proof)) => json!({ "caps": raw, "proof": proof }),
        None => json!({ "caps": Value::Null, "proof": Value::Null }),
    }
}

fn parse_headers(val: &Value) -> Vec<(String, String)> {
    val.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|pair| {
                    let items = pair.as_array()?;
                    Some((
                        items.first()?.as_str()?.to_owned(),
                        items.get(1)?.as_str()?.to_owned(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn handle_verify_caps(req: &Value) -> Value {
    let id = ChallengeIdentity {
        fingerprint: req["fingerprint"].as_str().unwrap_or(""),
        key_id: req["keyId"].as_str().unwrap_or(""),
        link_id: req["linkId"].as_str().unwrap_or(""),
        nonce: req["nonce"].as_str().unwrap_or(""),
    };
    let headers = parse_headers(&req["headers"]);
    let supported: Vec<&str> = req["supported"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    match verified_link_capabilities(&id, &headers, &supported) {
        CapabilityVerification::BaselineEmpty => json!({ "kind": "baseline_empty", "caps": [] }),
        CapabilityVerification::Verified(caps) => json!({ "kind": "verified", "caps": caps }),
        CapabilityVerification::FallbackBaseline => {
            json!({ "kind": "fallback", "caps": Value::Null })
        }
        CapabilityVerification::UnsupportedRequired { capability } => {
            json!({ "kind": "unsupported_required", "capability": capability })
        }
    }
}

fn handle_home_challenge(req: &Value) -> Value {
    let ttl = req["ttlMs"].as_u64().unwrap_or(5_000);
    let cap = req["maxReservations"].as_u64().unwrap_or(256) as usize;
    let mut book = LinkRelaySessionBook::new(ttl, cap);
    let known_fp = req["knownFingerprint"].as_str().unwrap_or("").to_owned();
    let mut results = Vec::new();

    for step in req["steps"].as_array().into_iter().flatten() {
        match step["kind"].as_str().unwrap_or("") {
            "challenge" => {
                let method = step["method"].as_str().unwrap_or("GET");
                let path = step["path"]
                    .as_str()
                    .unwrap_or("/.well-known/opencodex/link-relay-auth");
                let params_owned: Vec<(String, String)> = parse_headers(&step["params"]);
                let params_ref: Vec<(&str, &str)> = params_owned
                    .iter()
                    .map(|(k, v)| (k.as_str(), v.as_str()))
                    .collect();
                let headers = parse_headers(&step["headers"]);
                let peer = step["peer"].as_str();
                let now_ms = step["nowMs"].as_u64().unwrap_or(1_000);
                let features: Vec<&str> = step["homeFeatures"]
                    .as_array()
                    .map(|a| a.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                let generation = step["generation"].as_str();
                let dec = book.handle_challenge(
                    &ChallengeRequest {
                        method,
                        path,
                        query_params: &params_ref,
                        headers: &headers,
                        peer,
                    },
                    now_ms,
                    |_, _| vec![known_fp.clone()],
                    &HomeAnswerOptions {
                        home_features: &features,
                        connection_generation: generation,
                        websocket_advertised: step["wsAdvertised"].as_bool().unwrap_or(false),
                    },
                );
                match dec {
                    ocx_host::link_caps::ChallengeDecision::Accepted {
                        status,
                        headers,
                        reserved,
                        ..
                    } => {
                        let map: serde_json::Map<String, Value> = headers
                            .into_iter()
                            .map(|(k, v)| (k, Value::String(v)))
                            .collect();
                        results.push(json!({
                            "status": status,
                            "reserved": reserved,
                            "headers": map,
                            "active": book.active_reservations(now_ms),
                        }));
                    }
                    ocx_host::link_caps::ChallengeDecision::Refused {
                        status,
                        version_mismatch,
                    } => {
                        results.push(json!({
                            "status": status,
                            "versionMismatch": version_mismatch,
                            "active": book.active_reservations(now_ms),
                        }));
                    }
                }
            }
            "consume" => {
                let nonce = step["nonce"].as_str().unwrap_or("");
                let peer = step["peer"].as_str();
                let now_ms = step["nowMs"].as_u64().unwrap_or(1_000);
                let ok = book
                    .consume_session(nonce, peer, now_ms, |_, _| vec![known_fp.clone()])
                    .is_some();
                results.push(json!({
                    "consumed": ok,
                    "active": book.active_reservations(now_ms),
                }));
            }
            _ => results.push(json!({ "error": "unknown_step" })),
        }
    }
    json!({ "results": results })
}

fn handle_negotiation_seq(req: &Value) -> Value {
    let supported_auth: Vec<&str> = req["supportedAuth"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_else(|| vec!["relay-auth/2"]);
    let supported_features: Vec<&str> = req["supportedFeatures"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_else(|| vec!["relay-auth/2"]);
    let mut cache = LinkAuthNegotiationCache::new(&supported_auth);
    let mut pending = std::collections::HashMap::new();
    let mut results = Vec::new();
    for step in req["steps"].as_array().into_iter().flatten() {
        let link_id = step["linkId"].as_str().unwrap_or("");
        let key_id = step["keyId"].as_str().unwrap_or("");
        if step["op"].as_str() == Some("begin") {
            let id_key = step["ticketId"].as_str().unwrap_or("t").to_owned();
            pending.insert(id_key, cache.begin(link_id, key_id));
            results.push(json!({ "begun": true }));
            continue;
        }
        let ticket = match step["ticketId"].as_str() {
            Some(id_key) => pending
                .remove(id_key)
                .unwrap_or_else(|| cache.begin(link_id, key_id)),
            None => cache.begin(link_id, key_id),
        };
        let fp = step["fingerprint"].as_str().unwrap_or("");
        let nonce = step["nonce"].as_str().unwrap_or("");
        let status = step["status"].as_u64().unwrap_or(204) as u16;
        let expected = step["expectedListenerProof"].as_str().unwrap_or("");
        let headers = parse_headers(&step["headers"]);
        let id = ChallengeIdentity {
            fingerprint: fp,
            key_id,
            link_id,
            nonce,
        };
        let outcome =
            cache.verify_response(ticket, status, &id, expected, &headers, &supported_features);
        match outcome {
            ClientPreflightOutcome::Accepted {
                accepted_capabilities,
                verified_connection,
                selected_auth,
                fallback_to_baseline,
            } => results.push(json!({
                "ok": true,
                "caps": accepted_capabilities,
                "connection": verified_connection,
                "selectedAuth": selected_auth,
                "fallback": fallback_to_baseline,
                "refused": cache.is_refused(link_id, key_id),
            })),
            ClientPreflightOutcome::AuthFailed {
                status,
                code,
                unrecognized,
                unsupported_required,
                readiness_reason,
            } => results.push(json!({
                "ok": false,
                "status": status,
                "code": code,
                "unrecognized": unrecognized,
                "unsupportedRequired": unsupported_required,
                "readinessReason": readiness_reason,
                "refused": cache.is_refused(link_id, key_id),
            })),
        }
    }
    json!({ "results": results })
}

fn parse_metered_ctx(val: &Value) -> MeteredPolicyContext {
    let admission = match val["admissionKind"].as_str() {
        Some("loopback") => Some(MeteredAdmissionKind::Loopback),
        Some("configured") => Some(MeteredAdmissionKind::ConfiguredKey {
            allow_metered_combo_targets: val["keyAllowMetered"].as_bool().unwrap_or(false),
        }),
        Some("env") => Some(MeteredAdmissionKind::EnvToken),
        _ => None,
    };
    let caller_policy = val["callerPolicy"]
        .as_object()
        .map(|obj| CallerMeteredPolicy {
            allow_metered_combo_targets: obj
                .get("allowMeteredComboTargets")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            metered_requires_combo_opt_in: obj
                .get("meteredRequiresComboOptIn")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
    MeteredPolicyContext {
        admission,
        caller_policy,
        api_auth_required: val["apiAuthRequired"].as_bool().unwrap_or(false),
    }
}

fn handle_metered_policy(req: &Value) -> Value {
    let ctx = parse_metered_ctx(req);
    let combo_opt_in = req["comboAllowMetered"].as_bool().unwrap_or(false);
    json!({ "allowed": admission_may_use_metered_combo_targets(&ctx, combo_opt_in) })
}

fn parse_combo_spec(val: &Value) -> ComboSpec {
    let strategy = ComboStrategy::parse(val["strategy"].as_str().unwrap_or("failover"))
        .unwrap_or(ComboStrategy::Failover);
    let targets = val["targets"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|t| {
                    let mut spec = ComboTargetSpec::new(
                        t["provider"].as_str().unwrap_or(""),
                        t["model"].as_str().unwrap_or(""),
                    );
                    spec.weight = t["weight"].as_u64().unwrap_or(1) as u32;
                    spec.last_resort = t["lastResort"].as_bool().unwrap_or(false);
                    spec.metered = t["metered"].as_bool().unwrap_or(false);
                    spec.provider_available = t["providerAvailable"].as_bool().unwrap_or(true);
                    spec.provider_disabled = t["providerDisabled"].as_bool().unwrap_or(false);
                    spec.quota_exhausted = t["quotaExhausted"].as_bool().unwrap_or(false);
                    spec.quota_binding = t["quotaBinding"].as_str().map(str::to_owned);
                    spec.reset_remaining_ms = t["resetRemainingMs"].as_u64();
                    spec.request_eligible = t["requestEligible"].as_bool().unwrap_or(true);
                    spec.exhaustion_recovery_eligible =
                        t["exhaustionRecoveryEligible"].as_bool().unwrap_or(false);
                    spec
                })
                .collect()
        })
        .unwrap_or_default();
    let mut combo = ComboSpec::new(val["id"].as_str().unwrap_or("c1"), strategy, targets);
    combo.sticky_limit = val["stickyLimit"].as_u64().unwrap_or(1) as u32;
    combo.cooldown_ms = val["cooldownMs"].as_u64();
    combo.quota_only_fallback = val["quotaOnlyFallback"].as_bool().unwrap_or(false);
    combo.allow_metered_targets = val["allowMeteredTargets"].as_bool().unwrap_or(false);
    combo.jev_subscription_fallback = val["jevSubscriptionFallback"].as_bool().unwrap_or(false);
    combo.cooldown_wait_policy = match val["cooldownWaitPolicy"].as_str() {
        Some("before-last-resort") => CooldownWaitPolicy::BeforeLastResort,
        _ => CooldownWaitPolicy::None,
    };
    combo
}

fn handle_combo_scenario(req: &Value) -> Value {
    let combo = parse_combo_spec(&req["combo"]);
    let ctx = parse_metered_ctx(&req["metered"]);
    let mut engine = ComboEngine::new();
    let mut last_pick = None;
    let mut results = Vec::new();

    for step in req["steps"].as_array().into_iter().flatten() {
        match step["kind"].as_str().unwrap_or("") {
            "pick" => {
                let now_ms = step["nowMs"].as_u64().unwrap_or(1_000);
                let preview = step["preview"].as_bool().unwrap_or(false);
                let opts = PickOptions {
                    exclude: &[],
                    now_ms,
                    preview,
                    random_unit: step["randomUnit"].as_f64(),
                    defer_last_resort: step["deferLastResort"].as_bool().unwrap_or(false),
                };
                match engine.pick_target(&combo, &ctx, &opts) {
                    Ok(pick) => {
                        let out = json!({
                            "picked": format!("{}/{}", pick.target.provider, pick.target.model),
                            "index": pick.target_index,
                        });
                        last_pick = Some(pick);
                        results.push(out);
                    }
                    Err(unavail) => {
                        results.push(json!({
                            "picked": Value::Null,
                            "cause": unavail.cause,
                            "causes": unavail.causes,
                            "retryAfterSecs": unavail.earliest_retry_after_secs,
                        }));
                    }
                }
            }
            "success" => {
                if let Some(pick) = &last_pick {
                    engine.note_success(&combo, &pick.target);
                }
                results.push(json!({ "noted": "success" }));
            }
            "cool" => {
                let target = TargetKey::new(
                    step["provider"].as_str().unwrap_or(""),
                    step["model"].as_str().unwrap_or(""),
                );
                let now_ms = step["nowMs"].as_u64().unwrap_or(1_000);
                engine.cooldowns_mut().cool(
                    &combo.id,
                    &target,
                    now_ms,
                    &CoolTargetOptions {
                        retry_after: step["retryAfter"].as_str(),
                        cooldown_ms: step["cooldownMs"].as_u64(),
                        status: step["status"].as_u64().map(|v| v as u16),
                        quota_binding: step["quotaBinding"].as_str(),
                        exhaustion_only: step["exhaustionOnly"].as_bool().unwrap_or(false),
                        ..CoolTargetOptions::default()
                    },
                );
                results.push(json!({ "cooled": true }));
            }
            "failover" => {
                let Some(prev) = last_pick.clone() else {
                    results.push(json!({ "error": "no_previous_pick" }));
                    continue;
                };
                let mut seal = TurnReplaySeal::new();
                if let Some(reason) = step["seal"].as_str() {
                    let sr = match reason {
                        "header_veto" => SealReason::HeaderVeto,
                        "body_veto" => SealReason::BodyVeto,
                        "non_replayable" => SealReason::NonReplayable,
                        _ => SealReason::CommittedOutput,
                    };
                    seal.seal(sr);
                }
                let scope = match step["scope"].as_str() {
                    Some("none") => CooldownScope::None,
                    Some("provider") => CooldownScope::Provider,
                    Some("account") => CooldownScope::AccountScoped,
                    _ => CooldownScope::Target,
                };
                let failure = FailoverFailure {
                    now_ms: step["nowMs"].as_u64().unwrap_or(1_000),
                    cooldown_scope: scope,
                    record_failure: step["recordFailure"].as_bool().unwrap_or(true),
                    retry_after: step["retryAfter"].as_str(),
                    status: step["status"].as_u64().map(|v| v as u16),
                    quota_binding: step["quotaBinding"].as_str(),
                    exhaustion_only: step["exhaustionOnly"].as_bool().unwrap_or(false),
                    ..FailoverFailure::default()
                };
                match engine.evaluate_failover(&seal, &combo, &ctx, &prev, &failure) {
                    FailoverDecision::NextTarget { pick, .. } => {
                        let out = json!({
                            "decision": "next",
                            "picked": format!("{}/{}", pick.target.provider, pick.target.model),
                            "index": pick.target_index,
                        });
                        last_pick = Some(pick);
                        results.push(out);
                    }
                    FailoverDecision::DeferredForCooldownWait {
                        earliest_normal_wait_ms,
                        ..
                    } => {
                        results.push(json!({
                            "decision": "deferred_wait",
                            "waitMs": earliest_normal_wait_ms,
                        }));
                    }
                    FailoverDecision::Exhausted { unavailable, .. } => {
                        results.push(json!({
                            "decision": "exhausted",
                            "cause": unavailable.cause,
                            "causes": unavailable.causes,
                        }));
                    }
                    FailoverDecision::BlockedBySeal(reason) => {
                        results.push(json!({
                            "decision": "blocked_by_seal",
                            "reason": format!("{reason:?}"),
                        }));
                    }
                }
            }
            _ => results.push(json!({ "error": "unknown_step" })),
        }
    }
    json!({ "results": results })
}
