use std::collections::BTreeSet;

use crate::ir::{
    FeatureDisposition, LossReport, ProtocolFeature, ProtocolHop, ProtocolReasonCode, UpstreamWire,
    Wire, feature_effects_for_path,
};
use crate::json_doc::{JsString, JsonObject, JsonValue};

pub fn obj_str<'a>(obj: &'a JsonObject, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(JsonValue::as_str)
}

pub fn obj_non_empty_str<'a>(obj: &'a JsonObject, key: &str) -> Option<&'a str> {
    obj_str(obj, key).filter(|s| !s.is_empty())
}

pub fn obj_bool(obj: &JsonObject, key: &str) -> Option<bool> {
    obj.get(key).and_then(JsonValue::as_bool)
}

pub fn obj_f64(obj: &JsonObject, key: &str) -> Option<f64> {
    obj.get(key)
        .and_then(JsonValue::as_f64)
        .filter(|n| n.is_finite())
}

pub fn obj_u64(obj: &JsonObject, key: &str) -> Option<u64> {
    let n = obj_f64(obj, key)?;
    if n < 0.0 || n.fract() != 0.0 || n > 9_007_199_254_740_991.0 {
        return None;
    }
    Some(n as u64)
}

pub fn obj_arr<'a>(obj: &'a JsonObject, key: &str) -> Option<&'a [JsonValue]> {
    obj.get(key).and_then(JsonValue::as_array)
}

pub fn obj_map<'a>(obj: &'a JsonObject, key: &str) -> Option<&'a JsonObject> {
    obj.get(key).and_then(JsonValue::as_object)
}

pub fn json_obj(entries: impl IntoIterator<Item = (&'static str, JsonValue)>) -> JsonObject {
    let mut obj = JsonObject::new();
    for (k, v) in entries {
        obj.set(k, v);
    }
    obj
}

pub fn parse_data_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.strip_suffix(";base64")?;
    let mime = mime.split(';').next().unwrap_or("").trim();
    if mime.is_empty() || data.is_empty() {
        return None;
    }
    Some((mime, data))
}

pub fn namespaced_tool_name(namespace: Option<&str>, name: &str) -> String {
    match namespace {
        Some(ns) if !ns.is_empty() => format!("mcp__{ns}__{name}"),
        _ => name.to_owned(),
    }
}

pub fn effort_for_thinking_budget(budget: u64) -> &'static str {
    if budget <= 4096 {
        "low"
    } else if budget <= 16_384 {
        "medium"
    } else {
        "high"
    }
}

pub fn json_string_val(s: impl Into<String>) -> JsonValue {
    JsonValue::String(JsString::from(s.into()))
}

pub fn build_loss_report(
    inbound: Wire,
    upstream: UpstreamWire,
    present: &BTreeSet<ProtocolFeature>,
    extra_reasons: Vec<ProtocolReasonCode>,
) -> LossReport {
    let path = [inbound.as_hop(), ProtocolHop::Ir, upstream.as_hop()];
    let mut report = feature_effects_for_path(inbound, &path, present);
    for reason in extra_reasons {
        if !report.reason_codes.contains(&reason) {
            report.reason_codes.push(reason);
        }
    }
    if !report.unrepresentable_features.is_empty()
        && !report
            .reason_codes
            .contains(&ProtocolReasonCode::FeatureUnrepresentable)
    {
        report
            .reason_codes
            .push(ProtocolReasonCode::FeatureUnrepresentable);
    }
    report
}

pub fn loss_has_unsupported(report: &LossReport) -> bool {
    report
        .effects
        .iter()
        .any(|e| e.disposition == FeatureDisposition::Unsupported)
}

