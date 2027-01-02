//! Differential parity driver for Bun verification of `ocx-wire` EditPlan and route_classify.
//!
//! Reads line-delimited JSON commands from stdin:
//!   `EDIT_PLAN\t<base_json>\t<ops_json>`
//!   `RESOLVE_SETTINGS\t<config_json>\t<provider_or_empty>`
//!   `CHAT_DECLINE\t<route_json>\t<body_json>`
//!   `MESSAGES_DECLINE\t<route_json>\t<config_json>\t<selector_json>\t<body_json>`
//!   `CLASSIFY_ROUTE\t<input_json>\t<body_json>`
//! Emits one result line per command:
//!   `OK\t<result>` or `ERR\t<message>`
#![forbid(unsafe_code)]

use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use ocx_wire::{
    AuthMode, ChatRouteInput, DestinationFacts, EditOutcome, EditPlan, JsonDoc, JsonObject,
    JsonValue, MessagesRouteInput, MessagesSelectorInput, NativePassthroughMode, Pointer,
    ProtocolPolicyInput, RouteClassifyInput, RoutePlan, StageId, Wire, classify_route_plan,
    configured_anthropic_instance, native_chat_decline_reason, native_messages_decline_reason,
    resolve_protocol_settings,
};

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
        let response = handle_command(&line);
        if writeln!(out, "{response}").is_err() {
            return ExitCode::FAILURE;
        }
    }
    if out.flush().is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn handle_command(line: &str) -> String {
    let mut parts = line.split('\t');
    let Some(cmd) = parts.next() else {
        return "ERR\tempty command".to_owned();
    };
    match cmd {
        "EDIT_PLAN" => handle_edit_plan(parts.next(), parts.next()),
        "RESOLVE_SETTINGS" => handle_resolve_settings(parts.next(), parts.next()),
        "CHAT_DECLINE" => handle_chat_decline(parts.next(), parts.next()),
        "MESSAGES_DECLINE" => {
            handle_messages_decline(parts.next(), parts.next(), parts.next(), parts.next())
        }
        "CLASSIFY_ROUTE" => handle_classify_route(parts.next(), parts.next()),
        other => format!("ERR\tunknown command: {other}"),
    }
}

fn parse_stage(name: &str) -> StageId {
    match name {
        "ingress" => StageId::Ingress,
        "normalize" => StageId::Normalize,
        "route" => StageId::Route,
        "policy" => StageId::Policy,
        "replay" => StageId::Replay,
        "finalize" => StageId::Finalize,
        _ => StageId::Custom(0),
    }
}

fn parse_usize_index(val: Option<&JsonValue>) -> Result<usize, &'static str> {
    let Some(num) = val.and_then(JsonValue::as_f64) else {
        return Err("missing or non-numeric index");
    };
    if !num.is_finite() || num < 0.0 || num.fract() != 0.0 || num > usize::MAX as f64 {
        return Err("index must be a non-negative integer");
    }
    Ok(num as usize)
}

fn parse_pointer(val: &JsonValue) -> Result<Pointer, String> {
    let Some(items) = val.as_array() else {
        return Err("pointer must be array".to_owned());
    };
    let mut ptr = Pointer::root();
    for seg in items {
        if let Some(key) = seg.as_js_str() {
            ptr = ptr.push_key(key.clone());
        } else if let Ok(idx) = parse_usize_index(Some(seg)) {
            ptr = ptr.push_index(idx);
        } else {
            return Err("invalid pointer segment".to_owned());
        }
    }
    Ok(ptr)
}

