use std::collections::HashSet;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::expand::validate_lowered_agent_indices;
use super::owner::{valid_replay_owner_key, validate_providers_object};
use super::private_fs::{
    SafeReadError, create_private_new, csprng_hex, enforce_private_file_mode, ensure_private_dir,
    is_symlink_or_reparse, publish_private_no_replace, read_regular_nofollow, sha256_hex,
    sync_dir_best_effort,
};

pub const RESPONSE_SPILL_VERSION: u32 = 1;
pub const RESPONSE_SPILL_DIR_NAME: &str = "responses-state-spill";
pub const RESPONSE_SPILL_ORPHAN_GRACE_MS: i64 = 15 * 60_000;
pub const RESPONSE_SPILL_SCAN_MAX: usize = 4_096;
pub const RESPONSE_SPILL_CLEANUP_MAX: usize = 512;
pub const MAX_RESPONSE_SPILL_PAYLOAD_BYTES: usize = 256 * 1024 * 1024;
const RESPONSE_SPILL_PUBLISH_RETRIES: usize = 64;
const CODEC_KEY: &str = "ocxSpillCodec";
const CODEC_ZSTD: &str = "zstd/1";

static SPILL_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseSpillPayload {
    pub version: u32,
    pub response_id: String,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay_owner_key: Option<String>,
    pub items: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lowered_agent_indices: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_output_start: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub providers: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unforced_store_false: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseSpillRef {
    pub version: u32,
    pub file_name: String,
    pub digest: String,
    pub payload_bytes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResponseSpillReadError {
    Missing,
    Corrupt,
    TooLarge,
    /// Valid `ocxSpillCodec: "zstd/1"` envelope written by TypeScript that this crate
    /// cannot decode without a zstd dependency; callers must preserve the stub and file.
    UnsupportedCodec,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ResponseSpillCleanupResult {
    pub scanned: usize,
    pub removed: usize,
    pub failed: usize,
    pub bytes_removed: u64,
    pub exhausted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResponseSpillDirInspection {
    pub scanned: usize,
    pub truncated: bool,
    pub files: usize,
    pub bytes: u64,
    pub owned_files: usize,
    pub owned_bytes: u64,
    pub orphan_files: usize,
    pub orphan_bytes: u64,
    pub format_refusal: Option<String>,
}

pub fn response_spill_directory(home: &Path) -> PathBuf {
    let base = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    base.join(RESPONSE_SPILL_DIR_NAME)
}

fn sanitize_response_id(response_id: &str) -> String {
    let mut out = String::new();
    let mut prev_underscore = false;
    for ch in response_id.chars() {
        let allowed = ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-');
        if allowed {
            if ch == '_' {
                if !prev_underscore {
                    out.push('_');
                    prev_underscore = true;
                }
            } else {
                out.push(ch);
                prev_underscore = false;
            }
        } else if !prev_underscore {
            out.push('_');
            prev_underscore = true;
        }
        if out.len() >= 80 {
            break;
        }
    }
    if out.is_empty() {
        "response".to_owned()
    } else {
        out
    }
}

pub(crate) struct ParsedSpillName<'a> {
    pub(crate) id_digest: &'a str,
    pub(crate) content_digest: &'a str,
    pub(crate) generation: u64,
    pub(crate) payload_bytes: usize,
}

pub(crate) fn parse_owned_spill_name(name: &str) -> Option<ParsedSpillName<'_>> {
    let stem = name.strip_suffix(".spill.json")?;
    let (rest, bytes_str) = stem.rsplit_once('.')?;
    let (rest, gen_str) = rest.rsplit_once('.')?;
    let (rest, content_digest) = rest.rsplit_once('.')?;
    let (prefix, id_digest) = rest.rsplit_once('.')?;
    if prefix.is_empty()
        || prefix.len() > 80
        || !prefix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    if !is_lower_hex_len(id_digest, 12) || !is_lower_hex_len(content_digest, 24) {
        return None;
    }
    if gen_str.is_empty()
        || !gen_str.bytes().all(|b| b.is_ascii_digit())
        || bytes_str.is_empty()
        || !bytes_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let generation = gen_str.parse::<u64>().ok()?;
    let payload_bytes = bytes_str.parse::<usize>().ok()?;
    Some(ParsedSpillName {
        id_digest,
        content_digest,
        generation,
        payload_bytes,
    })
}

pub(crate) fn is_owned_spill_temp_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(".response-spill.") else {
        return false;
    };
    let Some(rest) = rest.strip_suffix(".tmp") else {
        return false;
    };
    let Some((pid_str, rand_hex)) = rest.split_once('.') else {
        return false;
    };
    !pid_str.is_empty()
        && pid_str.bytes().all(|b| b.is_ascii_digit())
        && is_lower_hex_len(rand_hex, 16)
}

fn is_lower_hex_len(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn valid_spill_ref(spill: &ResponseSpillRef) -> bool {
    spill.version == RESPONSE_SPILL_VERSION
        && parse_owned_spill_name(&spill.file_name).is_some()
        && valid_replay_owner_key(&spill.digest)
}

const ALLOWED_PAYLOAD_KEYS: [&str; 10] = [
    "version",
    "responseId",
    "createdAt",
    "clientThreadId",
    "replayOwnerKey",
    "items",
    "loweredAgentIndices",
    "providerOutputStart",
    "providers",
    "unforcedStoreFalse",
];

fn validate_spill_payload_value(value: &Value, expected_id: &str) -> Option<ResponseSpillPayload> {
    let obj = value.as_object()?;
    if obj
        .keys()
        .any(|key| !ALLOWED_PAYLOAD_KEYS.contains(&key.as_str()))
    {
        return None;
    }
    if obj.get("version").and_then(Value::as_u64) != Some(RESPONSE_SPILL_VERSION as u64) {
        return None;
    }
    if obj.get("responseId").and_then(Value::as_str) != Some(expected_id) {
        return None;
    }
    let created_at = parse_finite_timestamp_ms(obj.get("createdAt")?)?;
    let client_thread_id = match obj.get("clientThreadId") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if s.trim().is_empty() {
                return None;
            }
            Some(s.to_owned())
        }
    };
    let replay_owner_key = match obj.get("replayOwnerKey") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if !valid_replay_owner_key(s) {
                return None;
            }
            Some(s.to_owned())
        }
    };
    let unforced_store_false = match obj.get("unforcedStoreFalse") {
        None => None,
        Some(v) => Some(v.as_bool()?),
    };
    let items = obj.get("items")?.as_array()?.clone();
    let provider_output_start = match obj.get("providerOutputStart") {
        None => None,
        Some(v) => {
            let anchor = usize::try_from(v.as_u64()?).ok()?;
            if anchor > items.len() {
                return None;
            }
            Some(anchor)
        }
    };
    if unforced_store_false == Some(true) && provider_output_start.is_none() {
        return None;
    }
    let providers = match obj.get("providers") {
        None => None,
        Some(v) => {
            if !validate_providers_object(v) {
                return None;
            }
            Some(v.clone())
        }
    };
    let lowered_agent_indices = obj.get("loweredAgentIndices").cloned();
    if !validate_lowered_agent_indices(&items, lowered_agent_indices.as_ref()) {
        return None;
    }
    Some(ResponseSpillPayload {
        version: RESPONSE_SPILL_VERSION,
        response_id: expected_id.to_owned(),
        created_at,
        client_thread_id,
        replay_owner_key,
        items,
        lowered_agent_indices,
        provider_output_start,
        providers,
        unforced_store_false,
    })
}

