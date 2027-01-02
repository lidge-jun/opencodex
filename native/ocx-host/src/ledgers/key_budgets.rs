use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

pub use crate::ledgers::key_budgets_policy::{
    ApiKeyBudgetRule, ApiKeyBudgetStatus, ApiKeyStatus, BucketShare, BudgetExclusion, BudgetMetric,
    BudgetPeriod, BudgetPeriodBounds, BudgetUnavailableReason, aliased_identities, api_key_status,
    base_provider_label, bucket_share, budget_covers_destination, budget_model_key,
    budget_period_bounds, budget_provider_key, canonical_usage_provider_label,
    format_iso8601_utc_ms, intent_reaches, parse_iso8601_instant_ms, same_budget_provider,
    utc_day_key, xai_oauth_fast_logical_model,
};
pub use crate::ledgers::key_budgets_store::{
    API_KEY_BUDGETS_JSON_FILENAME, API_KEY_BUDGETS_MIGRATION_FILENAME,
    API_KEY_BUDGETS_SCHEMA_VERSION, API_KEY_BUDGETS_SQLITE_FILENAME,
    API_KEY_BUDGETS_UNWRITTEN_FILENAME, ApiKeyBudgetStore, ApiKeyBudgetStoreDoc, BucketTable,
    BudgetImportState, BudgetTarget, HeldRequestUsage, KeyBudgetStoreError, KeyUsageAlias,
    KeyUsageBucket, KeyUsageIncrement, KeyUsageTotals, MICRO_USD_PER_USD, MICRO_USD_SCALE,
    MigratedBudget, MigrationIntentFile, SavedUnwrittenRequest, StoredBucketRow,
    UnwrittenBudgetFile, cost_usd_to_micro_usd, micro_usd_to_usd, read_migration_intent_file,
    read_unwritten_file, usd_to_micro_usd, write_migration_intent_file, write_unwritten_file,
};

pub struct ApiKeyBudgetRuntime {
    home_dir: PathBuf,
    unwritten: BTreeMap<String, (String, Vec<KeyUsageIncrement>)>,
    unwritten_aliases: Vec<KeyUsageAlias>,
    held_before_restart: BTreeMap<String, String>,
    missing_after_restart: BTreeMap<String, String>,
    saved_state_unreadable: bool,
    loaded_saved_state: bool,
}

impl ApiKeyBudgetRuntime {
    pub fn new(home_dir: impl Into<PathBuf>) -> Self {
        Self {
            home_dir: home_dir.into(),
            unwritten: BTreeMap::new(),
            unwritten_aliases: Vec::new(),
            held_before_restart: BTreeMap::new(),
            missing_after_restart: BTreeMap::new(),
            saved_state_unreadable: false,
            loaded_saved_state: false,
        }
    }

    pub fn load_saved_state(&mut self) {
        if self.loaded_saved_state && !self.saved_state_unreadable {
            return;
        }
        self.loaded_saved_state = true;
        match (
            read_unwritten_file(&self.home_dir),
            read_migration_intent_file(&self.home_dir),
        ) {
            (Ok(saved), Ok(intent)) => {
                // Non-empty pending migration intent must be resolved against live config
                // via `resolve_migration_intent`; fail closed until then.
                if intent.as_ref().is_some_and(|f| !f.budgets.is_empty()) {
                    self.saved_state_unreadable = true;
                    return;
                }
                self.saved_state_unreadable = false;
                for req in saved.requests {
                    if req.missing == Some(true) {
                        self.missing_after_restart
                            .insert(req.request_id, req.key_id);
                    } else {
                        self.held_before_restart.insert(req.request_id, req.key_id);
                    }
                }
                self.unwritten_aliases.extend(saved.aliases);
            }
            _ => {
                self.saved_state_unreadable = true;
            }
        }
    }