fn handle_edit_plan(base_raw: Option<&str>, ops_raw: Option<&str>) -> String {
    let (Some(base_raw), Some(ops_raw)) = (base_raw, ops_raw) else {
        return "ERR\tmissing arguments".to_owned();
    };
    let Ok(base) = JsonDoc::parse_str(base_raw) else {
        return "ERR\tinvalid base json".to_owned();
    };
    let Ok(ops_doc) = JsonDoc::parse_str(ops_raw) else {
        return "ERR\tinvalid ops json".to_owned();
    };
    let Some(ops) = ops_doc.root().as_array() else {
        return "ERR\tops must be array".to_owned();
    };
    let mut plan = EditPlan::new();
    for op in ops {
        let Some(obj) = op.as_object() else {
            return "ERR\top must be object".to_owned();
        };
        let stage = parse_stage(
            obj.get("stage")
                .and_then(JsonValue::as_str)
                .unwrap_or("ingress"),
        );
        let Some(kind) = obj.get("op").and_then(JsonValue::as_str) else {
            return "ERR\tmissing op".to_owned();
        };
        match kind {
            "set" => {
                let Ok(ptr) = obj
                    .get("pointer")
                    .ok_or("missing")
                    .and_then(|v| parse_pointer(v).map_err(|_| "bad"))
                else {
                    return "ERR\tinvalid pointer".to_owned();
                };
                let val = obj.get("value").cloned().unwrap_or(JsonValue::Null);
                plan.set(stage, ptr, val);
            }
            "remove" => {
                let Ok(ptr) = obj
                    .get("pointer")
                    .ok_or("missing")
                    .and_then(|v| parse_pointer(v).map_err(|_| "bad"))
                else {
                    return "ERR\tinvalid pointer".to_owned();
                };
                plan.remove(stage, ptr);
            }
            "insert_object" => {
                let Ok(parent) = obj
                    .get("parent")
                    .ok_or("missing")
                    .and_then(|v| parse_pointer(v).map_err(|_| "bad"))
                else {
                    return "ERR\tinvalid parent".to_owned();
                };
                let Ok(index) = parse_usize_index(obj.get("index")) else {
                    return "ERR\tinvalid index".to_owned();
                };
                let Some(key) = obj.get("key").and_then(JsonValue::as_js_str) else {
                    return "ERR\tmissing key".to_owned();
                };
                let val = obj.get("value").cloned().unwrap_or(JsonValue::Null);
                plan.insert_object_key_at(stage, parent, index, key.clone(), val);
            }
            "insert_array" => {
                let Ok(parent) = obj
                    .get("parent")
                    .ok_or("missing")
                    .and_then(|v| parse_pointer(v).map_err(|_| "bad"))
                else {
                    return "ERR\tinvalid parent".to_owned();
                };
                let Ok(index) = parse_usize_index(obj.get("index")) else {
                    return "ERR\tinvalid index".to_owned();
                };
                let val = obj.get("value").cloned().unwrap_or(JsonValue::Null);
                plan.insert_array_item_at(stage, parent, index, val);
            }
            "rename" => {
                let Ok(parent) = obj
                    .get("parent")
                    .ok_or("missing")
                    .and_then(|v| parse_pointer(v).map_err(|_| "bad"))
                else {
                    return "ERR\tinvalid parent".to_owned();
                };
                let (Some(from), Some(to)) = (
                    obj.get("from").and_then(JsonValue::as_js_str),
                    obj.get("to").and_then(JsonValue::as_js_str),
                ) else {
                    return "ERR\tmissing from/to".to_owned();
                };
                plan.rename_keeping_place(stage, parent, from.clone(), to.clone());
            }
            "move_to_end" => {
                let Ok(ptr) = obj
                    .get("pointer")
                    .ok_or("missing")
                    .and_then(|v| parse_pointer(v).map_err(|_| "bad"))
                else {
                    return "ERR\tinvalid pointer".to_owned();
                };
                plan.move_to_end(stage, ptr);
            }
            other => return format!("ERR\tunknown op: {other}"),
        }
    }

    match plan.apply(&base) {
        Ok((doc, trace)) => {
            let mut res = JsonObject::new();
            res.set("doc", doc.into_value());
            let entries: Vec<JsonValue> = trace
                .entries
                .into_iter()
                .map(|e| {
                    let mut entry = JsonObject::new();
                    entry.set("stage", JsonValue::from(e.stage.to_string()));
                    entry.set("seq", JsonValue::Number(e.seq as f64));
                    entry.set(
                        "outcome",
                        JsonValue::from(match e.outcome {
                            EditOutcome::Applied => "applied",
                            EditOutcome::NoOp => "noop",
                        }),
                    );
                    JsonValue::Object(entry)
                })
                .collect();
            res.set("trace", JsonValue::Array(entries));
            format!("OK\t{}", JsonValue::Object(res).to_json_string())
        }
        Err(err) => format!("ERR\t{err}"),
    }
}