pub(crate) fn parse_finite_timestamp_ms(value: &Value) -> Option<i64> {
    if let Some(i) = value.as_i64() {
        return Some(i);
    }
    if let Some(u) = value.as_u64() {
        return i64::try_from(u).ok();
    }
    let f = value.as_f64()?;
    if !f.is_finite() || f < (i64::MIN as f64) || f >= (i64::MAX as f64) {
        return None;
    }
    Some(f.trunc() as i64)
}

pub fn write_response_spill_durably(
    home: &Path,
    payload: &ResponseSpillPayload,
    payload_cap: usize,
) -> io::Result<ResponseSpillRef> {
    let bytes = serde_json::to_vec(payload)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    if bytes.len() > payload_cap {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "response spill payload exceeds cap",
        ));
    }
    let digest = sha256_hex(&bytes);
    let id_digest = &sha256_hex(payload.response_id.as_bytes())[..12];
    let content_digest = &digest[..24];
    let dir = response_spill_directory(home);
    ensure_private_dir(&dir)?;

    let temp_name = format!(
        ".response-spill.{}.{}.tmp",
        std::process::id(),
        csprng_hex(8)?
    );
    let temp_path = dir.join(temp_name);
    let write_res: io::Result<()> = (|| {
        let mut file = create_private_new(&temp_path)?;
        file.write_all(&bytes)?;
        enforce_private_file_mode(&file)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(err);
    }

    let safe_id = sanitize_response_id(&payload.response_id);
    for _ in 0..RESPONSE_SPILL_PUBLISH_RETRIES {
        let generation = SPILL_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
        let file_name = format!(
            "{safe_id}.{id_digest}.{content_digest}.{generation}.{}.spill.json",
            bytes.len()
        );
        if parse_owned_spill_name(&file_name).is_none() {
            let _ = fs::remove_file(&temp_path);
            return Err(io::Error::other("response spill name allocation failed"));
        }
        let dest_path = dir.join(&file_name);
        match publish_private_no_replace(&temp_path, &dest_path) {
            Ok(()) => {
                sync_dir_best_effort(&dir);
                let _ = fs::remove_file(&temp_path);
                return Ok(ResponseSpillRef {
                    version: RESPONSE_SPILL_VERSION,
                    file_name,
                    digest,
                    payload_bytes: bytes.len(),
                });
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                let _ = fs::remove_file(&temp_path);
                return Err(err);
            }
        }
    }
    let _ = fs::remove_file(&temp_path);
    Err(io::Error::other(
        "response spill publication retries exhausted",
    ))
}

