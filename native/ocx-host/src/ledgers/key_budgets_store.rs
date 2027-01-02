use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ledgers::format_guard::{
    ForwardFormatError, SqliteHeaderProbe, parse_json_store_guarded, probe_sqlite_header_readonly,
};
use crate::ledgers::fs_io::{
    PrivateIoError, SidecarLock, SidecarLockError, read_private_utf8, write_private_atomic,
};

pub const API_KEY_BUDGETS_JSON_FILENAME: &str = "api-key-budgets.json";
pub const API_KEY_BUDGETS_SQLITE_FILENAME: &str = "api-key-budgets.sqlite";
pub const API_KEY_BUDGETS_LOCK_FILENAME: &str = "api-key-budgets.lock";
pub const API_KEY_BUDGETS_UNWRITTEN_FILENAME: &str = "api-key-budgets.unwritten.json";
pub const API_KEY_BUDGETS_MIGRATION_FILENAME: &str = "api-key-budgets.migration.json";
pub const API_KEY_BUDGETS_SCHEMA_VERSION: u64 = 1;
pub const HELD_WRITTEN_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const MICRO_USD_PER_USD: i128 = 1_000_000;
pub const MICRO_USD_SCALE: f64 = 1_000_000.0;
const MAX_BUDGET_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// Exact USD -> integer microdollars matching `ocx-core-wasm/src/cost.rs:usd_to_micro_usd`.
pub fn usd_to_micro_usd(usd: f64) -> Option<i128> {
    if !usd.is_finite() {
        return None;
    }
    let scaled = (usd * MICRO_USD_SCALE).round();
    (scaled.is_finite() && scaled.abs() <= (i128::MAX as f64 / 2.0)).then_some(scaled as i128)
}

/// Non-negative cost increment in microdollars (`Math.max(0, Math.round(costUsd * 1e6))`).
pub fn cost_usd_to_micro_usd(usd: f64) -> i64 {
    if !usd.is_finite() || usd <= 0.0 {
        return 0;
    }
    let scaled = (usd * MICRO_USD_SCALE).round();
    if !scaled.is_finite() || scaled <= 0.0 {
        return 0;
    }
    if scaled >= (i64::MAX as f64) {
        i64::MAX
    } else {
        scaled as i64
    }
}

pub fn micro_usd_to_usd(micro_usd: i128) -> f64 {
    (micro_usd as f64) / MICRO_USD_SCALE
}

#[derive(Debug)]
pub enum KeyBudgetStoreError {
    ForwardFormat(ForwardFormatError),
    ForeignDatabase,
    UnmigratedSqliteCompanion,
    Corrupt(String),
    Busy,
    Io(PrivateIoError),
}

impl std::fmt::Display for KeyBudgetStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ForwardFormat(err) => write!(f, "{err}"),
            Self::ForeignDatabase => {
                f.write_str("api-key budget storage path holds a foreign database")
            }
            Self::UnmigratedSqliteCompanion => f.write_str(
                "api-key-budgets.sqlite is present without a matching migrated JSON snapshot; refusing fail-closed",
            ),
            Self::Corrupt(msg) => write!(f, "corrupt api-key budget store: {msg}"),
            Self::Busy => f.write_str("api-key budget store lock is busy"),
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for KeyBudgetStoreError {}

impl From<ForwardFormatError> for KeyBudgetStoreError {
    fn from(err: ForwardFormatError) -> Self {
        Self::ForwardFormat(err)
    }
}

impl From<PrivateIoError> for KeyBudgetStoreError {
    fn from(err: PrivateIoError) -> Self {
        Self::Io(err)
    }
}