fn handle_resolve_settings(config_raw: Option<&str>, provider: Option<&str>) -> String {
    let Some(config_raw) = config_raw else {
        return "ERR\tmissing config".to_owned();
    };
    let Ok(cfg_doc) = JsonDoc::parse_str(config_raw) else {
        return "ERR\tinvalid config json".to_owned();
    };
    let Some(cfg_obj) = cfg_doc.root().as_object() else {
        return "ERR\tconfig must be object".to_owned();
    };
    let policy = ProtocolPolicyInput::from_config_json(cfg_obj);
    let provider_name = provider.filter(|p| !p.is_empty());
    let s = resolve_protocol_settings(&policy, provider_name);

    let mut rollout = JsonObject::new();
    rollout.set(
        "nativeChatCombos",
        JsonValue::Bool(s.rollout.native_chat_combos),
    );
    rollout.set(
        "managedMessagesNative",
        JsonValue::Bool(s.rollout.managed_messages_native),
    );
    rollout.set(
        "managedMessagesNativeOAuth",
        JsonValue::Bool(s.rollout.managed_messages_native_oauth),
    );
    rollout.set("directEncoders", JsonValue::Bool(s.rollout.direct_encoders));
    rollout.set(
        "antigravityDirect",
        JsonValue::Bool(s.rollout.antigravity_direct),
    );
    rollout.set(
        "geminiNativeAntigravity",
        JsonValue::Bool(s.rollout.gemini_native_antigravity),
    );
    rollout.set("shadowPlan", JsonValue::Bool(s.rollout.shadow_plan));

    let mut out = JsonObject::new();
    out.set(
        "unrepresentable",
        JsonValue::from(match s.unrepresentable {
            ocx_wire::UnrepresentablePolicy::Legacy => "legacy",
            ocx_wire::UnrepresentablePolicy::Reject => "reject",
        }),
    );
    out.set(
        "forcedToolChoice",
        JsonValue::from(match s.forced_tool_choice {
            ocx_wire::ForcedToolChoicePolicy::Default => "default",
            ocx_wire::ForcedToolChoicePolicy::Refuse => "refuse",
            ocx_wire::ForcedToolChoicePolicy::Auto => "auto",
        }),
    );
    out.set("rollout", JsonValue::Object(rollout));
    format!("OK\t{}", JsonValue::Object(out).to_json_string())
}

fn destination_from_json(
    obj: &JsonObject,
    policy: Option<&ProtocolPolicyInput>,
) -> DestinationFacts {
    let provider_name = obj
        .get("providerName")
        .and_then(JsonValue::as_str)
        .unwrap_or("p");
    let model_id = obj
        .get("modelId")
        .and_then(JsonValue::as_str)
        .unwrap_or("m");
    let adapter = obj
        .get("adapter")
        .and_then(JsonValue::as_str)
        .unwrap_or("openai-chat");
    let auth_mode = AuthMode::parse(obj.get("authMode").and_then(JsonValue::as_str));
    let base_url = obj.get("baseUrl").and_then(JsonValue::as_str).unwrap_or("");
    let embedding = obj
        .get("declaredEmbeddingModel")
        .and_then(JsonValue::as_bool)
        == Some(true);
    let instance = policy.and_then(|p| configured_anthropic_instance(p, Some(provider_name)));
    DestinationFacts::new(
        provider_name,
        model_id,
        adapter,
        auth_mode,
        base_url,
        embedding,
        instance,
    )
}

fn handle_chat_decline(route_raw: Option<&str>, body_raw: Option<&str>) -> String {
    let (Some(route_raw), Some(body_raw)) = (route_raw, body_raw) else {
        return "ERR\tmissing arguments".to_owned();
    };
    let (Ok(route_doc), Ok(body_doc)) =
        (JsonDoc::parse_str(route_raw), JsonDoc::parse_str(body_raw))
    else {
        return "ERR\tinvalid json".to_owned();
    };
    let (Some(r), Some(b)) = (route_doc.root().as_object(), body_doc.root().as_object()) else {
        return "ERR\texpected objects".to_owned();
    };
    let input = ChatRouteInput {
        destination: destination_from_json(r, None),
        is_combo_or_policy: r.get("isComboOrPolicy").and_then(JsonValue::as_bool) == Some(true),
        advisor_enabled: r.get("advisorEnabled").and_then(JsonValue::as_bool) == Some(true),
        advisor_internal: r.get("advisorInternal").and_then(JsonValue::as_bool) == Some(true),
        advisor_model_resolved: r.get("advisorModelResolved").and_then(JsonValue::as_bool)
            == Some(true),
        requires_vision_preprocessing: r
            .get("requiresVisionPreprocessing")
            .and_then(JsonValue::as_bool)
            == Some(true),
    };
    match native_chat_decline_reason(&input, b) {
        Some(code) => format!("OK\t{}", code.as_str()),
        None => "OK\tnone".to_owned(),
    }
}