pub fn read_response_spill(
    home: &Path,
    response_id: &str,
    spill: &ResponseSpillRef,
    payload_cap: usize,
) -> Result<ResponseSpillPayload, ResponseSpillReadError> {
    if !valid_spill_ref(spill) {
        return Err(ResponseSpillReadError::Corrupt);
    }
    if spill.payload_bytes > payload_cap {
        return Err(ResponseSpillReadError::TooLarge);
    }
    let parsed_name =
        parse_owned_spill_name(&spill.file_name).ok_or(ResponseSpillReadError::Corrupt)?;
    let expected_id_digest = sha256_hex(response_id.as_bytes());
    if parsed_name.id_digest != &expected_id_digest[..12]
        || parsed_name.content_digest != &spill.digest[..24]
        || parsed_name.generation == 0
        || parsed_name.payload_bytes != spill.payload_bytes
    {
        return Err(ResponseSpillReadError::Corrupt);
    }
    let path = response_spill_directory(home).join(&spill.file_name);
    let bytes = match read_regular_nofollow(&path, spill.payload_bytes as u64, false) {
        Ok(b) => b,
        Err(SafeReadError::NotFound) => return Err(ResponseSpillReadError::Missing),
        Err(SafeReadError::TooLarge) => return Err(ResponseSpillReadError::Corrupt),
        Err(SafeReadError::InsecureOrSymlink | SafeReadError::Io) => {
            return Err(ResponseSpillReadError::Corrupt);
        }
    };
    if bytes.len() != spill.payload_bytes || sha256_hex(&bytes) != spill.digest {
        return Err(ResponseSpillReadError::Corrupt);
    }
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| ResponseSpillReadError::Corrupt)?;
    if let Some(obj) = value.as_object()
        && obj.contains_key(CODEC_KEY)
    {
        return Err(classify_codec_envelope(obj, payload_cap));
    }
    validate_spill_payload_value(&value, response_id).ok_or(ResponseSpillReadError::Corrupt)
}

