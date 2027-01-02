use std::collections::HashSet;

use serde_json::Value;

use super::operations::{
    EffectMark, EffectPhase, EnrollReservation, LinkOperation, OperationEffect,
    OperationErrorRecord, OperationKind, OperationState, OperationsJournal, OperationsJournalError,
    PurgeReceipt,
};
use super::parse_iso8601_ms;
use super::ssh_argv::{check_explicit_route_value, is_link_port, is_ssh_alias};

const ENTRY_KEYS: &[&str] = &[
    "operationId",
    "kind",
    "alias",
    "digest",
    "createdAt",
    "updatedAt",
    "state",
    "reserved",
    "linkId",
    "effects",
    "error",
    "receipt",
    "finishedAt",
    "resolvedAt",
    "childResidual",
];

const RESERVED_KEYS: &[&str] = &[
    "linkId",
    "apiKeyId",
    "tunnelPort",
    "explicitRoute",
    "exclusive",
];

pub fn is_operation_id(value: &str) -> bool {
    let b = value.as_bytes();
    (1..=128).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'-'))
}

pub fn is_link_id(value: &str) -> bool {
    let Some(hex) = value.strip_prefix("lnk_") else {
        return false;
    };
    hex.len() == 16 && hex.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_api_key_id(value: &str) -> bool {
    let b = value.as_bytes();
    (1..=256).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b':' | b'-'))
}

pub fn is_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_error_code(value: &str) -> bool {
    let b = value.as_bytes();
    (1..=64).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b[1..]
            .iter()
            .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
}

pub fn parse_operations_journal(text: &str) -> Result<OperationsJournal, OperationsJournalError> {
    let raw: Value = serde_json::from_str(text)
        .map_err(|_| OperationsJournalError("operations.json is not valid JSON".to_owned()))?;
    let Some(body) = raw.as_object() else {
        return Err(OperationsJournalError(
            "operations.json is not an object".to_owned(),
        ));
    };
    if body.len() != 2
        || body.get("version").and_then(Value::as_u64) != Some(1)
        || !body.get("operations").is_some_and(Value::is_array)
    {
        return Err(OperationsJournalError(
            "operations.json has an unsupported shape".to_owned(),
        ));
    }
    let arr = body["operations"].as_array().expect("checked is_array");
    let mut operations = Vec::with_capacity(arr.len());
    let mut ids = HashSet::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let entry = parse_entry(item, idx)?;
        if !ids.insert(entry.operation_id.clone()) {
            return Err(OperationsJournalError(
                "operations.json has duplicate operation ids".to_owned(),
            ));
        }
        operations.push(entry);
    }
    Ok(OperationsJournal {
        version: 1,
        operations,
    })
}

