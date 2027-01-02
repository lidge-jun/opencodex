//! Batch 1 Usage & Storage passive read routes:
//! - `GET /api/usage/summary`
//! - `GET /api/usage/recent` (strictly bounded)
//! - `GET /api/storage/summary` (passive read-only, 0 outbound calls, zero paths/secrets)

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use hyper::{Response, StatusCode, Uri};
use serde_json::{Map, Value, json};

use crate::errors::{HostError, RouteError};
use crate::management::{RespBody, json_response};
use crate::mgmt_routes::sanitize::sanitize_output_tree;
use crate::mgmt_routes::system::{KNOWN_STORE_FORMATS, read_state_manifest_summary};
use crate::secret::redact_text;
use crate::state::{HostState, RequestLogEntry, USAGE_READ_FLUSH_TIMEOUT, unix_now_ms};
use crate::usage_store::UsageRange;

pub const DEFAULT_RECENT_LIMIT: usize = 50;
pub const MAX_RECENT_LIMIT: usize = 200;
const MAX_STORAGE_SCAN_DEPTH: usize = 3;
const MAX_STORAGE_SCAN_ENTRIES: usize = 4_096;

/// `GET /api/usage/summary` — bounded flush + strict range/surface query validation.
pub async fn handle_usage_summary(state: &HostState, uri: &Uri) -> Response<RespBody> {
    let Ok((ranges, surfaces)) = parse_usage_summary_query(uri.query()) else {
        return HostError::from(RouteError::MalformedUsageQuery).to_http_response(None);
    };
    let surface = single_query_value(&surfaces, "all");
    let Some(parsed_range) = single_query_value(&ranges, "all")
        .and_then(UsageRange::parse)
        .filter(|_| surface == Some("all"))
    else {
        return HostError::from(RouteError::UnsupportedUsageFilter).to_http_response(None);
    };
    let _ = state
        .flush_usage_log_bounded(USAGE_READ_FLUSH_TIMEOUT)
        .await;
    let (summary, since) = state.summarize_usage_range(parsed_range);
    let load_stats = state.usage_load_stats();
    json_response(
        StatusCode::OK,
        &json!({
            "range": parsed_range.as_str(),
            "surface": "all",
            "since": since,
            "generatedAt": unix_now_ms(),
            "summary": summary,
            "loadStats": {
                "loadedLines": load_stats.loaded_lines,
                "skippedLines": load_stats.skipped_lines,
                "malformedLines": load_stats.malformed_lines,
                "oversizedLines": load_stats.oversized_lines,
                "hadReadError": load_stats.had_read_error,
            },
        }),
    )
}

struct RecentQuery {
    limit: usize,
    provider: Option<String>,
    model: Option<String>,
}

fn parse_recent_query(query: Option<&str>) -> Result<RecentQuery, (&'static str, &'static str)> {
    let mut limits = Vec::new();
    let mut providers = Vec::new();
    let mut models = Vec::new();
    if let Some(q) = query {
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
            let k = percent_decode(raw_k).ok_or(("invalid_query", "malformed query encoding"))?;
            let v = percent_decode(raw_v).ok_or(("invalid_query", "malformed query encoding"))?;
            match k.as_str() {
                "limit" => limits.push(v),
                "provider" => providers.push(v),
                "model" => models.push(v),
                _ => {}
            }
        }
    }

    let limit = if limits.is_empty() {
        DEFAULT_RECENT_LIMIT
    } else {
        let raw = single_query_value(&limits, "").ok_or((
            "invalid_limit",
            "conflicting duplicate limit query parameter",
        ))?;
        let parsed = raw.trim().parse::<usize>().map_err(|_| {
            (
                "invalid_limit",
                "limit must be an integer between 1 and 200",
            )
        })?;
        if !(1..=MAX_RECENT_LIMIT).contains(&parsed) {
            return Err((
                "invalid_limit",
                "limit must be an integer between 1 and 200",
            ));
        }
        parsed
    };

    let provider = if providers.is_empty() {
        None
    } else {
        let raw = single_query_value(&providers, "").ok_or((
            "invalid_filter",
            "conflicting duplicate provider query parameter",
        ))?;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err(("invalid_filter", "provider filter must be 1..=128 chars"));
        }
        Some(trimmed.to_owned())
    };

    let model = if models.is_empty() {
        None
    } else {
        let raw = single_query_value(&models, "").ok_or((
            "invalid_filter",
            "conflicting duplicate model query parameter",
        ))?;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 256 {
            return Err(("invalid_filter", "model filter must be 1..=256 chars"));
        }
        Some(trimmed.to_owned())
    };

    Ok(RecentQuery {
        limit,
        provider,
        model,
    })
}

