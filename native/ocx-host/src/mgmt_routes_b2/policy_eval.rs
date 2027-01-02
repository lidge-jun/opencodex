//! P13-40: Deterministic routing-profile policy evaluator for `POST /api/routing-profiles/dry-run`.
//!
//! Mirrors `src/routing/evaluator.ts` (`evaluatePolicyProfile`) and
//! `src/server/management/routing-profile-routes.ts` (`parseEvidence`, `parseCandidateEvidence`).

use std::collections::HashSet;

use serde_json::{Map, Value, json};

const HEALTH_UNKNOWN_PENALTY_SCORE: f64 = 0.3;
const HEALTH_UNKNOWN_NEUTRAL_SCORE: f64 = 0.5;
const QUOTA_UNKNOWN_PENALTY_SCORE: f64 = 0.3;
const COST_UNKNOWN_PENALTY_SCORE: f64 = 0.3;
const MAX_REQUIREMENTS: usize = 32;

pub struct ParsedRequestEvidence {
    pub context_window: Option<f64>,
    pub tools_required: Option<bool>,
    pub image_input_required: Option<bool>,
    pub structured_output_required: Option<bool>,
    pub reasoning_effort: Option<String>,
    pub service_tier: Option<String>,
    pub encrypted_codex_task: Option<bool>,
}

pub fn parse_request_evidence(raw: Option<&Value>) -> Result<ParsedRequestEvidence, ()> {
    let mut out = ParsedRequestEvidence {
        context_window: None,
        tools_required: None,
        image_input_required: None,
        structured_output_required: None,
        reasoning_effort: None,
        service_tier: None,
        encrypted_codex_task: None,
    };
    let Some(val) = raw else {
        return Ok(out);
    };
    let Some(obj) = val.as_object() else {
        return Err(());
    };
    if let Some(cw) = obj
        .get("contextWindow")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
    {
        out.context_window = Some(cw);
    }
    out.tools_required = obj.get("toolsRequired").and_then(Value::as_bool);
    out.image_input_required = obj.get("imageInputRequired").and_then(Value::as_bool);
    out.structured_output_required = obj.get("structuredOutputRequired").and_then(Value::as_bool);
    out.encrypted_codex_task = obj.get("encryptedCodexTask").and_then(Value::as_bool);
    out.reasoning_effort = obj
        .get("reasoningEffort")
        .and_then(Value::as_str)
        .map(str::to_owned);
    out.service_tier = obj
        .get("serviceTier")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(out)
}

pub fn parse_candidate_evidence_list(raw: &Value) -> Result<Vec<Map<String, Value>>, ()> {
    let Some(arr) = raw.as_array() else {
        return Err(());
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            return Err(());
        };
        if !obj.get("provider").is_some_and(Value::is_string)
            || !obj.get("model").is_some_and(Value::is_string)
        {
            return Err(());
        }
        out.push(obj.clone());
    }
    Ok(out)
}

fn boolean_requirement(id: &str, required: bool, actual: Option<&Value>) -> Value {
    match actual {
        None => json!({ "id": id, "expected": required, "outcome": "unknown" }),
        Some(v) if v.as_str() == Some("unknown") => {
            json!({ "id": id, "expected": required, "outcome": "unknown" })
        }
        Some(v) => {
            let outcome = if v.as_bool() == Some(required) {
                "satisfied"
            } else {
                "unsatisfied"
            };
            let actual_val = if let Some(b) = v.as_bool() {
                Value::Bool(b)
            } else if let Some(s) = v.as_str() {
                Value::String(s.to_owned())
            } else {
                Value::String(v.to_string())
            };
            json!({ "id": id, "expected": required, "actual": actual_val, "outcome": outcome })
        }
    }
}

fn quota_score(quota: Option<&Map<String, Value>>) -> Option<f64> {
    let q = quota?;
    if let Some(rem) = q
        .get("remainingFraction")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
    {
        return Some(rem.clamp(0.0, 1.0));
    }
    if let Some(used) = q
        .get("utilizationPercent")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
    {
        return Some((1.0 - used / 100.0).clamp(0.0, 1.0));
    }
    None
}

fn health_score(health: Option<&Map<String, Value>>) -> Option<f64> {
    let h = health?;
    if let Some(s) = h
        .get("score")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
    {
        return Some(s.clamp(0.0, 1.0));
    }
    if let Some(rate) = h
        .get("successRate")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
    {
        return Some(rate.clamp(0.0, 1.0));
    }
    None
}

