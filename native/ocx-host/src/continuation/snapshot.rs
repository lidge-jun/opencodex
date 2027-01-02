use std::collections::HashMap;
use std::path::Path;

use serde_json::{Map, Value};

use super::expand::validate_lowered_agent_indices;
pub use super::format_guard::{
    ForwardFormatError, StoreGuardError, assert_json_store_file_supported,
    check_leading_json_supported, parse_json_store_guarded,
};
use super::owner::{
    ConnectionReplayScopeHandle, normalized_client_thread_id, valid_replay_owner_key,
    validate_providers_object,
};
use super::private_fs::{SafeReadError, read_leading_nofollow, read_regular_nofollow, sha256_hex};
use super::spill::{ResponseSpillRef, parse_finite_timestamp_ms, valid_spill_ref};

pub const SNAPSHOT_VERSION: u32 = 2;
pub const SNAPSHOT_FILE_NAME: &str = "responses-state.json";
pub const SNAPSHOT_ENTRY_MAX_BYTES: usize = 2 * 1024 * 1024;
pub const SNAPSHOT_TOTAL_MAX_BYTES: usize = 24 * 1024 * 1024;
pub const SNAPSHOT_FILE_MAX_BYTES: usize = 32 * 1024 * 1024;
const LEADING_FORMAT_CHECK_BYTES: u64 = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayFailureReason {
    SpillMissing,
    SpillCorrupt,
    SpillFailed,
    SpillTooLarge,
    ScopeMismatch,
    Missing,
}

impl ReplayFailureReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SpillMissing => "spill_missing",
            Self::SpillCorrupt => "spill_corrupt",
            Self::SpillFailed => "spill_failed",
            Self::SpillTooLarge => "spill_too_large",
            Self::ScopeMismatch => "scope_mismatch",
            Self::Missing => "missing",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PreviousResponseReplayFailure {
    pub code: &'static str,
    pub reason: ReplayFailureReason,
}