/// Allowlist-projected recent usage row so raw unredacted `extra` fields or
/// sensitive text never leak on the management wire.
fn project_recent_entry(entry: &RequestLogEntry) -> Value {
    let mut row = Map::new();
    row.insert("requestId".into(), json!(redact_text(&entry.request_id)));
    row.insert("timestamp".into(), json!(entry.timestamp));
    row.insert("provider".into(), json!(redact_text(&entry.provider)));
    row.insert("model".into(), json!(redact_text(&entry.model)));
    if let Some(req_model) = &entry.requested_model {
        row.insert("requestedModel".into(), json!(redact_text(req_model)));
    }
    row.insert("status".into(), json!(entry.status));
    row.insert("durationMs".into(), json!(entry.duration_ms));
    if let Some(ts) = &entry.terminal_status {
        row.insert("terminalStatus".into(), json!(redact_text(ts)));
    }
    if let Some(cr) = &entry.close_reason {
        row.insert("closeReason".into(), json!(redact_text(cr)));
    }
    if let Some(ec) = &entry.error_code {
        row.insert("errorCode".into(), json!(redact_text(ec)));
    }
    if let Some(src) = &entry.terminal_source {
        row.insert("terminalSource".into(), json!(redact_text(src)));
    }
    row.insert(
        "usageStatus".into(),
        json!(redact_text(&entry.usage_status)),
    );
    if let Some(usage) = &entry.usage {
        row.insert(
            "usage".into(),
            json!({
                "inputTokens": usage.input_tokens,
                "outputTokens": usage.output_tokens,
                "totalTokens": usage.effective_total_tokens(entry.total_tokens),
            }),
        );
    }
    if let Some(total) = entry.total_tokens {
        row.insert("totalTokens".into(), json!(total));
    }
    row.insert("attemptCount".into(), json!(entry.attempts.len()));
    if let Some(spend) = &entry.spend {
        row.insert(
            "spend".into(),
            json!({
                "sends": spend.sends,
                "settled": spend.settled,
                "unresolved": spend.unresolved,
            }),
        );
    }
    Value::Object(row)
}

/// `GET /api/usage/recent` — strictly bounded, newest-first recent usage entries.
pub async fn handle_usage_recent(state: &HostState, uri: &Uri) -> Response<RespBody> {
    let query = match parse_recent_query(uri.query()) {
        Ok(q) => q,
        Err((code, message)) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({
                    "error": {
                        "type": "invalid_request_error",
                        "code": code,
                        "message": message,
                    }
                }),
            );
        }
    };
    let _ = state
        .flush_usage_log_bounded(USAGE_READ_FLUSH_TIMEOUT)
        .await;
    let (total, logs) = state.snapshot_logs();

    let mut matched = 0usize;
    let mut entries = Vec::with_capacity(query.limit.min(logs.len()));
    for entry in logs.iter().rev() {
        if let Some(ref p) = query.provider
            && entry.provider != *p
        {
            continue;
        }
        if let Some(ref m) = query.model
            && entry.model != *m
            && entry.requested_model.as_deref() != Some(m.as_str())
        {
            continue;
        }
        matched += 1;
        if entries.len() < query.limit {
            entries.push(project_recent_entry(entry));
        }
    }
    let returned = entries.len();
    let truncated = matched > returned || total > logs.len() as u64;

    json_response(
        StatusCode::OK,
        &sanitize_output_tree(json!({
            "timeZone": "UTC",
            "generatedAt": unix_now_ms(),
            "limit": query.limit,
            "total": total,
            "matched": matched,
            "returned": returned,
            "truncated": truncated,
            "entries": entries,
        })),
    )
}

#[derive(Default)]
struct CategoryTotals {
    bytes: u64,
    file_count: u64,
}

#[derive(Default)]
struct PassiveHomeScan {
    categories: BTreeMap<&'static str, CategoryTotals>,
    total_bytes: u64,
    total_files: u64,
    usage_plain_bytes: u64,
    usage_plain_exists: bool,
    usage_segments_bytes: u64,
    compressed_parts: u64,
    waiting_files: u64,
    scan_truncated: bool,
    visited: usize,
}

fn classify_home_entry(top_name: &str, file_name: &str) -> &'static str {
    if top_name == "usage.jsonl" || top_name == "usage-segments" {
        "usage_ledger"
    } else if top_name == "config.json" || top_name.starts_with("config-mutation") {
        "config"
    } else if top_name == "state-manifest.json" {
        "state_manifest"
    } else if top_name == "feature-safety.json" {
        "feature_safety"
    } else if matches!(
        top_name,
        "admin-api-token"
            | "auth.json"
            | "dashboard-sessions.json"
            | "local-attestation-secret"
            | "gui-pair-intents"
    ) {
        "auth_and_sessions"
    } else if file_name.ends_with(".jsonl") || file_name.ends_with(".log") {
        "logs_and_debug"
    } else {
        "other"
    }
}