fn latency_score(health: Option<&Map<String, Value>>) -> Option<f64> {
    let p50 = health?
        .get("p50Ms")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)?;
    Some((1.0 / (1.0 + p50 / 2_000.0)).clamp(0.0, 1.0))
}

fn cost_score(cost: Option<&Map<String, Value>>) -> Option<f64> {
    let est = cost?
        .get("estimatedUsd")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)?;
    Some((1.0 / (1.0 + est)).clamp(0.0, 1.0))
}

fn collect_profile_requirements(
    req_cfg: Option<&Map<String, Value>>,
    cap: Option<&Map<String, Value>>,
    quota: Option<&Map<String, Value>>,
) -> Vec<Value> {
    let mut out = Vec::new();
    let Some(r) = req_cfg else {
        return out;
    };
    if let Some(min_cw) = r.get("minContextWindow").and_then(Value::as_f64) {
        if let Some(actual) = cap
            .and_then(|c| c.get("contextWindow"))
            .and_then(Value::as_f64)
        {
            let outcome = if actual >= min_cw {
                "satisfied"
            } else {
                "unsatisfied"
            };
            out.push(json!({ "id": "min-context-window", "expected": min_cw, "actual": actual, "outcome": outcome }));
        } else {
            out.push(
                json!({ "id": "min-context-window", "expected": min_cw, "outcome": "unknown" }),
            );
        }
    }
    if let Some(min_q) = r.get("minQuotaHeadroom").and_then(Value::as_f64)
        && let Some(actual) = quota_score(quota)
    {
        let outcome = if actual >= min_q {
            "satisfied"
        } else {
            "unsatisfied"
        };
        out.push(json!({ "id": "min-quota-headroom", "expected": min_q, "actual": actual, "outcome": outcome }));
    }
    for (req_key, cap_key, id) in [
        ("tools", "tools", "tools"),
        ("imageInput", "image", "image-input"),
        ("structuredOutput", "structuredOutput", "structured-output"),
        ("localOnly", "localOnly", "local-only"),
        ("remoteAllowed", "remoteAllowed", "remote-allowed"),
        (
            "encryptedCodexTasks",
            "encryptedCodexTasks",
            "encrypted-codex-tasks",
        ),
    ] {
        if let Some(expected) = r.get(req_key).and_then(Value::as_bool) {
            out.push(boolean_requirement(
                id,
                expected,
                cap.and_then(|c| c.get(cap_key)),
            ));
        }
    }
    if let Some(effort) = r.get("reasoningEffort").and_then(Value::as_str) {
        out.push(check_reasoning_effort("reasoning-effort", effort, cap));
    }
    if let Some(tier) = r.get("serviceTier").and_then(Value::as_str) {
        out.push(check_service_tier("service-tier", tier, cap));
    }
    out
}

fn collect_request_requirements(
    req_ev: &ParsedRequestEvidence,
    cap: Option<&Map<String, Value>>,
) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(cw) = req_ev.context_window {
        if let Some(actual) = cap
            .and_then(|c| c.get("contextWindow"))
            .and_then(Value::as_f64)
        {
            let outcome = if actual >= cw {
                "satisfied"
            } else {
                "unsatisfied"
            };
            out.push(json!({ "id": "request-context-window", "expected": cw, "actual": actual, "outcome": outcome }));
        } else {
            out.push(
                json!({ "id": "request-context-window", "expected": cw, "outcome": "unknown" }),
            );
        }
    }
    if req_ev.tools_required == Some(true) {
        out.push(boolean_requirement(
            "request-tools",
            true,
            cap.and_then(|c| c.get("tools")),
        ));
    }
    if req_ev.image_input_required == Some(true) {
        out.push(boolean_requirement(
            "request-image-input",
            true,
            cap.and_then(|c| c.get("image")),
        ));
    }
    if req_ev.structured_output_required == Some(true) {
        out.push(boolean_requirement(
            "request-structured-output",
            true,
            cap.and_then(|c| c.get("structuredOutput")),
        ));
    }
    if let Some(effort) = req_ev.reasoning_effort.as_deref() {
        out.push(check_reasoning_effort(
            "request-reasoning-effort",
            effort,
            cap,
        ));
    }
    if let Some(tier) = req_ev.service_tier.as_deref() {
        out.push(check_service_tier("request-service-tier", tier, cap));
    }
    if req_ev.encrypted_codex_task == Some(true) {
        out.push(boolean_requirement(
            "request-encrypted-codex-tasks",
            true,
            cap.and_then(|c| c.get("encryptedCodexTasks")),
        ));
    }
    out
}