    /// Resolve a pending `api-key-budgets.migration.json` against the published config's
    /// `(key_id, budget_id) -> BudgetTarget` map using `intent_reaches`, folding matched
    /// aliases into `unwritten.json` before removing the intent file.
    pub fn resolve_migration_intent(
        &mut self,
        current_targets: &BTreeMap<(String, String), BudgetTarget>,
    ) -> Result<usize, KeyBudgetStoreError> {
        let saved = read_unwritten_file(&self.home_dir)?;
        let Some(intent) = read_migration_intent_file(&self.home_dir)? else {
            return Ok(0);
        };
        let matched_aliases: Vec<KeyUsageAlias> = intent
            .budgets
            .iter()
            .filter(|b| {
                current_targets
                    .get(&(b.key_id.clone(), b.budget_id.clone()))
                    .is_some_and(|cur| intent_reaches(b, &intent.budgets, cur))
            })
            .flat_map(|b| b.aliases.iter().cloned())
            .collect();
        let added = matched_aliases.len();
        self.saved_state_unreadable = false;
        self.loaded_saved_state = true;
        for req in saved.requests {
            if req.missing == Some(true) {
                self.missing_after_restart
                    .insert(req.request_id, req.key_id);
            } else {
                self.held_before_restart.insert(req.request_id, req.key_id);
            }
        }
        for alias in saved.aliases.into_iter().chain(matched_aliases) {
            if !self.unwritten_aliases.contains(&alias) {
                self.unwritten_aliases.push(alias);
            }
        }
        if self.save_unwritten() {
            write_migration_intent_file(&self.home_dir, &MigrationIntentFile::default())?;
        }
        Ok(added)
    }

    pub fn record_increments(
        &mut self,
        request_id: &str,
        key_id: &str,
        increments: &[KeyUsageIncrement],
        now_ms: i64,
    ) {
        if increments.is_empty() {
            return;
        }
        self.load_saved_state();
        match ApiKeyBudgetStore::open(&self.home_dir, true) {
            Ok(Some(store)) => {
                if self.flush_unwritten(&store, now_ms)
                    && store
                        .add(increments, BucketTable::UsageDays, &[], now_ms)
                        .is_ok()
                {
                    return;
                }
                self.hold_unwritten(request_id, key_id, increments);
            }
            _ => {
                self.hold_unwritten(request_id, key_id, increments);
            }
        }
    }

    fn hold_unwritten(&mut self, request_id: &str, key_id: &str, increments: &[KeyUsageIncrement]) {
        let entry = self
            .unwritten
            .entry(request_id.to_owned())
            .or_insert_with(|| (key_id.to_owned(), Vec::new()));
        entry.1.extend(increments.iter().cloned());
        let _ = self.save_unwritten();
    }

    fn flush_unwritten(&mut self, store: &ApiKeyBudgetStore, now_ms: i64) -> bool {
        if self.unwritten.is_empty() && self.unwritten_aliases.is_empty() {
            return true;
        }
        if !self.unwritten_aliases.is_empty() {
            if store.add_aliases(&self.unwritten_aliases).is_err() {
                return false;
            }
            self.unwritten_aliases.clear();
        }
        let held: Vec<HeldRequestUsage> = self
            .unwritten
            .iter()
            .map(|(req_id, (_, incs))| HeldRequestUsage {
                request_id: req_id.clone(),
                increments: incs.clone(),
            })
            .collect();
        if store.add_held_once(&held, now_ms).is_err() {
            return false;
        }
        self.unwritten.clear();
        let _ = self.save_unwritten();
        true
    }

    fn save_unwritten(&self) -> bool {
        if self.saved_state_unreadable {
            return false;
        }
        let mut requests = Vec::new();
        for (request_id, (key_id, _)) in &self.unwritten {
            requests.push(SavedUnwrittenRequest {
                request_id: request_id.clone(),
                key_id: key_id.clone(),
                missing: None,
            });
        }
        for (request_id, key_id) in &self.held_before_restart {
            requests.push(SavedUnwrittenRequest {
                request_id: request_id.clone(),
                key_id: key_id.clone(),
                missing: None,
            });
        }
        for (request_id, key_id) in &self.missing_after_restart {
            requests.push(SavedUnwrittenRequest {
                request_id: request_id.clone(),
                key_id: key_id.clone(),
                missing: Some(true),
            });
        }
        let file = UnwrittenBudgetFile {
            requests,
            aliases: self.unwritten_aliases.clone(),
        };
        write_unwritten_file(&self.home_dir, &file).is_ok()
    }