fn scan_home_passive(dir: &Path, top_name: Option<&str>, depth: usize, acc: &mut PassiveHomeScan) {
    if depth > MAX_STORAGE_SCAN_DEPTH {
        acc.scan_truncated = true;
        return;
    }
    if acc.visited >= MAX_STORAGE_SCAN_ENTRIES {
        acc.scan_truncated = true;
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if acc.visited >= MAX_STORAGE_SCAN_ENTRIES {
            acc.scan_truncated = true;
            return;
        }
        acc.visited += 1;
        let path = entry.path();
        // Passive symlink_metadata: never follow symlinks, never open files or SQLite DBs.
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let ft = meta.file_type();
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let top = top_name.unwrap_or(&name_str);
        if ft.is_dir() {
            scan_home_passive(&path, Some(top), depth + 1, acc);
        } else if ft.is_file() {
            let bytes = meta.len();
            acc.total_bytes = acc.total_bytes.saturating_add(bytes);
            acc.total_files = acc.total_files.saturating_add(1);
            let cat_key = classify_home_entry(top, &name_str);
            let cat = acc.categories.entry(cat_key).or_default();
            cat.bytes = cat.bytes.saturating_add(bytes);
            cat.file_count = cat.file_count.saturating_add(1);

            if depth == 0 && name_str == "usage.jsonl" {
                acc.usage_plain_exists = true;
                acc.usage_plain_bytes = bytes;
            } else if top == "usage-segments" {
                acc.usage_segments_bytes = acc.usage_segments_bytes.saturating_add(bytes);
                if name_str.ends_with(".jsonl.zst") {
                    acc.compressed_parts = acc.compressed_parts.saturating_add(1);
                } else if name_str.ends_with(".pending.jsonl") {
                    acc.waiting_files = acc.waiting_files.saturating_add(1);
                }
            }
        }
    }
}

/// `GET /api/storage/summary` — passive read-only home storage summary.
/// Zero outbound calls, zero file writes, zero SQLite opens, zero absolute paths or usernames.
pub fn handle_storage_summary(state: &HostState) -> Response<RespBody> {
    let manifest = read_state_manifest_summary(&state.home_dir);
    let mut scan = PassiveHomeScan::default();
    scan_home_passive(&state.home_dir, None, 0, &mut scan);

    const ORDERED_CATEGORIES: [(&str, &str); 7] = [
        ("config", "Configuration"),
        ("usage_ledger", "Usage ledger"),
        ("state_manifest", "State manifest"),
        ("feature_safety", "Feature safety"),
        ("auth_and_sessions", "Auth and sessions"),
        ("logs_and_debug", "Logs and debug"),
        ("other", "Other"),
    ];
    let categories: Vec<Value> = ORDERED_CATEGORIES
        .iter()
        .map(|(key, label)| {
            let totals = scan.categories.get(key);
            json!({
                "key": key,
                "label": label,
                "bytes": totals.map_or(0, |t| t.bytes),
                "fileCount": totals.map_or(0, |t| t.file_count),
            })
        })
        .collect();

    let stored_usage_bytes = scan
        .usage_plain_bytes
        .saturating_add(scan.usage_segments_bytes);

    json_response(
        StatusCode::OK,
        &json!({
            "generatedAt": unix_now_ms(),
            "outboundCalls": 0,
            "scanTruncated": scan.scan_truncated,
            "total": {
                "bytes": scan.total_bytes,
                "fileCount": scan.total_files,
            },
            "categories": categories,
            "usageLedger": {
                "exists": scan.usage_plain_exists || scan.compressed_parts > 0 || scan.waiting_files > 0,
                "plainBytes": scan.usage_plain_bytes,
                "storedBytes": stored_usage_bytes,
                "compressedParts": scan.compressed_parts,
                "waitingFiles": scan.waiting_files,
            },
            "stateManifest": {
                "schema": manifest.schema,
                "status": manifest.status,
                "writtenBy": {
                    "version": manifest.written_by_version,
                    "engine": manifest.written_by_engine,
                },
                "knownStoreCount": KNOWN_STORE_FORMATS.len(),
                "recordedStoreCount": manifest.recorded_store_count,
            },
        }),
    )
}

fn single_query_value<'a>(values: &'a [String], default: &'a str) -> Option<&'a str> {
    let first = values.first().map_or(default, String::as_str);
    values.iter().all(|v| v == first).then_some(first)
}

fn parse_usage_summary_query(query: Option<&str>) -> Result<(Vec<String>, Vec<String>), ()> {
    let mut ranges = Vec::new();
    let mut surfaces = Vec::new();
    if let Some(q) = query {
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
            let k = percent_decode(raw_k).ok_or(())?;
            let v = percent_decode(raw_v).ok_or(())?;
            match k.as_str() {
                "range" => ranges.push(v),
                "surface" => surfaces.push(v),
                _ => {}
            }
        }
    }
    Ok((ranges, surfaces))
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                let hi = hex_nibble(*bytes.get(i + 1)?)?;
                let lo = hex_nibble(*bytes.get(i + 2)?)?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