fn check_reasoning_effort(id: &str, expected: &str, cap: Option<&Map<String, Value>>) -> Value {
    if let Some(arr) = cap
        .and_then(|c| c.get("reasoningEfforts"))
        .and_then(Value::as_array)
    {
        let vals: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
        let outcome = if vals.contains(&expected) {
            "satisfied"
        } else {
            "unsatisfied"
        };
        json!({ "id": id, "expected": expected, "actual": vals.join(","), "outcome": outcome })
    } else {
        json!({ "id": id, "expected": expected, "outcome": "unknown" })
    }
}

fn check_service_tier(id: &str, expected: &str, cap: Option<&Map<String, Value>>) -> Value {
    match cap.and_then(|c| c.get("serviceTier")) {
        None => json!({ "id": id, "expected": expected, "outcome": "unknown" }),
        Some(v) if v.as_str() == Some("unknown") => {
            json!({ "id": id, "expected": expected, "outcome": "unknown" })
        }
        Some(v) => {
            let actual_str = v.as_str().map_or_else(|| v.to_string(), str::to_owned);
            let outcome = if actual_str == expected {
                "satisfied"
            } else {
                "unsatisfied"
            };
            json!({ "id": id, "expected": expected, "actual": actual_str, "outcome": outcome })
        }
    }
}

fn unknown_mode<'a>(profile: &'a Value, key: &str, default: &'a str) -> &'a str {
    profile
        .get("unknownEvidence")
        .and_then(Value::as_object)
        .and_then(|o| o.get(key))
        .and_then(Value::as_str)
        .unwrap_or(default)
}

fn optimize_weights(profile: &Value) -> (f64, f64, f64, f64) {
    let Some(opt) = profile.get("optimize").and_then(Value::as_object) else {
        return (0.25, 0.10, 0.10, 0.55);
    };
    let h = opt
        .get("health")
        .and_then(Value::as_f64)
        .unwrap_or(0.25)
        .max(0.0);
    let q = opt
        .get("quota")
        .and_then(Value::as_f64)
        .unwrap_or(0.10)
        .max(0.0);
    let c = opt
        .get("cost")
        .and_then(Value::as_f64)
        .unwrap_or(0.10)
        .max(0.0);
    let l = opt
        .get("latency")
        .and_then(Value::as_f64)
        .unwrap_or(0.55)
        .max(0.0);
    let sum = h + q + c + l;
    if sum > 0.0 && sum.is_finite() {
        (h / sum, q / sum, c / sum, l / sum)
    } else {
        (0.25, 0.10, 0.10, 0.55)
    }
}

pub struct DryRunInput<'a> {
    pub cfg: &'a Map<String, Value>,
    pub profile_id: &'a str,
    pub profile: &'a Value,
    pub profile_revision: &'a str,
    pub req_ev: &'a ParsedRequestEvidence,
    pub supplied_candidates: Option<&'a [Map<String, Value>]>,
    pub switch_blockers: &'a [Value],
    pub now_ms: i64,
}