impl PreviousResponseReplayFailure {
    pub fn new(reason: ReplayFailureReason) -> Self {
        Self {
            code: "previous_response_not_found",
            reason,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResidentResponseState {
    pub created_at: i64,
    pub client_thread_id: Option<String>,
    pub replay_owner_key: Option<String>,
    pub connection_owned: bool,
    pub connection_scope: Option<ConnectionReplayScopeHandle>,
    pub items: Vec<Value>,
    pub lowered_agent_indices: Option<Value>,
    pub provider_output_start: Option<usize>,
    pub providers: Option<Value>,
    pub unforced_store_false: bool,
    pub serialized_bytes: usize,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpilledResponseState {
    pub created_at: i64,
    pub client_thread_id: Option<String>,
    pub replay_owner_key: Option<String>,
    pub provider_output_start: Option<usize>,
    pub providers: Option<Value>,
    pub unforced_store_false: bool,
    pub lowered_agent_indices: Option<Value>,
    pub spill: ResponseSpillRef,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpillFailedResponseState {
    pub created_at: i64,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StoredResponseState {
    Resident(ResidentResponseState),
    Spill(SpilledResponseState),
    SpillFailed(SpillFailedResponseState),
}

impl StoredResponseState {
    pub fn created_at(&self) -> i64 {
        match self {
            Self::Resident(r) => r.created_at,
            Self::Spill(s) => s.created_at,
            Self::SpillFailed(f) => f.created_at,
        }
    }

    pub fn size_bytes(&self) -> usize {
        match self {
            Self::Resident(r) => r.size_bytes,
            Self::Spill(s) => s.size_bytes,
            Self::SpillFailed(f) => f.size_bytes,
        }
    }

    pub fn is_connection_owned(&self) -> bool {
        matches!(self, Self::Resident(r) if r.connection_owned)
    }

    pub fn client_thread_id(&self) -> Option<&str> {
        match self {
            Self::Resident(r) => r.client_thread_id.as_deref(),
            Self::Spill(s) => s.client_thread_id.as_deref(),
            Self::SpillFailed(_) => None,
        }
    }

    pub fn replay_owner_key(&self) -> Option<&str> {
        match self {
            Self::Resident(r) => r.replay_owner_key.as_deref(),
            Self::Spill(s) => s.replay_owner_key.as_deref(),
            Self::SpillFailed(_) => None,
        }
    }

    pub fn providers(&self) -> Option<&Value> {
        match self {
            Self::Resident(r) => r.providers.as_ref(),
            Self::Spill(s) => s.providers.as_ref(),
            Self::SpillFailed(_) => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MeasuredBytes {
    pub size_bytes: usize,
    pub serialized_bytes: usize,
}

pub fn json_resident_bytes(value: &Value) -> MeasuredBytes {
    let serialized = serde_json::to_string(value).unwrap_or_default();
    let serialized_bytes = serialized.len();
    let extra = count_wide_utf16_extra(value);
    MeasuredBytes {
        size_bytes: serialized_bytes.saturating_add(extra),
        serialized_bytes,
    }
}

fn count_wide_utf16_extra(value: &Value) -> usize {
    match value {
        Value::String(s) => {
            if s.is_ascii() || !s.chars().any(|c| (c as u32) > 0xff) {
                return 0;
            }
            (s.encode_utf16().count() * 2).saturating_sub(s.len())
        }
        Value::Array(items) => items.iter().map(count_wide_utf16_extra).sum(),
        Value::Object(map) => map.values().map(count_wide_utf16_extra).sum(),
        _ => 0,
    }
}

pub fn resident_entry_to_wire_value(state: &ResidentResponseState) -> Value {
    let mut obj = Map::new();
    obj.insert("createdAt".to_owned(), Value::from(state.created_at));
    if let Some(thread) = &state.client_thread_id {
        obj.insert("clientThreadId".to_owned(), Value::String(thread.clone()));
    }
    if let Some(owner) = &state.replay_owner_key {
        obj.insert("replayOwnerKey".to_owned(), Value::String(owner.clone()));
    }
    obj.insert("items".to_owned(), Value::Array(state.items.clone()));
    if let Some(indices) = &state.lowered_agent_indices {
        obj.insert("loweredAgentIndices".to_owned(), indices.clone());
    }
    if let Some(start) = state.provider_output_start {
        obj.insert("providerOutputStart".to_owned(), Value::from(start as u64));
    }
    if let Some(providers) = &state.providers {
        obj.insert("providers".to_owned(), providers.clone());
    }
    if state.unforced_store_false {
        obj.insert("unforcedStoreFalse".to_owned(), Value::Bool(true));
    }
    Value::Object(obj)
}

pub fn spill_stub_to_wire_value(state: &SpilledResponseState) -> Value {
    let mut obj = Map::new();
    obj.insert("kind".to_owned(), Value::String("spill".to_owned()));
    obj.insert("createdAt".to_owned(), Value::from(state.created_at));
    if let Some(thread) = &state.client_thread_id {
        obj.insert("clientThreadId".to_owned(), Value::String(thread.clone()));
    }
    if let Some(owner) = &state.replay_owner_key {
        obj.insert("replayOwnerKey".to_owned(), Value::String(owner.clone()));
    }
    if let Some(start) = state.provider_output_start {
        obj.insert("providerOutputStart".to_owned(), Value::from(start as u64));
    }
    if let Some(providers) = &state.providers {
        obj.insert("providers".to_owned(), providers.clone());
    }
    if state.unforced_store_false {
        obj.insert("unforcedStoreFalse".to_owned(), Value::Bool(true));
    }
    if let Some(indices) = &state.lowered_agent_indices {
        obj.insert("loweredAgentIndices".to_owned(), indices.clone());
    }
    obj.insert(
        "spill".to_owned(),
        serde_json::to_value(&state.spill).unwrap_or(Value::Null),
    );
    Value::Object(obj)
}

pub fn tombstone_to_wire_value(created_at: i64) -> Value {
    let mut obj = Map::new();
    obj.insert("kind".to_owned(), Value::String("spill-failed".to_owned()));
    obj.insert("createdAt".to_owned(), Value::from(created_at));
    Value::Object(obj)
}

pub fn measure_resident_state(id: &str, mut state: ResidentResponseState) -> ResidentResponseState {
    let mut obj = match resident_entry_to_wire_value(&state) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    obj.insert("responseId".to_owned(), Value::String(id.to_owned()));
    let measured = json_resident_bytes(&Value::Object(obj));
    state.size_bytes = measured.size_bytes;
    state.serialized_bytes = measured.serialized_bytes;
    state
}

pub fn measure_spill_stub_bytes(id: &str, state: &SpilledResponseState) -> usize {
    let mut obj = match spill_stub_to_wire_value(state) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    obj.insert("responseId".to_owned(), Value::String(id.to_owned()));
    serde_json::to_string(&Value::Object(obj))
        .map(|s| s.len())
        .unwrap_or(0)
}

pub fn make_tombstone(id: &str, created_at: i64) -> SpillFailedResponseState {
    let mut obj = match tombstone_to_wire_value(created_at) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    obj.insert("responseId".to_owned(), Value::String(id.to_owned()));
    let size_bytes = serde_json::to_string(&Value::Object(obj))
        .map(|s| s.len())
        .unwrap_or(0);
    SpillFailedResponseState {
        created_at,
        size_bytes,
    }
}

pub fn serialize_snapshot_entry_state(
    state: &StoredResponseState,
    resident_entry_max_bytes: usize,
) -> Option<String> {
    match state {
        StoredResponseState::Spill(stub) => {
            serde_json::to_string(&spill_stub_to_wire_value(stub)).ok()
        }
        StoredResponseState::SpillFailed(failed) => {
            serde_json::to_string(&tombstone_to_wire_value(failed.created_at)).ok()
        }
        StoredResponseState::Resident(resident) => {
            if resident.connection_owned {
                return None;
            }
            let body = serde_json::to_string(&resident_entry_to_wire_value(resident)).ok()?;
            (body.len() <= resident_entry_max_bytes).then_some(body)
        }
    }
}

pub fn assemble_snapshot<'a>(
    entries: &[(&'a str, &'a StoredResponseState)],
    total_max_bytes: usize,
    resident_entry_max_bytes: usize,
) -> (Vec<u8>, Vec<String>) {
    let mut stubs: HashMap<&str, String> = HashMap::new();
    let mut total = 0usize;
    for &(id, state) in entries.iter().rev() {
        if matches!(state, StoredResponseState::Resident(_)) {
            continue;
        }
        let Some(encoded_state) = serialize_snapshot_entry_state(state, resident_entry_max_bytes)
        else {
            continue;
        };
        let encoded_id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_owned());
        let pair = format!("[{encoded_id},{encoded_state}]");
        if total + pair.len() > total_max_bytes {
            continue;
        }
        total += pair.len();
        stubs.insert(id, pair);
    }

    let mut chosen_rev: Vec<(&str, String)> = Vec::new();
    let mut residents_full = false;
    for &(id, state) in entries.iter().rev() {
        match state {
            StoredResponseState::Resident(res) => {
                if residents_full || res.connection_owned {
                    continue;
                }
                let encoded_id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_owned());
                let encoded_state =
                    serde_json::to_string(&resident_entry_to_wire_value(res)).unwrap_or_default();
                let pair = format!("[{encoded_id},{encoded_state}]");
                if pair.len() > resident_entry_max_bytes {
                    continue;
                }
                if total + pair.len() > total_max_bytes {
                    residents_full = true;
                    continue;
                }
                total += pair.len();
                chosen_rev.push((id, pair));
            }
            StoredResponseState::Spill(_) | StoredResponseState::SpillFailed(_) => {
                if let Some(pair) = stubs.remove(id) {
                    chosen_rev.push((id, pair));
                }
            }
        }
    }

    chosen_rev.reverse();
    let mut out = String::from("{\"version\":2,\"states\":[");
    let mut ids = Vec::with_capacity(chosen_rev.len());
    for (idx, (id, pair)) in chosen_rev.into_iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&pair);
        ids.push(id.to_owned());
    }
    out.push_str("]}");
    (out.into_bytes(), ids)
}

pub fn decode_snapshot_entry(
    id: &str,
    value: &Value,
    cutoff_ms: i64,
) -> Option<StoredResponseState> {
    let obj = value.as_object()?;
    let created_at = parse_finite_timestamp_ms(obj.get("createdAt")?)?;
    if created_at < cutoff_ms {
        return None;
    }
    let replay_owner_key = match obj.get("replayOwnerKey") {
        None => None,
        Some(v) => match v.as_str() {
            Some(s) if valid_replay_owner_key(s) => Some(s.to_owned()),
            _ => {
                return Some(StoredResponseState::SpillFailed(make_tombstone(
                    id, created_at,
                )));
            }
        },
    };
    let client_thread_id = obj
        .get("clientThreadId")
        .and_then(Value::as_str)
        .and_then(|s| normalized_client_thread_id(Some(s)))
        .map(str::to_owned);
    let unforced_store_false = obj.get("unforcedStoreFalse").and_then(Value::as_bool) == Some(true);
    let kind = obj.get("kind").and_then(Value::as_str);

    let anchor_for = |item_count: usize| -> Option<usize> {
        let raw = obj.get("providerOutputStart")?.as_u64()?;
        let idx = usize::try_from(raw).ok()?;
        (idx <= item_count).then_some(idx)
    };

    if unforced_store_false {
        let max_len = if kind == Some("spill") {
            usize::MAX
        } else {
            obj.get("items")
                .and_then(Value::as_array)
                .map_or(0, Vec::len)
        };
        anchor_for(max_len)?;
    }

    match kind {
        Some("spill") => {
            let spill: ResponseSpillRef = serde_json::from_value(obj.get("spill")?.clone()).ok()?;
            if !valid_spill_ref(&spill) {
                return None;
            }
            let providers = obj
                .get("providers")
                .filter(|v| validate_providers_object(v))
                .cloned();
            let mut stub = SpilledResponseState {
                created_at,
                client_thread_id,
                replay_owner_key,
                provider_output_start: anchor_for(usize::MAX),
                providers,
                unforced_store_false,
                lowered_agent_indices: obj.get("loweredAgentIndices").cloned(),
                spill,
                size_bytes: 0,
            };
            stub.size_bytes = measure_spill_stub_bytes(id, &stub);
            Some(StoredResponseState::Spill(stub))
        }
        Some("spill-failed") => Some(StoredResponseState::SpillFailed(make_tombstone(
            id, created_at,
        ))),
        None | Some("resident") => {
            let items = obj.get("items")?.as_array()?.clone();
            let lowered = obj.get("loweredAgentIndices").cloned();
            if !validate_lowered_agent_indices(&items, lowered.as_ref()) {
                return Some(StoredResponseState::SpillFailed(make_tombstone(
                    id, created_at,
                )));
            }
            let providers = obj.get("providers").cloned().or_else(|| {
                obj.get("conversationId")
                    .and_then(Value::as_str)
                    .map(|cid| {
                        let mut cursor = Map::new();
                        cursor.insert("conversationId".to_owned(), Value::String(cid.to_owned()));
                        if let Some(usable) =
                            obj.get("cursorCheckpointUsable").and_then(Value::as_bool)
                        {
                            cursor.insert("checkpointUsable".to_owned(), Value::Bool(usable));
                        }
                        let mut p = Map::new();
                        p.insert("cursor".to_owned(), Value::Object(cursor));
                        Value::Object(p)
                    })
            });
            let resident = measure_resident_state(
                id,
                ResidentResponseState {
                    created_at,
                    client_thread_id,
                    replay_owner_key,
                    connection_owned: false,
                    connection_scope: None,
                    provider_output_start: anchor_for(items.len()),
                    items,
                    lowered_agent_indices: lowered,
                    providers,
                    unforced_store_false,
                    serialized_bytes: 0,
                    size_bytes: 0,
                },
            );
            Some(StoredResponseState::Resident(resident))
        }
        _ => None,
    }
}

#[derive(Debug)]
pub struct LoadedSnapshotFile {
    pub version: u32,
    pub entries: Vec<(String, StoredResponseState)>,
    pub raw_bytes: Vec<u8>,
    pub digest: String,
    pub oversized: bool,
}

pub enum SnapshotFileLoad {
    Absent,
    Loaded(LoadedSnapshotFile),
    Refused(ForwardFormatError),
    Failed,
}

pub fn load_snapshot_file(path: &Path, max_bytes: usize, cutoff_ms: i64) -> SnapshotFileLoad {
    let bytes = match read_regular_nofollow(path, max_bytes as u64, false) {
        Ok(b) => b,
        Err(SafeReadError::NotFound) => return SnapshotFileLoad::Absent,
        Err(SafeReadError::TooLarge) => {
            if let Ok(leading) = read_leading_nofollow(path, LEADING_FORMAT_CHECK_BYTES) {
                let text = String::from_utf8_lossy(&leading);
                if let Err(refusal) = check_leading_json_supported(
                    "responses-state",
                    &text,
                    "version",
                    SNAPSHOT_VERSION as u64,
                ) {
                    return SnapshotFileLoad::Refused(refusal);
                }
            }
            return SnapshotFileLoad::Loaded(LoadedSnapshotFile {
                version: SNAPSHOT_VERSION,
                entries: Vec::new(),
                raw_bytes: Vec::new(),
                digest: String::new(),
                oversized: true,
            });
        }
        Err(SafeReadError::InsecureOrSymlink | SafeReadError::Io) => {
            return SnapshotFileLoad::Failed;
        }
    };
    let digest = sha256_hex(&bytes);
    let lossy = String::from_utf8_lossy(&bytes);
    let parsed = match parse_json_store_guarded(
        "responses-state",
        &lossy,
        "version",
        SNAPSHOT_VERSION as u64,
    ) {
        Ok(Some(v)) => v,
        Ok(None) => return SnapshotFileLoad::Absent,
        Err(refusal) => return SnapshotFileLoad::Refused(refusal),
    };
    if std::str::from_utf8(&bytes).is_err() {
        return SnapshotFileLoad::Absent;
    }
    let version = parsed.get("version").and_then(Value::as_u64).unwrap_or(0) as u32;
    let mut entries = Vec::new();
    if (version == 1 || version == 2)
        && let Some(states) = parsed.get("states").and_then(Value::as_array)
    {
        for pair in states {
            let Some(arr) = pair.as_array() else {
                continue;
            };
            if arr.len() != 2 {
                continue;
            }
            let Some(id) = arr[0].as_str() else {
                continue;
            };
            if let Some(decoded) = decode_snapshot_entry(id, &arr[1], cutoff_ms) {
                entries.push((id.to_owned(), decoded));
            }
        }
    }
    SnapshotFileLoad::Loaded(LoadedSnapshotFile {
        version,
        entries,
        raw_bytes: bytes,
        digest,
        oversized: false,
    })
}