pub fn scan_chat_features(obj: &JsonObject) -> BTreeSet<ProtocolFeature> {
    let mut features = BTreeSet::new();
    if obj_arr(obj, "tools").is_some_and(|a| !a.is_empty())
        || obj_arr(obj, "functions").is_some_and(|a| !a.is_empty())
    {
        features.insert(ProtocolFeature::RequestTools);
    }
    if let Some(n) = obj_f64(obj, "n")
        && n > 1.0
    {
        features.insert(ProtocolFeature::RequestMultipleChoices);
    }
    if obj_bool(obj, "logprobs") == Some(true)
        || obj.get("top_logprobs").is_some_and(|v| !v.is_null())
    {
        features.insert(ProtocolFeature::RequestLogprobs);
    }
    if obj_map(obj, "logit_bias").is_some_and(|m| !m.is_empty()) {
        features.insert(ProtocolFeature::RequestLogitBias);
    }
    if obj.get("seed").is_some_and(|v| !v.is_null()) {
        features.insert(ProtocolFeature::RequestSeed);
    }
    if obj.get("audio").is_some_and(|v| !v.is_null())
        || obj_arr(obj, "modalities")
            .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("audio")))
    {
        features.insert(ProtocolFeature::RequestAudio);
    }
    if obj.get("prediction").is_some_and(|v| !v.is_null()) {
        features.insert(ProtocolFeature::RequestPrediction);
    }
    if obj_map(obj, "response_format").is_some_and(|rf| obj_str(rf, "type") != Some("text")) {
        features.insert(ProtocolFeature::RequestResponseFormat);
    }
    if obj_non_empty_str(obj, "reasoning_effort").is_some()
        || obj_map(obj, "reasoning").is_some()
        || obj_map(obj, "thinking").is_some()
    {
        features.insert(ProtocolFeature::RequestReasoning);
    }
    if let Some(messages) = obj_arr(obj, "messages") {
        for msg in messages {
            let Some(m) = msg.as_object() else {
                continue;
            };
            if let Some(parts) = obj_arr(m, "content") {
                for part in parts {
                    let Some(p) = part.as_object() else {
                        continue;
                    };
                    match obj_str(p, "type") {
                        Some("image_url" | "image" | "input_image") => {
                            features.insert(ProtocolFeature::RequestImages);
                        }
                        Some("file" | "input_file") => {
                            features.insert(ProtocolFeature::RequestDocuments);
                        }
                        Some("input_audio") => {
                            features.insert(ProtocolFeature::RequestAudio);
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    features
}

pub fn scan_messages_features(obj: &JsonObject) -> BTreeSet<ProtocolFeature> {
    let mut features = BTreeSet::new();
    if obj_arr(obj, "tools").is_some_and(|a| !a.is_empty()) {
        features.insert(ProtocolFeature::RequestTools);
    }
    if obj.get("top_k").is_some_and(|v| !v.is_null()) {
        features.insert(ProtocolFeature::RequestTopK);
    }
    if obj.get("cache_control").is_some_and(|v| !v.is_null()) {
        features.insert(ProtocolFeature::RequestCacheControl);
    }
    if let Some(thinking) = obj_map(obj, "thinking") {
        features.insert(ProtocolFeature::RequestReasoning);
        if obj_u64(thinking, "budget_tokens").is_some() {
            features.insert(ProtocolFeature::RequestThinkingBudget);
        }
    }
    if let Some(oc) = obj_map(obj, "output_config") {
        if obj_non_empty_str(oc, "effort").is_some() {
            features.insert(ProtocolFeature::RequestReasoning);
        }
        if obj_map(oc, "format").is_some() {
            features.insert(ProtocolFeature::RequestResponseFormat);
        }
    }
    for container in ["system", "tools"] {
        if let Some(items) = obj_arr(obj, container) {
            for item in items {
                if item
                    .as_object()
                    .is_some_and(|b| b.get("cache_control").is_some_and(|v| !v.is_null()))
                {
                    features.insert(ProtocolFeature::RequestCacheControl);
                }
            }
        }
    }
    if let Some(messages) = obj_arr(obj, "messages") {
        for msg in messages {
            let Some(m) = msg.as_object() else {
                continue;
            };
            if let Some(parts) = obj_arr(m, "content") {
                for part in parts {
                    let Some(p) = part.as_object() else {
                        continue;
                    };
                    if p.get("cache_control").is_some_and(|v| !v.is_null()) {
                        features.insert(ProtocolFeature::RequestCacheControl);
                    }
                    match obj_str(p, "type") {
                        Some("image") => {
                            features.insert(ProtocolFeature::RequestImages);
                        }
                        Some("document") => {
                            features.insert(ProtocolFeature::RequestDocuments);
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    features
}

pub fn scan_responses_features(obj: &JsonObject) -> BTreeSet<ProtocolFeature> {
    let mut features = BTreeSet::new();
    if let Some(tools) = obj_arr(obj, "tools")
        && !tools.is_empty()
    {
        features.insert(ProtocolFeature::RequestTools);
        for t in tools {
            if let Some(to) = t.as_object()
                && matches!(
                    obj_str(to, "type"),
                    Some("web_search" | "web_search_preview" | "image_generation" | "image_gen")
                )
            {
                features.insert(ProtocolFeature::RequestHostedTools);
            }
        }
    }
    if obj_non_empty_str(obj, "previous_response_id").is_some() {
        features.insert(ProtocolFeature::RequestPreviousResponseId);
    }
    if obj_bool(obj, "store") == Some(true) {
        features.insert(ProtocolFeature::RequestStore);
    }
    if obj_bool(obj, "background") == Some(true) {
        features.insert(ProtocolFeature::RequestBackground);
    }
    if obj_map(obj, "reasoning").is_some() {
        features.insert(ProtocolFeature::RequestReasoning);
    }
    if obj_map(obj, "text")
        .and_then(|t| obj_map(t, "format"))
        .is_some()
    {
        features.insert(ProtocolFeature::RequestResponseFormat);
    }
    if obj.get("top_logprobs").is_some_and(|v| !v.is_null()) {
        features.insert(ProtocolFeature::RequestLogprobs);
    }
    if let Some(input) = obj_arr(obj, "input") {
        for item in input {
            let Some(io) = item.as_object() else {
                continue;
            };
            if obj_str(io, "type") == Some("compaction_trigger") {
                features.insert(ProtocolFeature::RequestCompaction);
            }
            if let Some(parts) = obj_arr(io, "content") {
                for p in parts {
                    if let Some(po) = p.as_object() {
                        match obj_str(po, "type") {
                            Some("input_image") => {
                                features.insert(ProtocolFeature::RequestImages);
                            }
                            Some("input_file") => {
                                features.insert(ProtocolFeature::RequestDocuments);
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }
    features
}