    pub fn accept_missing_usage(&mut self, key_id: &str) -> Result<bool, KeyBudgetStoreError> {
        self.load_saved_state();
        let removed: Vec<String> = self
            .missing_after_restart
            .iter()
            .filter(|(_, owner)| owner.as_str() == key_id)
            .map(|(req_id, _)| req_id.clone())
            .collect();
        if removed.is_empty() {
            return Ok(false);
        }
        for req_id in &removed {
            self.missing_after_restart.remove(req_id);
        }
        if !self.save_unwritten() {
            for req_id in removed {
                self.missing_after_restart.insert(req_id, key_id.to_owned());
            }
            return Err(KeyBudgetStoreError::Corrupt(
                "api-key budget state could not be saved".to_owned(),
            ));
        }
        Ok(true)
    }

    pub fn budget_statuses(
        &mut self,
        key_id: &str,
        budgets: &[ApiKeyBudgetRule],
        now_ms: i64,
    ) -> Vec<ApiKeyBudgetStatus> {
        if budgets.is_empty() {
            return Vec::new();
        }
        self.load_saved_state();
        let store = ApiKeyBudgetStore::open(&self.home_dir, true).ok().flatten();
        let unavailable = self.unavailable_reason(store.as_ref(), key_id, now_ms);
        let mut aliases: Option<Vec<KeyUsageAlias>> = None;
        let mut buckets_by_since: HashMap<Option<String>, Vec<KeyUsageBucket>> = HashMap::new();

        budgets
            .iter()
            .map(|budget| {
                let bounds = budget_period_bounds(budget.period, now_ms);
                let base = ApiKeyBudgetStatus {
                    id: budget.id.clone(),
                    metric: budget.metric,
                    limit: budget.limit,
                    period: budget.period,
                    provider: budget.provider.clone(),
                    model: budget.model.clone(),
                    used: 0.0,
                    used_micro_usd: 0,
                    unpriced_requests: 0,
                    period_start: bounds.start_ms.map(format_iso8601_utc_ms),
                    resets_at: bounds.resets_at_ms.map(format_iso8601_utc_ms),
                    exhausted: false,
                    unavailable: None,
                    ambiguous: None,
                };
                let Some(ref st) = store else {
                    return ApiKeyBudgetStatus {
                        unavailable: Some(unavailable.unwrap_or(BudgetUnavailableReason::Storage)),
                        ..base
                    };
                };
                if let Some(reason) = unavailable {
                    return ApiKeyBudgetStatus {
                        unavailable: Some(reason),
                        ..base
                    };
                }
                let key_aliases = match aliases.as_ref() {
                    Some(a) => a,
                    None => match st.aliases(key_id) {
                        Ok(loaded) => aliases.insert(loaded),
                        Err(_) => {
                            return ApiKeyBudgetStatus {
                                unavailable: Some(BudgetUnavailableReason::Storage),
                                ..base
                            };
                        }
                    },
                };
                let since_day = bounds.start_ms.map(utc_day_key);
                let buckets = if let Some(cached) = buckets_by_since.get(&since_day) {
                    cached
                } else {
                    match st.buckets(key_id, since_day.as_deref()) {
                        Ok(loaded) => buckets_by_since.entry(since_day).or_insert(loaded),
                        Err(_) => {
                            return ApiKeyBudgetStatus {
                                unavailable: Some(BudgetUnavailableReason::Storage),
                                ..base
                            };
                        }
                    }
                };
                evaluate_budget_status(budget, key_aliases, buckets, base)
            })
            .collect()
    }