fn handle_messages_decline(
    route_raw: Option<&str>,
    config_raw: Option<&str>,
    selector_raw: Option<&str>,
    body_raw: Option<&str>,
) -> String {
    let (Some(route_raw), Some(config_raw), Some(selector_raw), Some(body_raw)) =
        (route_raw, config_raw, selector_raw, body_raw)
    else {
        return "ERR\tmissing arguments".to_owned();
    };
    let (Ok(route_doc), Ok(cfg_doc), Ok(sel_doc), Ok(body_doc)) = (
        JsonDoc::parse_str(route_raw),
        JsonDoc::parse_str(config_raw),
        JsonDoc::parse_str(selector_raw),
        JsonDoc::parse_str(body_raw),
    ) else {
        return "ERR\tinvalid json".to_owned();
    };
    let (Some(r), Some(c), Some(s), Some(b)) = (
        route_doc.root().as_object(),
        cfg_doc.root().as_object(),
        sel_doc.root().as_object(),
        body_doc.root().as_object(),
    ) else {
        return "ERR\texpected objects".to_owned();
    };
    let policy = ProtocolPolicyInput::from_config_json(c);
    let input = MessagesRouteInput {
        destination: destination_from_json(r, Some(&policy)),
        is_combo_or_policy: r.get("isComboOrPolicy").and_then(JsonValue::as_bool) == Some(true),
        requires_vision_preprocessing: r
            .get("requiresVisionPreprocessing")
            .and_then(JsonValue::as_bool)
            == Some(true),
        policy,
        selector: MessagesSelectorInput {
            effort_row: s.get("effortRow").and_then(JsonValue::as_bool) == Some(true),
            fast_row: s.get("fastRow").and_then(JsonValue::as_bool) == Some(true),
            has_pinned_effort: s.get("hasPinnedEffort").and_then(JsonValue::as_bool) == Some(true),
            elides_blocked_skill: s.get("elidesBlockedSkill").and_then(JsonValue::as_bool)
                == Some(true),
            advisor_enabled: s.get("advisorEnabled").and_then(JsonValue::as_bool) == Some(true),
            advisor_model_resolved: s.get("advisorModelResolved").and_then(JsonValue::as_bool)
                == Some(true),
            web_search_sidecar_enabled: s
                .get("webSearchSidecarEnabled")
                .and_then(JsonValue::as_bool)
                .unwrap_or(true),
            web_search_backend_available: s
                .get("webSearchBackendAvailable")
                .and_then(JsonValue::as_bool),
            client_user_agent: s
                .get("clientUserAgent")
                .and_then(JsonValue::as_str)
                .map(str::to_owned),
        },
    };
    match native_messages_decline_reason(&input, b) {
        Some(code) => format!("OK\t{}", code.as_str()),
        None => "OK\tnone".to_owned(),
    }
}

fn handle_classify_route(input_raw: Option<&str>, body_raw: Option<&str>) -> String {
    let (Some(input_raw), Some(body_raw)) = (input_raw, body_raw) else {
        return "ERR\tmissing arguments".to_owned();
    };
    let (Ok(in_doc), Ok(body_doc)) = (JsonDoc::parse_str(input_raw), JsonDoc::parse_str(body_raw))
    else {
        return "ERR\tinvalid json".to_owned();
    };
    let (Some(inp), Some(body)) = (in_doc.root().as_object(), body_doc.root().as_object()) else {
        return "ERR\texpected objects".to_owned();
    };
    let inbound = match inp.get("inbound").and_then(JsonValue::as_str) {
        Some("chat") => Wire::Chat,
        Some("messages") => Wire::Messages,
        _ => Wire::Responses,
    };
    let policy = inp
        .get("config")
        .and_then(JsonValue::as_object)
        .map(ProtocolPolicyInput::from_config_json)
        .unwrap_or_default();
    let destination = inp
        .get("destination")
        .and_then(JsonValue::as_object)
        .map(|d| destination_from_json(d, Some(&policy)));
    let plan = classify_route_plan(
        &RouteClassifyInput {
            inbound,
            surface_enabled: inp
                .get("surfaceEnabled")
                .and_then(JsonValue::as_bool)
                .unwrap_or(true),
            policy,
            destination,
            is_combo_or_policy: inp.get("isComboOrPolicy").and_then(JsonValue::as_bool)
                == Some(true),
            direct_ir_eligible: inp.get("directIrEligible").and_then(JsonValue::as_bool)
                == Some(true),
            caller_owned_passthrough: inp
                .get("callerOwnedPassthrough")
                .and_then(JsonValue::as_bool)
                == Some(true),
            requires_vision_preprocessing: inp
                .get("requiresVisionPreprocessing")
                .and_then(JsonValue::as_bool)
                == Some(true),
            chat_effort_row: inp.get("chatEffortRow").and_then(JsonValue::as_bool) == Some(true),
            chat_advisor_enabled: false,
            chat_advisor_internal: false,
            chat_advisor_model_resolved: false,
            messages_selector: MessagesSelectorInput::default(),
        },
        body,
    );
    let summary = match plan {
        RoutePlan::Native { passthrough, .. } => match passthrough {
            NativePassthroughMode::Managed => "native:managed".to_owned(),
            NativePassthroughMode::CallerOwned => "native:caller_owned".to_owned(),
        },
        RoutePlan::Project { decline_reason, .. } => format!(
            "project:{}",
            decline_reason.map(|r| r.as_str()).unwrap_or("none")
        ),
        RoutePlan::Ir {
            direct,
            decline_reason,
            ..
        } => format!(
            "ir:{}:{}",
            if direct { "direct" } else { "bridge" },
            decline_reason.map(|r| r.as_str()).unwrap_or("none")
        ),
        RoutePlan::Blocked { reason, .. } => format!("blocked:{}", reason.as_str()),
    };
    format!("OK\t{summary}")
}