fn parse_entry(value: &Value, index: usize) -> Result<LinkOperation, OperationsJournalError> {
    let fail =
        |field: &str| OperationsJournalError(format!("operations[{index}].{field} is invalid"));
    let Some(raw) = value.as_object() else {
        return Err(OperationsJournalError(format!(
            "operations[{index}] is not an object"
        )));
    };
    for key in raw.keys() {
        if !ENTRY_KEYS.contains(&key.as_str()) {
            return Err(OperationsJournalError(format!(
                "operations[{index}] has an unknown field {}",
                serde_json::to_string(key).unwrap_or_else(|_| format!("\"{key}\""))
            )));
        }
    }
    let operation_id = raw
        .get("operationId")
        .and_then(Value::as_str)
        .filter(|s| is_operation_id(s))
        .ok_or_else(|| fail("operationId"))?
        .to_owned();
    let kind = match raw.get("kind").and_then(Value::as_str) {
        Some("enroll") => OperationKind::Enroll,
        Some("revoke") => OperationKind::Revoke,
        _ => return Err(fail("kind")),
    };
    let alias = raw
        .get("alias")
        .and_then(Value::as_str)
        .filter(|s| is_ssh_alias(s))
        .ok_or_else(|| fail("alias"))?
        .to_owned();
    let digest = raw
        .get("digest")
        .and_then(Value::as_str)
        .filter(|s| is_digest(s))
        .ok_or_else(|| fail("digest"))?
        .to_owned();
    let created_at = parse_time_field(raw.get("createdAt"), &fail("createdAt"))?;
    let updated_at = parse_time_field(raw.get("updatedAt"), &fail("updatedAt"))?;
    let state = match raw.get("state").and_then(Value::as_str) {
        Some("open") => OperationState::Open,
        Some("committed") => OperationState::Committed,
        Some("failed_clean") => OperationState::FailedClean,
        Some("residual") => OperationState::Residual,
        Some("unknown") => OperationState::Unknown,
        _ => return Err(fail("state")),
    };

    let (reserved, link_id) = parse_kind_fields(raw, kind, &fail)?;
    let effects = parse_effects(raw.get("effects"), kind, &fail)?;
    let error = parse_error(raw.get("error"), &fail)?;
    let receipt = parse_receipt(raw.get("receipt"), link_id.as_deref(), &fail)?;

    let finished_at = match raw.get("finishedAt") {
        None => None,
        Some(v) => Some(parse_time_field(Some(v), &fail("finishedAt"))?),
    };
    if (state == OperationState::Open) != finished_at.is_none() {
        return Err(fail("finishedAt"));
    }
    let resolved_at = match raw.get("resolvedAt") {
        None => None,
        Some(v) => {
            if !matches!(state, OperationState::Residual | OperationState::Unknown) {
                return Err(fail("resolvedAt"));
            }
            Some(parse_time_field(Some(v), &fail("resolvedAt"))?)
        }
    };
    let child_residual = match raw.get("childResidual") {
        None => None,
        Some(Value::Bool(true)) if kind == OperationKind::Enroll => Some(true),
        _ => return Err(fail("childResidual")),
    };

    Ok(LinkOperation {
        operation_id,
        kind,
        alias,
        digest,
        created_at,
        updated_at,
        state,
        reserved,
        link_id,
        effects,
        error,
        receipt,
        finished_at,
        resolved_at,
        child_residual,
    })
}

fn parse_time_field(
    val: Option<&Value>,
    err: &OperationsJournalError,
) -> Result<String, OperationsJournalError> {
    val.and_then(Value::as_str)
        .filter(|s| parse_iso8601_ms(s).is_some())
        .map(str::to_owned)
        .ok_or_else(|| err.clone())
}

fn parse_kind_fields(
    raw: &serde_json::Map<String, Value>,
    kind: OperationKind,
    fail: &dyn Fn(&str) -> OperationsJournalError,
) -> Result<(Option<EnrollReservation>, Option<String>), OperationsJournalError> {
    match kind {
        OperationKind::Enroll => {
            let res = raw
                .get("reserved")
                .and_then(Value::as_object)
                .ok_or_else(|| fail("reserved"))?;
            for key in res.keys() {
                if !RESERVED_KEYS.contains(&key.as_str()) {
                    return Err(fail("reserved"));
                }
            }
            let r_link_id = res
                .get("linkId")
                .and_then(Value::as_str)
                .filter(|s| is_link_id(s))
                .ok_or_else(|| fail("reserved.linkId"))?
                .to_owned();
            let r_api_key_id = res
                .get("apiKeyId")
                .and_then(Value::as_str)
                .filter(|s| is_api_key_id(s))
                .ok_or_else(|| fail("reserved.apiKeyId"))?
                .to_owned();
            let r_tunnel_port = match res.get("tunnelPort") {
                Some(Value::Null) => None,
                Some(v) => {
                    let port = v
                        .as_u64()
                        .and_then(|p| u16::try_from(p).ok())
                        .filter(|&p| is_link_port(p))
                        .ok_or_else(|| fail("reserved.tunnelPort"))?;
                    Some(port)
                }
                None => return Err(fail("reserved.tunnelPort")),
            };
            let exclusive = match res.get("exclusive") {
                None => None,
                Some(Value::Bool(true)) => Some(true),
                _ => return Err(fail("reserved.exclusive")),
            };
            let explicit_route = match res.get("explicitRoute") {
                None => None,
                Some(v) => {
                    let parsed = check_explicit_route_value(v)
                        .map_err(|_| fail("reserved.explicitRoute"))?;
                    if exclusive != Some(true) {
                        return Err(fail("reserved.explicitRoute"));
                    }
                    Some(parsed)
                }
            };
            if raw.contains_key("linkId") || raw.contains_key("receipt") {
                return Err(fail("linkId"));
            }
            Ok((
                Some(EnrollReservation {
                    link_id: r_link_id,
                    api_key_id: r_api_key_id,
                    tunnel_port: r_tunnel_port,
                    explicit_route,
                    exclusive,
                }),
                None,
            ))
        }
        OperationKind::Revoke => {
            if raw.contains_key("reserved") {
                return Err(fail("reserved"));
            }
            let r_link_id = raw
                .get("linkId")
                .and_then(Value::as_str)
                .filter(|s| is_link_id(s))
                .ok_or_else(|| fail("linkId"))?
                .to_owned();
            Ok((None, Some(r_link_id)))
        }
    }
}