    fn unavailable_reason(
        &mut self,
        store: Option<&ApiKeyBudgetStore>,
        key_id: &str,
        now_ms: i64,
    ) -> Option<BudgetUnavailableReason> {
        if self.saved_state_unreadable {
            return Some(BudgetUnavailableReason::Storage);
        }
        let has_unwritten_for_key = self.unwritten_aliases.iter().any(|a| a.key_id == key_id)
            || self.unwritten.values().any(|(k, _)| k == key_id);
        let st = store?;
        if !self.flush_unwritten(st, now_ms) && has_unwritten_for_key {
            return Some(BudgetUnavailableReason::Storage);
        }
        if self.missing_after_restart.values().any(|k| k == key_id) {
            return Some(BudgetUnavailableReason::Unrecovered);
        }
        if self.held_before_restart.values().any(|k| k == key_id) {
            return Some(BudgetUnavailableReason::Importing);
        }
        match st.get_meta("import_state") {
            Ok(Some(state))
                if BudgetImportState::parse(&state) == Some(BudgetImportState::Pending) =>
            {
                Some(BudgetUnavailableReason::Importing)
            }
            Ok(_) => None,
            Err(_) => Some(BudgetUnavailableReason::Storage),
        }
    }

    pub fn budget_exclusions(
        &mut self,
        key_id: &str,
        budgets: &[ApiKeyBudgetRule],
        now_ms: i64,
    ) -> Vec<BudgetExclusion> {
        self.budget_statuses(key_id, budgets, now_ms)
            .into_iter()
            .filter(|s| s.exhausted || s.unavailable.is_some())
            .map(|s| BudgetExclusion {
                budget_id: s.id,
                provider: s.provider.as_deref().map(budget_provider_key),
                model: s.model.as_deref().map(budget_model_key),
                resets_at_ms: s.resets_at.as_deref().and_then(parse_iso8601_instant_ms),
                unavailable: s.unavailable.is_some(),
            })
            .collect()
    }
}

fn evaluate_budget_status(
    budget: &ApiKeyBudgetRule,
    key_aliases: &[KeyUsageAlias],
    buckets: &[KeyUsageBucket],
    base: ApiKeyBudgetStatus,
) -> ApiKeyBudgetStatus {
    let (mut sum_micro, mut sum_tokens, mut sum_requests) = (0i128, 0i128, 0i128);
    let (mut amb_micro, mut amb_tokens, mut amb_requests) = (0i128, 0i128, 0i128);
    let mut unpriced: i64 = 0;
    for bucket in buckets {
        match bucket_share(budget, key_aliases, bucket) {
            Some(BucketShare::Used) => {
                sum_micro += i128::from(bucket.cost_micro_usd);
                sum_tokens += i128::from(bucket.tokens);
                sum_requests += i128::from(bucket.requests);
                unpriced = unpriced.saturating_add(bucket.unpriced_requests);
            }
            Some(BucketShare::Ambiguous) => {
                amb_micro += i128::from(bucket.cost_micro_usd);
                amb_tokens += i128::from(bucket.tokens);
                amb_requests += i128::from(bucket.requests);
            }
            None => {}
        }
    }
    let (used, used_micro_usd, exhausted, ambiguous) = match budget.metric {
        BudgetMetric::Usd => {
            let limit_micro = usd_to_micro_usd(budget.limit).unwrap_or(i128::MAX);
            (
                micro_usd_to_usd(sum_micro),
                sum_micro,
                sum_micro >= limit_micro,
                (amb_micro > 0).then(|| micro_usd_to_usd(amb_micro)),
            )
        }
        BudgetMetric::Tokens => (
            sum_tokens as f64,
            0,
            (sum_tokens as f64) >= budget.limit,
            (amb_tokens > 0).then_some(amb_tokens as f64),
        ),
        BudgetMetric::Requests => (
            sum_requests as f64,
            0,
            (sum_requests as f64) >= budget.limit,
            (amb_requests > 0).then_some(amb_requests as f64),
        ),
    };
    ApiKeyBudgetStatus {
        used,
        used_micro_usd,
        unpriced_requests: unpriced,
        exhausted,
        ambiguous,
        ..base
    }
}