fn classify_codec_envelope(
    obj: &serde_json::Map<String, Value>,
    decoded_limit: usize,
) -> ResponseSpillReadError {
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), CODEC_KEY | "decodedBytes" | "data"))
    {
        return ResponseSpillReadError::Corrupt;
    }
    if obj.get(CODEC_KEY).and_then(Value::as_str) != Some(CODEC_ZSTD) {
        return ResponseSpillReadError::Corrupt;
    }
    let Some(decoded_bytes) = obj.get("decodedBytes").and_then(Value::as_u64) else {
        return ResponseSpillReadError::Corrupt;
    };
    if decoded_bytes == 0 {
        return ResponseSpillReadError::Corrupt;
    }
    if decoded_bytes > decoded_limit as u64 {
        return ResponseSpillReadError::TooLarge;
    }
    let Some(data) = obj.get("data").and_then(Value::as_str) else {
        return ResponseSpillReadError::Corrupt;
    };
    if !is_valid_standard_base64(data) {
        return ResponseSpillReadError::Corrupt;
    }
    ResponseSpillReadError::UnsupportedCodec
}

fn is_valid_standard_base64(data: &str) -> bool {
    if data.is_empty() || !data.len().is_multiple_of(4) {
        return false;
    }
    let bytes = data.as_bytes();
    let pad = if bytes.ends_with(b"==") {
        2
    } else if bytes.ends_with(b"=") {
        1
    } else {
        0
    };
    bytes[..bytes.len() - pad]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

pub fn delete_response_spill(home: &Path, spill: &ResponseSpillRef) -> bool {
    if !valid_spill_ref(spill) {
        return false;
    }
    let dir = response_spill_directory(home);
    let path = dir.join(&spill.file_name);
    match fs::remove_file(&path) {
        Ok(()) => {
            sync_dir_best_effort(&dir);
            true
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

fn file_mtime_ms(meta: &fs::Metadata) -> Option<i64> {
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(dur.as_millis()).ok()
}

fn is_orphan_candidate(name: &str, referenced: &HashSet<String>) -> bool {
    !referenced.contains(name)
        && (parse_owned_spill_name(name).is_some() || is_owned_spill_temp_name(name))
}

pub fn inspect_response_spill_dir(
    home: &Path,
    referenced: &HashSet<String>,
    now_ms: i64,
    grace_ms: i64,
) -> ResponseSpillDirInspection {
    let mut report = ResponseSpillDirInspection::default();
    let dir = response_spill_directory(home);
    let Ok(entries) = fs::read_dir(&dir) else {
        return report;
    };
    for entry in entries.flatten() {
        if report.scanned >= RESPONSE_SPILL_SCAN_MAX {
            report.truncated = true;
            break;
        }
        report.scanned += 1;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = dir.join(&name);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || is_symlink_or_reparse(&meta) {
            continue;
        }
        let size = meta.len();
        report.files += 1;
        report.bytes = report.bytes.saturating_add(size);
        if referenced.contains(&name) {
            report.owned_files += 1;
            report.owned_bytes = report.owned_bytes.saturating_add(size);
        } else if is_orphan_candidate(&name, referenced)
            && file_mtime_ms(&meta).is_some_and(|mtime| now_ms.saturating_sub(mtime) >= grace_ms)
        {
            report.orphan_files += 1;
            report.orphan_bytes = report.orphan_bytes.saturating_add(size);
        }
    }
    report
}

pub fn recover_orphaned_response_spills(
    home: &Path,
    referenced: &HashSet<String>,
    now_ms: i64,
    grace_ms: i64,
    scan_max: usize,
    cleanup_max: usize,
) -> ResponseSpillCleanupResult {
    let mut result = ResponseSpillCleanupResult::default();
    let dir = response_spill_directory(home);
    let Ok(entries) = fs::read_dir(&dir) else {
        return result;
    };
    let mut exhausted = true;
    for entry in entries.flatten() {
        if result.scanned >= scan_max || result.removed + result.failed >= cleanup_max {
            exhausted = false;
            break;
        }
        result.scanned += 1;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_orphan_candidate(&name, referenced) {
            continue;
        }
        let path = dir.join(&name);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || is_symlink_or_reparse(&meta) {
            continue;
        }
        let Some(mtime_ms) = file_mtime_ms(&meta) else {
            continue;
        };
        if now_ms.saturating_sub(mtime_ms) < grace_ms {
            continue;
        }
        match fs::remove_file(&path) {
            Ok(()) => {
                result.removed += 1;
                result.bytes_removed = result.bytes_removed.saturating_add(meta.len());
            }
            Err(_) => {
                result.failed += 1;
            }
        }
    }
    result.exhausted = exhausted;
    result
}

pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