fn parse_effects(
    val: Option<&Value>,
    kind: OperationKind,
    fail: &dyn Fn(&str) -> OperationsJournalError,
) -> Result<Vec<EffectMark>, OperationsJournalError> {
    let arr = val
        .and_then(Value::as_array)
        .ok_or_else(|| fail("effects"))?;
    let mut effects = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let field = format!("effects[{idx}]");
        let m = item
            .as_object()
            .filter(|o| {
                o.len() == 3
                    && o.contains_key("at")
                    && o.contains_key("effect")
                    && o.contains_key("phase")
            })
            .ok_or_else(|| fail(&field))?;
        let effect = m
            .get("effect")
            .and_then(Value::as_str)
            .and_then(OperationEffect::parse)
            .filter(|e| e.valid_for(kind))
            .ok_or_else(|| fail(&field))?;
        let phase = match m.get("phase").and_then(Value::as_str) {
            Some("intent") => EffectPhase::Intent,
            Some("done") => EffectPhase::Done,
            _ => return Err(fail(&field)),
        };
        let at = parse_time_field(m.get("at"), &fail(&field))?;
        effects.push(EffectMark { effect, phase, at });
    }
    Ok(effects)
}

fn parse_error(
    val: Option<&Value>,
    fail: &dyn Fn(&str) -> OperationsJournalError,
) -> Result<Option<OperationErrorRecord>, OperationsJournalError> {
    let Some(v) = val else {
        return Ok(None);
    };
    let e = v
        .as_object()
        .filter(|o| o.len() == 2 && o.contains_key("code") && o.contains_key("status"))
        .ok_or_else(|| fail("error"))?;
    let code = e
        .get("code")
        .and_then(Value::as_str)
        .filter(|s| is_error_code(s))
        .ok_or_else(|| fail("error"))?
        .to_owned();
    let status = e
        .get("status")
        .and_then(Value::as_u64)
        .filter(|&s| (400..=599).contains(&s))
        .ok_or_else(|| fail("error"))? as u16;
    Ok(Some(OperationErrorRecord { code, status }))
}

fn parse_receipt(
    val: Option<&Value>,
    link_id: Option<&str>,
    fail: &dyn Fn(&str) -> OperationsJournalError,
) -> Result<Option<PurgeReceipt>, OperationsJournalError> {
    let Some(v) = val else {
        return Ok(None);
    };
    let p = v
        .as_object()
        .filter(|o| o.len() == 2 && o.contains_key("purged") && o.contains_key("linkId"))
        .ok_or_else(|| fail("receipt"))?;
    if p.get("purged") != Some(&Value::Bool(true)) {
        return Err(fail("receipt"));
    }
    let r_id = p
        .get("linkId")
        .and_then(Value::as_str)
        .ok_or_else(|| fail("receipt"))?;
    if link_id != Some(r_id) {
        return Err(fail("receipt"));
    }
    Ok(Some(PurgeReceipt {
        purged: true,
        link_id: r_id.to_owned(),
    }))
}