pub fn evaluate_dry_run(input: &DryRunInput<'_>) -> Value {
    let DryRunInput {
        cfg,
        profile_id,
        profile,
        profile_revision,
        req_ev,
        supplied_candidates,
        switch_blockers,
        now_ms,
    } = *input;
    let providers = cfg.get("providers").and_then(Value::as_object);
    let blocked_providers: HashSet<&str> = switch_blockers
        .iter()
        .filter_map(|b| b.get("provider").and_then(Value::as_str))
        .collect();
    let declared = profile
        .get("candidates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let total = declared.len();
    let (w_health, w_quota, w_cost, w_latency) = optimize_weights(profile);
    let unk_cap = unknown_mode(profile, "capability", "exclude");
    let unk_health = unknown_mode(profile, "health", "penalize");
    let unk_quota = unknown_mode(profile, "quota", "penalize");
    let unk_cost = unknown_mode(profile, "cost", "penalize");
    let cost_limit = profile
        .get("limits")
        .and_then(Value::as_object)
        .and_then(|l| l.get("maxEstimatedCostUsd"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite());
    let on_unknown_cost = profile
        .get("limits")
        .and_then(Value::as_object)
        .and_then(|l| l.get("onUnknownCost"))
        .and_then(Value::as_str)
        .unwrap_or("allow");

    let mut evaluated = Vec::with_capacity(total);
    let mut all_requirements = Vec::new();
    let mut selected_index: Option<usize> = None;
    let mut best_score = f64::NEG_INFINITY;

    for (idx, decl) in declared.iter().enumerate() {
        let prov = decl.get("provider").and_then(Value::as_str).unwrap_or("");
        let model = decl.get("model").and_then(Value::as_str).unwrap_or("");
        let ev = supplied_candidates.and_then(|list| {
            list.iter().find(|c| {
                c.get("provider").and_then(Value::as_str) == Some(prov)
                    && c.get("model").and_then(Value::as_str) == Some(model)
            })
        });
        let prov_enabled = providers
            .and_then(|p| p.get(prov))
            .and_then(Value::as_object)
            .is_some_and(|o| o.get("disabled").and_then(Value::as_bool) != Some(true));
        let route_unavailable = match ev {
            Some(c) => c.get("routeResolutionFailed").and_then(Value::as_bool) == Some(true),
            None => {
                supplied_candidates.is_none() && (!prov_enabled || blocked_providers.contains(prov))
            }
        };

        let cap = ev
            .and_then(|c| c.get("capability"))
            .and_then(Value::as_object);
        let health = ev.and_then(|c| c.get("health")).and_then(Value::as_object);
        let quota = ev.and_then(|c| c.get("quota")).and_then(Value::as_object);
        let cost = ev.and_then(|c| c.get("cost")).and_then(Value::as_object);

        let mut requirements = collect_profile_requirements(
            profile.get("require").and_then(Value::as_object),
            cap,
            quota,
        );
        requirements.extend(collect_request_requirements(req_ev, cap));
        for r in &requirements {
            if all_requirements.len() < MAX_REQUIREMENTS {
                all_requirements.push(r.clone());
            }
        }

        let mut exclusions = Vec::new();
        if route_unavailable {
            exclusions.push(json!({ "code": "route-unavailable" }));
        }
        let mut unsatisfied = false;
        let mut unknown_cap = false;
        for req_item in &requirements {
            let outcome = req_item
                .get("outcome")
                .and_then(Value::as_str)
                .unwrap_or("");
            let id = req_item.get("id").and_then(Value::as_str).unwrap_or("");
            if outcome == "unsatisfied" {
                unsatisfied = true;
                exclusions.push(json!({ "code": "capability-unsatisfied", "detail": id }));
            } else if outcome == "unknown" {
                unknown_cap = true;
                exclusions.push(json!({ "code": "unknown-capability", "detail": id }));
            }
        }
        let excluded_by_unknown = unknown_cap && unk_cap == "exclude";

        let est_cost = cost
            .and_then(|c| c.get("estimatedUsd"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite());
        let over_cost_limit = cost_limit.is_some_and(|lim| est_cost.is_some_and(|e| e > lim));
        if over_cost_limit {
            exclusions.push(json!({ "code": "cost-limit", "detail": "maxEstimatedCostUsd" }));
        }
        let unknown_cost_blocked =
            cost_limit.is_some() && est_cost.is_none() && on_unknown_cost == "exclude";
        if unknown_cost_blocked {
            exclusions
                .push(json!({ "code": "cost-limit-unknown", "detail": "maxEstimatedCostUsd" }));
        }

        let mut eligible = !route_unavailable
            && !unsatisfied
            && !excluded_by_unknown
            && !over_cost_limit
            && !unknown_cost_blocked;

        let mut health_val = health_score(health);
        let in_cooldown = health
            .and_then(|h| h.get("cooldownUntilMs"))
            .and_then(Value::as_i64)
            .is_some_and(|until| until > now_ms);
        if in_cooldown {
            exclusions.push(json!({ "code": "cooldown" }));
            eligible = false;
        } else if health_val.is_none() {
            match unk_health {
                "exclude" => {
                    exclusions.push(json!({ "code": "unknown-health" }));
                    eligible = false;
                }
                "penalize" => health_val = Some(HEALTH_UNKNOWN_PENALTY_SCORE),
                "allow" => health_val = Some(HEALTH_UNKNOWN_NEUTRAL_SCORE),
                _ => {}
            }
        }

        let mut quota_val = quota_score(quota);
        if quota_val.is_none() {
            match unk_quota {
                "exclude" => {
                    exclusions.push(json!({ "code": "unknown-quota" }));
                    eligible = false;
                }
                "penalize" => quota_val = Some(QUOTA_UNKNOWN_PENALTY_SCORE),
                _ => {}
            }
        }

        let mut cost_val = cost_score(cost);
        if cost_val.is_none() {
            match unk_cost {
                "exclude" => {
                    exclusions.push(json!({ "code": "unknown-price" }));
                    eligible = false;
                }
                "penalize" => cost_val = Some(COST_UNKNOWN_PENALTY_SCORE),
                _ => {}
            }
        }

        let priority_score = if total > 1 {
            (total - idx) as f64 / total as f64
        } else {
            1.0
        };
        let latency_val = if w_latency > 0.0 {
            latency_score(health)
        } else {
            None
        };
        let spent_h = if health_val.is_some() { w_health } else { 0.0 };
        let spent_q = if quota_val.is_some() { w_quota } else { 0.0 };
        let spent_c = if cost_val.is_some() { w_cost } else { 0.0 };
        let spent_l = if latency_val.is_some() {
            w_latency
        } else {
            0.0
        };
        let w_prio = (1.0 - spent_h - spent_q - spent_c - spent_l).max(0.0);
        let mut total_score = w_prio * priority_score;
        let mut components = Map::new();
        components.insert("configuredPriority".to_owned(), json!(priority_score));
        if w_health > 0.0
            && let Some(hv) = health_val
        {
            total_score += w_health * hv;
            components.insert("health".to_owned(), json!(hv));
        }
        if w_quota > 0.0
            && let Some(qv) = quota_val
        {
            total_score += w_quota * qv;
            components.insert("quota".to_owned(), json!(qv));
        }
        if w_cost > 0.0
            && let Some(cv) = cost_val
        {
            total_score += w_cost * cv;
            components.insert("cost".to_owned(), json!(cv));
        }
        if w_latency > 0.0
            && let Some(lv) = latency_val
        {
            total_score += w_latency * lv;
            components.insert("latency".to_owned(), json!(lv));
        }
        let score = json!({ "total": total_score, "components": components });

        if eligible && total_score > best_score {
            best_score = total_score;
            selected_index = Some(idx);
        }

        let mut cand_obj = json!({
            "provider": prov,
            "model": model,
            "eligible": eligible,
            "exclusions": exclusions,
            "requirements": requirements,
            "score": score,
        });
        if let Some(ar) = ev.and_then(|c| c.get("accountRef")).and_then(Value::as_str) {
            cand_obj["accountRef"] = Value::String(ar.to_owned());
        }
        if let Some(c) = cap {
            cand_obj["capability"] = Value::Object(c.clone());
        }
        if let Some(h) = health {
            cand_obj["health"] = Value::Object(h.clone());
        }
        if let Some(q) = quota {
            cand_obj["quota"] = Value::Object(q.clone());
        }
        if let Some(c) = cost {
            cand_obj["cost"] = Value::Object(c.clone());
        }
        evaluated.push(cand_obj);
    }

    let selected_summary = match selected_index {
        Some(idx) => json!({
            "candidateIndex": idx,
            "provider": evaluated[idx]["provider"],
            "model": evaluated[idx]["model"],
            "reason": "policy-selected",
        }),
        None => json!({
            "provider": evaluated.first().and_then(|c| c.get("provider")).and_then(Value::as_str).unwrap_or(""),
            "model": evaluated.first().and_then(|c| c.get("model")).and_then(Value::as_str).unwrap_or(""),
            "reason": "no-eligible-candidate",
        }),
    };
    let selected_compat = selected_index.map(|idx| {
        json!({
            "provider": evaluated[idx]["provider"],
            "model": evaluated[idx]["model"],
        })
    });

    json!({
        "profileId": profile_id,
        "profileRevision": profile_revision,
        "candidates": evaluated,
        "selectedIndex": selected_index,
        "selected": selected_compat,
        "switchBlockers": switch_blockers,
        "trace": {
            "version": 1,
            "requestedModel": format!("policy/{profile_id}"),
            "routeKind": "policy",
            "profile": { "id": profile_id, "revision": profile_revision },
            "requirements": all_requirements,
            "candidates": evaluated,
            "selected": selected_summary,
        },
    })
}