impl From<SidecarLockError> for KeyBudgetStoreError {
    fn from(err: SidecarLockError) -> Self {
        match err {
            SidecarLockError::Busy => Self::Busy,
            SidecarLockError::Io(e) => Self::Io(e),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyUsageTotals {
    pub requests: i64,
    pub tokens: i64,
    pub cost_micro_usd: i64,
    pub unpriced_requests: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyUsageBucket {
    pub provider: String,
    pub model: String,
    pub ambiguous: bool,
    pub requests: i64,
    pub tokens: i64,
    pub cost_micro_usd: i64,
    pub unpriced_requests: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyUsageIncrement {
    pub key_id: String,
    pub day: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub ambiguous: bool,
    pub requests: i64,
    pub tokens: i64,
    pub cost_micro_usd: i64,
    pub unpriced_requests: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyUsageAlias {
    pub key_id: String,
    pub budget_id: String,
    pub from: BudgetTarget,
    pub to: BudgetTarget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldRequestUsage {
    pub request_id: String,
    pub increments: Vec<KeyUsageIncrement>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedUnwrittenRequest {
    pub request_id: String,
    pub key_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnwrittenBudgetFile {
    pub requests: Vec<SavedUnwrittenRequest>,
    pub aliases: Vec<KeyUsageAlias>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigratedBudget {
    pub key_id: String,
    pub budget_id: String,
    pub from: BudgetTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub aliases: Vec<KeyUsageAlias>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationIntentFile {
    pub budgets: Vec<MigratedBudget>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BucketTable {
    UsageDays,
    ImportDays,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetImportState {
    Pending,
    Complete,
    Incomplete,
}

impl BudgetImportState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Complete => "complete",
            Self::Incomplete => "incomplete",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "complete" => Some(Self::Complete),
            "incomplete" => Some(Self::Incomplete),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredBucketRow {
    pub key_id: String,
    pub day: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub ambiguous: bool,
    #[serde(default)]
    pub requests: i64,
    #[serde(default)]
    pub tokens: i64,
    #[serde(default)]
    pub cost_micro_usd: i64,
    #[serde(default)]
    pub unpriced_requests: i64,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyBudgetStoreDoc {
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_reader: Option<u64>,
    #[serde(default)]
    pub meta: BTreeMap<String, String>,
    #[serde(default)]
    pub usage_days: Vec<StoredBucketRow>,
    #[serde(default)]
    pub import_days: Vec<StoredBucketRow>,
    #[serde(default)]
    pub held_written: BTreeMap<String, i64>,
    #[serde(default)]
    pub usage_aliases: Vec<KeyUsageAlias>,
    /// Preserves unknown future tables or metadata fields without dropping them.
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for ApiKeyBudgetStoreDoc {
    fn default() -> Self {
        let mut meta = BTreeMap::new();
        meta.insert(
            "schema_version".to_owned(),
            API_KEY_BUDGETS_SCHEMA_VERSION.to_string(),
        );
        Self {
            version: API_KEY_BUDGETS_SCHEMA_VERSION,
            min_reader: None,
            meta,
            usage_days: Vec::new(),
            import_days: Vec::new(),
            held_written: BTreeMap::new(),
            usage_aliases: Vec::new(),
            extra: BTreeMap::new(),
        }
    }
}

pub struct ApiKeyBudgetStore {
    home_dir: PathBuf,
    path: PathBuf,
}

impl ApiKeyBudgetStore {
    pub fn open(
        home_dir: impl Into<PathBuf>,
        create: bool,
    ) -> Result<Option<Self>, KeyBudgetStoreError> {
        let home_dir = home_dir.into();
        let path = home_dir.join(API_KEY_BUDGETS_JSON_FILENAME);
        let sqlite_path = home_dir.join(API_KEY_BUDGETS_SQLITE_FILENAME);
        let existed = read_private_utf8(&path, MAX_BUDGET_FILE_BYTES)?.is_some();
        // Never touch, migrate, or checkpoint an existing SQLite store, and never open an
        // empty JSON store while a TS `api-key-budgets.sqlite` (`user_version == 0`) exists
        // without a verified migrated snapshot.
        if !existed {
            check_sqlite_companion(&sqlite_path, None)?;
            if !create {
                return Ok(None);
            }
        }
        let store = Self { home_dir, path };
        let _lock = store.lock()?;
        if existed {
            let mut doc = store.read_doc_locked()?;
            let now_ms = crate::usage_store::unix_now_ms();
            let before = doc.held_written.len();
            doc.held_written
                .retain(|_, written_at| *written_at >= now_ms - HELD_WRITTEN_RETENTION_MS);
            if doc.held_written.len() != before {
                store.write_doc_locked(&doc)?;
            }
        } else {
            let doc = ApiKeyBudgetStoreDoc::default();
            store.write_doc_locked(&doc)?;
        }
        Ok(Some(store))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn lock(&self) -> Result<SidecarLock, KeyBudgetStoreError> {
        Ok(SidecarLock::try_acquire(
            &self.home_dir.join(API_KEY_BUDGETS_LOCK_FILENAME),
        )?)
    }

    fn read_doc_locked(&self) -> Result<ApiKeyBudgetStoreDoc, KeyBudgetStoreError> {
        let sqlite_path = self.home_dir.join(API_KEY_BUDGETS_SQLITE_FILENAME);
        let Some(raw) = read_private_utf8(&self.path, MAX_BUDGET_FILE_BYTES)? else {
            check_sqlite_companion(&sqlite_path, None)?;
            return Ok(ApiKeyBudgetStoreDoc::default());
        };
        let parsed =
            parse_json_store_guarded("api-key-budgets", &raw, API_KEY_BUDGETS_SCHEMA_VERSION)?
                .ok_or_else(|| KeyBudgetStoreError::Corrupt("invalid JSON".to_owned()))?;
        let doc: ApiKeyBudgetStoreDoc = serde_json::from_value(parsed)
            .map_err(|err| KeyBudgetStoreError::Corrupt(err.to_string()))?;
        if doc.version != API_KEY_BUDGETS_SCHEMA_VERSION {
            return Err(KeyBudgetStoreError::ForwardFormat(ForwardFormatError {
                store_id: "api-key-budgets".to_owned(),
                found: doc.version,
                supported: API_KEY_BUDGETS_SCHEMA_VERSION,
            }));
        }
        if let Some(sv) = doc.meta.get("schema_version")
            && let Ok(n) = sv.parse::<u64>()
            && n > API_KEY_BUDGETS_SCHEMA_VERSION
        {
            return Err(KeyBudgetStoreError::ForwardFormat(ForwardFormatError {
                store_id: "api-key-budgets".to_owned(),
                found: n,
                supported: API_KEY_BUDGETS_SCHEMA_VERSION,
            }));
        }
        check_sqlite_companion(&sqlite_path, Some(&doc.meta))?;
        Ok(doc)
    }

    fn write_doc_locked(&self, doc: &ApiKeyBudgetStoreDoc) -> Result<(), KeyBudgetStoreError> {
        check_sqlite_companion(
            &self.home_dir.join(API_KEY_BUDGETS_SQLITE_FILENAME),
            Some(&doc.meta),
        )?;
        if let Some(existing) = read_private_utf8(&self.path, MAX_BUDGET_FILE_BYTES)? {
            let _ = parse_json_store_guarded(
                "api-key-budgets",
                &existing,
                API_KEY_BUDGETS_SCHEMA_VERSION,
            )?;
        }
        let payload = serde_json::to_string_pretty(doc)
            .map_err(|err| KeyBudgetStoreError::Corrupt(err.to_string()))?;
        write_private_atomic(&self.path, payload.as_bytes())?;
        Ok(())
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>, KeyBudgetStoreError> {
        let _lock = self.lock()?;
        let doc = self.read_doc_locked()?;
        Ok(doc.meta.get(key).cloned())
    }

    pub fn set_meta(&self, values: &[(&str, &str)]) -> Result<(), KeyBudgetStoreError> {
        let _lock = self.lock()?;
        let mut doc = self.read_doc_locked()?;
        for &(k, v) in values {
            doc.meta.insert(k.to_owned(), v.to_owned());
        }
        self.write_doc_locked(&doc)
    }

    pub fn add(
        &self,
        increments: &[KeyUsageIncrement],
        table: BucketTable,
        held_request_ids: &[String],
        now_ms: i64,
    ) -> Result<(), KeyBudgetStoreError> {
        if increments.is_empty() && held_request_ids.is_empty() {
            return Ok(());
        }
        let _lock = self.lock()?;
        let mut doc = self.read_doc_locked()?;
        let rows = match table {
            BucketTable::UsageDays => &mut doc.usage_days,
            BucketTable::ImportDays => &mut doc.import_days,
        };
        apply_increments(rows, increments);
        for req_id in held_request_ids {
            doc.held_written.entry(req_id.clone()).or_insert(now_ms);
        }
        self.write_doc_locked(&doc)
    }

    pub fn add_held_once(
        &self,
        requests: &[HeldRequestUsage],
        now_ms: i64,
    ) -> Result<(), KeyBudgetStoreError> {
        if requests.is_empty() {
            return Ok(());
        }
        let _lock = self.lock()?;
        let mut doc = self.read_doc_locked()?;
        let mut to_add = Vec::new();
        let mut newly_written = Vec::new();
        let mut seen = HashSet::new();
        for req in requests {
            if doc.held_written.contains_key(&req.request_id) || !seen.insert(&req.request_id) {
                continue;
            }
            to_add.extend(req.increments.iter().cloned());
            newly_written.push(req.request_id.clone());
        }
        if to_add.is_empty() && newly_written.is_empty() {
            return Ok(());
        }
        apply_increments(&mut doc.usage_days, &to_add);
        for req_id in newly_written {
            doc.held_written.insert(req_id, now_ms);
        }
        self.write_doc_locked(&doc)
    }

    pub fn buckets(
        &self,
        key_id: &str,
        since_day: Option<&str>,
    ) -> Result<Vec<KeyUsageBucket>, KeyBudgetStoreError> {
        let _lock = self.lock()?;
        let doc = self.read_doc_locked()?;
        let since = since_day.unwrap_or("");
        let mut grouped: BTreeMap<(String, String, bool), KeyUsageTotals> = BTreeMap::new();
        for row in &doc.usage_days {
            if row.key_id != key_id || row.day.as_str() < since {
                continue;
            }
            let entry = grouped
                .entry((row.provider.clone(), row.model.clone(), row.ambiguous))
                .or_default();
            entry.requests = entry.requests.saturating_add(row.requests);
            entry.tokens = entry.tokens.saturating_add(row.tokens);
            entry.cost_micro_usd = entry.cost_micro_usd.saturating_add(row.cost_micro_usd);
            entry.unpriced_requests = entry
                .unpriced_requests
                .saturating_add(row.unpriced_requests);
        }
        Ok(grouped
            .into_iter()
            .map(|((provider, model, ambiguous), totals)| KeyUsageBucket {
                provider,
                model,
                ambiguous,
                requests: totals.requests,
                tokens: totals.tokens,
                cost_micro_usd: totals.cost_micro_usd,
                unpriced_requests: totals.unpriced_requests,
            })
            .collect())
    }

    pub fn aliases(&self, key_id: &str) -> Result<Vec<KeyUsageAlias>, KeyBudgetStoreError> {
        let _lock = self.lock()?;
        let doc = self.read_doc_locked()?;
        Ok(doc
            .usage_aliases
            .into_iter()
            .filter(|a| a.key_id == key_id)
            .collect())
    }

    pub fn add_aliases(&self, aliases: &[KeyUsageAlias]) -> Result<(), KeyBudgetStoreError> {
        if aliases.is_empty() {
            return Ok(());
        }
        let _lock = self.lock()?;
        let mut doc = self.read_doc_locked()?;
        for alias in aliases {
            if !doc.usage_aliases.contains(alias) {
                doc.usage_aliases.push(alias.clone());
            }
        }
        self.write_doc_locked(&doc)
    }

    pub fn clear_import(&self) -> Result<(), KeyBudgetStoreError> {
        let _lock = self.lock()?;
        let mut doc = self.read_doc_locked()?;
        doc.import_days.clear();
        self.write_doc_locked(&doc)
    }

    pub fn commit_import(&self, state: BudgetImportState) -> Result<(), KeyBudgetStoreError> {
        let _lock = self.lock()?;
        let mut doc = self.read_doc_locked()?;
        let staged: Vec<KeyUsageIncrement> = doc
            .import_days
            .drain(..)
            .map(|r| KeyUsageIncrement {
                key_id: r.key_id,
                day: r.day,
                provider: r.provider,
                model: r.model,
                ambiguous: r.ambiguous,
                requests: r.requests,
                tokens: r.tokens,
                cost_micro_usd: r.cost_micro_usd,
                unpriced_requests: r.unpriced_requests,
            })
            .collect();
        apply_increments(&mut doc.usage_days, &staged);
        doc.meta
            .insert("import_state".to_owned(), state.as_str().to_owned());
        self.write_doc_locked(&doc)
    }
}

fn check_sqlite_companion(
    sqlite_path: &Path,
    json_meta: Option<&BTreeMap<String, String>>,
) -> Result<(), KeyBudgetStoreError> {
    match probe_sqlite_header_readonly(sqlite_path)? {
        SqliteHeaderProbe::Missing => Ok(()),
        SqliteHeaderProbe::ForeignOrCorrupt => Err(KeyBudgetStoreError::ForeignDatabase),
        SqliteHeaderProbe::Valid {
            user_version,
            schema_cookie,
        } => {
            if u64::from(user_version) > API_KEY_BUDGETS_SCHEMA_VERSION {
                return Err(KeyBudgetStoreError::ForwardFormat(ForwardFormatError {
                    store_id: "api-key-budgets".to_owned(),
                    found: u64::from(user_version),
                    supported: API_KEY_BUDGETS_SCHEMA_VERSION,
                }));
            }
            // TS stores schema_version in SQLite `meta` while leaving `user_version == 0`.
            // Fail closed unless an explicit migration recorded this exact SQLite schema_cookie.
            let migrated_cookie = json_meta
                .and_then(|meta| meta.get("migrated_sqlite_schema_cookie"))
                .and_then(|raw| raw.parse::<u32>().ok());
            if migrated_cookie == Some(schema_cookie) {
                Ok(())
            } else {
                Err(KeyBudgetStoreError::UnmigratedSqliteCompanion)
            }
        }
    }
}

fn apply_increments(rows: &mut Vec<StoredBucketRow>, increments: &[KeyUsageIncrement]) {
    for inc in increments {
        if let Some(existing) = rows.iter_mut().find(|r| {
            r.key_id == inc.key_id
                && r.day == inc.day
                && r.provider == inc.provider
                && r.model == inc.model
                && r.ambiguous == inc.ambiguous
        }) {
            existing.requests = existing.requests.saturating_add(inc.requests);
            existing.tokens = existing.tokens.saturating_add(inc.tokens);
            existing.cost_micro_usd = existing.cost_micro_usd.saturating_add(inc.cost_micro_usd);
            existing.unpriced_requests = existing
                .unpriced_requests
                .saturating_add(inc.unpriced_requests);
        } else {
            rows.push(StoredBucketRow {
                key_id: inc.key_id.clone(),
                day: inc.day.clone(),
                provider: inc.provider.clone(),
                model: inc.model.clone(),
                ambiguous: inc.ambiguous,
                requests: inc.requests,
                tokens: inc.tokens,
                cost_micro_usd: inc.cost_micro_usd,
                unpriced_requests: inc.unpriced_requests,
                extra: BTreeMap::new(),
            });
        }
    }
}

pub fn read_unwritten_file(home_dir: &Path) -> Result<UnwrittenBudgetFile, KeyBudgetStoreError> {
    let path = home_dir.join(API_KEY_BUDGETS_UNWRITTEN_FILENAME);
    let Some(raw) = read_private_utf8(&path, MAX_BUDGET_FILE_BYTES)? else {
        return Ok(UnwrittenBudgetFile::default());
    };
    let parsed = parse_json_store_guarded("api-key-budgets-unwritten", &raw, 1)?
        .ok_or_else(|| KeyBudgetStoreError::Corrupt("invalid unwritten budget JSON".to_owned()))?;
    serde_json::from_value(parsed)
        .map_err(|err| KeyBudgetStoreError::Corrupt(format!("unwritten budget schema: {err}")))
}

pub fn write_unwritten_file(
    home_dir: &Path,
    file: &UnwrittenBudgetFile,
) -> Result<(), KeyBudgetStoreError> {
    let path = home_dir.join(API_KEY_BUDGETS_UNWRITTEN_FILENAME);
    if file.requests.is_empty() && file.aliases.is_empty() {
        match fs::remove_file(&path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(KeyBudgetStoreError::Io(PrivateIoError::Io(err))),
        }
    }
    let mut payload =
        serde_json::to_string(file).map_err(|err| KeyBudgetStoreError::Corrupt(err.to_string()))?;
    payload.push('\n');
    write_private_atomic(&path, payload.as_bytes())?;
    Ok(())
}

pub fn read_migration_intent_file(
    home_dir: &Path,
) -> Result<Option<MigrationIntentFile>, KeyBudgetStoreError> {
    let path = home_dir.join(API_KEY_BUDGETS_MIGRATION_FILENAME);
    let Some(raw) = read_private_utf8(&path, MAX_BUDGET_FILE_BYTES)? else {
        return Ok(None);
    };
    let parsed = parse_json_store_guarded("api-key-budgets-migration", &raw, 1)?
        .ok_or_else(|| KeyBudgetStoreError::Corrupt("invalid migration intent JSON".to_owned()))?;
    let intent: MigrationIntentFile = serde_json::from_value(parsed)
        .map_err(|err| KeyBudgetStoreError::Corrupt(format!("migration intent schema: {err}")))?;
    Ok(Some(intent))
}

pub fn write_migration_intent_file(
    home_dir: &Path,
    intent: &MigrationIntentFile,
) -> Result<(), KeyBudgetStoreError> {
    let path = home_dir.join(API_KEY_BUDGETS_MIGRATION_FILENAME);
    if intent.budgets.is_empty() {
        match fs::remove_file(&path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(KeyBudgetStoreError::Io(PrivateIoError::Io(err))),
        }
    }
    let mut payload = serde_json::to_string(intent)
        .map_err(|err| KeyBudgetStoreError::Corrupt(err.to_string()))?;
    payload.push('\n');
    write_private_atomic(&path, payload.as_bytes())?;
    Ok(())
}
