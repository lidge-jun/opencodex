use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::Value;

use crate::ledgers::format_guard::parse_json_store_guarded;
use crate::ledgers::fs_io::{SidecarLock, read_private_utf8, write_private_atomic};
use crate::ledgers::redemptions_legacy::{
    ANTHROPIC_RETENTION_MS, AnthropicOperationRecord, AnthropicResetJournal, AnthropicResetStatus,
    CODEX_AUTO_REDEEM_FILENAME, CODEX_AUTO_REDEEM_RETENTION_MS, CodexAutoRedeemEntry,
    CodexAutoRedeemJournal, CodexAutoRedeemState, GROK_COUPON_LEDGER_FILENAME, GROK_RETENTION_MS,
    GrokCouponLedger, GrokCouponOperationRecord, GrokCouponStatus, MAX_LEGACY_LEDGER_BYTES,
    anthropic_journal_path, is_unresolved_grok_code, read_anthropic_reset_journal,
    read_codex_auto_redeem_journal, read_grok_coupon_ledger, write_anthropic_reset_journal,
    write_codex_auto_redeem_journal, write_grok_coupon_ledger,
};
pub use crate::ledgers::redemptions_merge::{
    AnthropicBeginDecision, AnthropicIdentity, AnthropicSettlementResult,
    CANONICAL_REDEMPTIONS_VERSION, CanonicalRedemptionsDoc, CodexAutoRedeemReserveResult,
    CodexOperationState, GrokOpenDecision, GrokSettlementInput, RedemptionError, RedemptionRank,
    merge_anthropic_record, merge_codex_auto_redeem_entry, merge_grok_record,
};

pub const CANONICAL_REDEMPTIONS_FILENAME: &str = "paid-operation-redemptions.json";
pub const CANONICAL_REDEMPTIONS_LOCK: &str = "paid-operation-redemptions.lock";
pub const ANTHROPIC_RESET_LEASE_MS: i64 = 90_000;
pub const ANTHROPIC_RESET_RETRY_WINDOW_MS: i64 = 600_000;
pub const MAX_ANTHROPIC_OPERATIONS: usize = 256;
pub const MAX_GROK_OPERATIONS: usize = 256;

pub struct RedemptionLedger {
    home_dir: PathBuf,
}

impl RedemptionLedger {
    pub fn new(home_dir: impl Into<PathBuf>) -> Self {
        Self {
            home_dir: home_dir.into(),
        }
    }

    pub fn canonical_path(&self) -> PathBuf {
        self.home_dir.join(CANONICAL_REDEMPTIONS_FILENAME)
    }

    pub fn codex_auto_redeem_path(&self) -> PathBuf {
        self.home_dir.join(CODEX_AUTO_REDEEM_FILENAME)
    }

    pub fn grok_coupon_path(&self) -> PathBuf {
        self.home_dir.join(GROK_COUPON_LEDGER_FILENAME)
    }

    pub fn anthropic_path(&self, instance: &str) -> Result<PathBuf, RedemptionError> {
        Ok(anthropic_journal_path(&self.home_dir, instance)?)
    }

    fn lock(&self) -> Result<SidecarLock, RedemptionError> {
        Ok(SidecarLock::try_acquire(
            &self.home_dir.join(CANONICAL_REDEMPTIONS_LOCK),
        )?)
    }

    fn read_canonical(&self) -> Result<CanonicalRedemptionsDoc, RedemptionError> {
        let path = self.canonical_path();
        let Some(raw) = read_private_utf8(&path, MAX_LEGACY_LEDGER_BYTES)? else {
            return Ok(CanonicalRedemptionsDoc::default());
        };
        let parsed = parse_json_store_guarded(
            "paid-operation-redemptions",
            &raw,
            CANONICAL_REDEMPTIONS_VERSION,
        )?
        .ok_or_else(|| {
            RedemptionError::Corrupt("invalid JSON in canonical redemption ledger".to_owned())
        })?;
        let version = parsed
            .get("version")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                RedemptionError::Corrupt("canonical redemption ledger missing version".to_owned())
            })?;
        if version != CANONICAL_REDEMPTIONS_VERSION {
            return Err(RedemptionError::Corrupt(format!(
                "unsupported canonical redemption ledger version {version}"
            )));
        }
        serde_json::from_value(parsed)
            .map_err(|err| RedemptionError::Corrupt(format!("canonical redemption schema: {err}")))
    }

    fn write_canonical(&self, doc: &CanonicalRedemptionsDoc) -> Result<(), RedemptionError> {
        let path = self.canonical_path();
        if let Some(existing) = read_private_utf8(&path, MAX_LEGACY_LEDGER_BYTES)? {
            let _ = parse_json_store_guarded(
                "paid-operation-redemptions",
                &existing,
                CANONICAL_REDEMPTIONS_VERSION,
            )?;
        }
        let mut out = doc.clone();
        out.version = CANONICAL_REDEMPTIONS_VERSION;
        let payload = serde_json::to_string_pretty(&out)
            .map_err(|err| RedemptionError::Corrupt(err.to_string()))?;
        write_private_atomic(&path, payload.as_bytes())?;
        Ok(())
    }

    /// Sync canonical + legacy mirror for Anthropic BEFORE any external request.
    pub fn sync_anthropic(
        &self,
        instance: &str,
        now_ms: i64,
    ) -> Result<AnthropicResetJournal, RedemptionError> {
        let _lock = self.lock()?;
        self.sync_anthropic_locked(instance, now_ms)
    }

    fn sync_anthropic_locked(
        &self,
        instance: &str,
        now_ms: i64,
    ) -> Result<AnthropicResetJournal, RedemptionError> {
        let legacy_path = self.anthropic_path(instance)?;
        let mut canonical = self.read_canonical()?;
        let legacy = read_anthropic_reset_journal(&legacy_path)?;
        let merged_ops = canonical.anthropic.entry(instance.to_owned()).or_default();
        for (op_id, legacy_rec) in &legacy.operations {
            merged_ops
                .entry(op_id.clone())
                .and_modify(|cur| *cur = merge_anthropic_record(cur, legacy_rec))
                .or_insert_with(|| legacy_rec.clone());
        }
        let cutoff = now_ms - ANTHROPIC_RETENTION_MS;
        merged_ops.retain(|_, rec| rec.updated_at > cutoff);
        let synced = AnthropicResetJournal {
            version: 1,
            min_reader: legacy.min_reader,
            operations: merged_ops.clone(),
            extra: legacy.extra,
        };
        self.write_canonical(&canonical)?;
        write_anthropic_reset_journal(&legacy_path, &synced, now_ms)?;
        Ok(synced)
    }

    /// Sync canonical + legacy mirror for Grok BEFORE any external request,
    /// applying Grok v1 legacy conversion before merge.
    pub fn sync_grok(&self, now_ms: i64) -> Result<GrokCouponLedger, RedemptionError> {
        let _lock = self.lock()?;
        self.sync_grok_locked(now_ms)
    }

    fn sync_grok_locked(&self, now_ms: i64) -> Result<GrokCouponLedger, RedemptionError> {
        let mut canonical = self.read_canonical()?;
        let legacy_path = self.grok_coupon_path();
        let legacy = read_grok_coupon_ledger(&legacy_path)?;
        for (op_id, legacy_rec) in &legacy.operations {
            canonical
                .grok
                .entry(op_id.clone())
                .and_modify(|cur| *cur = merge_grok_record(cur, legacy_rec))
                .or_insert_with(|| legacy_rec.clone());
        }
        let cutoff = now_ms - GROK_RETENTION_MS;
        canonical.grok.retain(|_, rec| rec.updated_at > cutoff);
        let synced = GrokCouponLedger {
            version: 2,
            min_reader: legacy.min_reader,
            operations: canonical.grok.clone(),
            extra: legacy.extra,
        };
        self.write_canonical(&canonical)?;
        write_grok_coupon_ledger(&legacy_path, &synced, now_ms)?;
        Ok(synced)
    }

    /// Sync canonical + legacy mirror for ChatGPT auto-redeem BEFORE any external request.
    pub fn sync_codex_auto_redeem(
        &self,
        now_ms: i64,
    ) -> Result<CodexAutoRedeemJournal, RedemptionError> {
        let _lock = self.lock()?;
        self.sync_codex_auto_redeem_locked(now_ms)
    }

    fn sync_codex_auto_redeem_locked(
        &self,
        now_ms: i64,
    ) -> Result<CodexAutoRedeemJournal, RedemptionError> {
        let mut canonical = self.read_canonical()?;
        let legacy_path = self.codex_auto_redeem_path();
        let legacy = read_codex_auto_redeem_journal(&legacy_path)?;
        for entry in &legacy.entries {
            canonical
                .codex_auto_redeem
                .entry(entry.redeem_request_id.clone())
                .and_modify(|cur| *cur = merge_codex_auto_redeem_entry(cur, entry))
                .or_insert_with(|| entry.clone());
        }
        let cutoff = now_ms - CODEX_AUTO_REDEEM_RETENTION_MS;
        canonical
            .codex_auto_redeem
            .retain(|_, e| e.state != CodexAutoRedeemState::Settled || e.updated_at > cutoff);
        let synced = CodexAutoRedeemJournal {
            version: 1,
            min_reader: legacy.min_reader,
            entries: canonical.codex_auto_redeem.values().cloned().collect(),
            extra: legacy.extra,
        };
        self.write_canonical(&canonical)?;
        write_codex_auto_redeem_journal(&legacy_path, &synced, now_ms)?;
        Ok(synced)
    }

    pub fn begin_anthropic_reset(
        &self,
        instance: &str,
        identity: &AnthropicIdentity,
        now_ms: i64,
    ) -> Result<AnthropicBeginDecision, RedemptionError> {
        let _lock = self.lock()?;
        let mut journal = self.sync_anthropic_locked(instance, now_ms)?;
        if let Some(existing) = journal.operations.get_mut(&identity.operation_id) {
            if existing.account_id != identity.account_id
                || existing.grant_id != identity.grant_id
                || existing.org_digest != identity.org_digest
            {
                return Ok(AnthropicBeginDecision::IdentityMismatch);
            }
            if existing.status == AnthropicResetStatus::Settled {
                return Ok(AnthropicBeginDecision::Replay {
                    code: existing
                        .code
                        .clone()
                        .unwrap_or_else(|| "unavailable".to_owned()),
                    resets_left: existing.resets_left.flatten(),
                    settled_at: existing.updated_at,
                    claimed_at: existing.created_at,
                    cleared: existing.cleared.clone().unwrap_or_default(),
                });
            }
            if existing.lease_until > now_ms {
                return Ok(AnthropicBeginDecision::InFlight);
            }
            if now_ms - existing.created_at >= ANTHROPIC_RESET_RETRY_WINDOW_MS {
                return Ok(AnthropicBeginDecision::Expired);
            }
            existing.attempts = existing.attempts.saturating_add(1);
            existing.lease_until = now_ms + ANTHROPIC_RESET_LEASE_MS;
            existing.updated_at = now_ms;
            let attempt = existing.attempts;
            self.persist_anthropic_locked(instance, &journal, now_ms)?;
            return Ok(AnthropicBeginDecision::Execute { attempt });
        }
        // Any open Anthropic operation has rank 1 (dispatched / outcome unknown) and blocks
        // opening a second claim for the same account across all grants inside the retry window.
        let mut prior: Option<(&str, i64)> = None;
        for (op_id, rec) in &journal.operations {
            if RedemptionRank::from_anthropic_status(rec.status) == RedemptionRank::Dispatched
                && rec.account_id == identity.account_id
                && rec.org_digest == identity.org_digest
                && now_ms - rec.created_at < ANTHROPIC_RESET_RETRY_WINDOW_MS
                && prior.is_none_or(|(_, created)| rec.created_at > created)
            {
                prior = Some((op_id.as_str(), rec.created_at));
            }
        }
        if let Some((op_id, _)) = prior {
            return Ok(AnthropicBeginDecision::UnresolvedPrior {
                operation_id: op_id.to_owned(),
            });
        }
        if journal.operations.len() >= MAX_ANTHROPIC_OPERATIONS {
            return Ok(AnthropicBeginDecision::Capacity);
        }
        journal.operations.insert(
            identity.operation_id.clone(),
            AnthropicOperationRecord {
                account_id: identity.account_id.clone(),
                grant_id: identity.grant_id.clone(),
                org_digest: identity.org_digest.clone(),
                status: AnthropicResetStatus::Open,
                code: None,
                resets_left: None,
                cleared: None,
                attempts: 1,
                lease_until: now_ms + ANTHROPIC_RESET_LEASE_MS,
                created_at: now_ms,
                updated_at: now_ms,
                extra: BTreeMap::new(),
            },
        );
        self.persist_anthropic_locked(instance, &journal, now_ms)?;
        Ok(AnthropicBeginDecision::Execute { attempt: 1 })
    }

    pub fn settle_anthropic_reset(
        &self,
        instance: &str,
        operation_id: &str,
        code: &str,
        resets_left: Option<i64>,
        cleared: Vec<String>,
        now_ms: i64,
    ) -> Result<AnthropicSettlementResult, RedemptionError> {
        let _lock = self.lock()?;
        let mut journal = self.sync_anthropic_locked(instance, now_ms)?;
        let existing = journal.operations.get_mut(operation_id).ok_or_else(|| {
            RedemptionError::Corrupt(format!("anthropic operation {operation_id} not found"))
        })?;
        if existing.status == AnthropicResetStatus::Settled {
            return Ok(AnthropicSettlementResult {
                code: existing
                    .code
                    .clone()
                    .unwrap_or_else(|| "unavailable".to_owned()),
                resets_left: existing.resets_left.flatten(),
                settled_at: existing.updated_at,
                claimed_at: existing.created_at,
                cleared: existing.cleared.clone().unwrap_or_default(),
            });
        }
        existing.status = AnthropicResetStatus::Settled;
        existing.code = Some(code.to_owned());
        existing.resets_left = Some(resets_left);
        existing.cleared = Some(cleared.clone());
        existing.lease_until = 0;
        existing.updated_at = now_ms;
        let claimed_at = existing.created_at;
        self.persist_anthropic_locked(instance, &journal, now_ms)?;
        Ok(AnthropicSettlementResult {
            code: code.to_owned(),
            resets_left,
            settled_at: now_ms,
            claimed_at,
            cleared,
        })
    }

    pub fn release_anthropic_lease(
        &self,
        instance: &str,
        operation_id: &str,
        now_ms: i64,
    ) -> Result<(), RedemptionError> {
        let _lock = self.lock()?;
        let mut journal = self.sync_anthropic_locked(instance, now_ms)?;
        if let Some(existing) = journal.operations.get_mut(operation_id)
            && existing.status == AnthropicResetStatus::Open
        {
            existing.lease_until = now_ms;
            existing.updated_at = now_ms;
            self.persist_anthropic_locked(instance, &journal, now_ms)?;
        }
        Ok(())
    }

    fn persist_anthropic_locked(
        &self,
        instance: &str,
        journal: &AnthropicResetJournal,
        now_ms: i64,
    ) -> Result<(), RedemptionError> {
        let legacy_path = self.anthropic_path(instance)?;
        let mut canonical = self.read_canonical()?;
        canonical
            .anthropic
            .insert(instance.to_owned(), journal.operations.clone());
        self.write_canonical(&canonical)?;
        write_anthropic_reset_journal(&legacy_path, journal, now_ms)?;
        Ok(())
    }

    pub fn open_grok_coupon(
        &self,
        operation_id: &str,
        account_id: &str,
        token_id: Option<&str>,
        now_ms: i64,
    ) -> Result<GrokOpenDecision, RedemptionError> {
        let _lock = self.lock()?;
        let mut ledger = self.sync_grok_locked(now_ms)?;
        let cutoff = now_ms - GROK_RETENTION_MS;
        ledger.operations.retain(|_, op| op.updated_at > cutoff);
        if let Some(existing) = ledger.operations.get(operation_id) {
            if existing.account_id != account_id {
                return Ok(GrokOpenDecision::IdentityMismatch);
            }
            if let (Some(req_tok), Some(rec_tok)) = (token_id, existing.token_id.as_deref())
                && req_tok != rec_tok
            {
                return Ok(GrokOpenDecision::TokenMismatch);
            }
            if RedemptionRank::from_grok_v2_status(existing.status) != RedemptionRank::Unsent {
                let terminal = matches!(
                    existing.status,
                    GrokCouponStatus::Settled | GrokCouponStatus::Failed
                ) && existing
                    .code
                    .as_deref()
                    .is_some_and(|c| !c.is_empty() && !is_unresolved_grok_code(c));
                return Ok(GrokOpenDecision::Replay {
                    operation_id: operation_id.to_owned(),
                    account_id: existing.account_id.clone(),
                    token_id: existing.token_id.clone(),
                    token_validity_end: existing.token_validity_end,
                    attempted_at: (existing.status == GrokCouponStatus::Attempted)
                        .then_some(existing.updated_at),
                    code: existing.code.clone(),
                    settled_at: existing.updated_at,
                    status: existing.status,
                    terminal,
                });
            }
            return Ok(GrokOpenDecision::Execute {
                operation_id: operation_id.to_owned(),
                account_id: existing.account_id.clone(),
                token_id: existing.token_id.clone(),
            });
        }
        if ledger.operations.len() >= MAX_GROK_OPERATIONS {
            return Ok(GrokOpenDecision::Capacity);
        }
        ledger.operations.insert(
            operation_id.to_owned(),
            GrokCouponOperationRecord {
                account_id: account_id.to_owned(),
                token_id: token_id.map(str::to_owned),
                status: GrokCouponStatus::Open,
                code: None,
                token_validity_end: None,
                created_at: now_ms,
                updated_at: now_ms,
                extra: BTreeMap::new(),
            },
        );
        self.persist_grok_locked(&ledger, now_ms)?;
        Ok(GrokOpenDecision::Execute {
            operation_id: operation_id.to_owned(),
            account_id: account_id.to_owned(),
            token_id: token_id.map(str::to_owned),
        })
    }

    pub fn mark_grok_attempt(
        &self,
        operation_id: &str,
        token_id: &str,
        token_validity_end: Option<i64>,
        now_ms: i64,
    ) -> Result<bool, RedemptionError> {
        let _lock = self.lock()?;
        let mut ledger = self.sync_grok_locked(now_ms)?;
        let Some(existing) = ledger.operations.get_mut(operation_id) else {
            return Ok(false);
        };
        if existing.status != GrokCouponStatus::Open
            || existing
                .token_id
                .as_deref()
                .is_some_and(|tok| tok != token_id)
        {
            return Ok(false);
        }
        existing.status = GrokCouponStatus::Attempted;
        existing.token_id = Some(token_id.to_owned());
        if let Some(end) = token_validity_end {
            existing.token_validity_end = Some(end);
        }
        existing.updated_at = now_ms;
        self.persist_grok_locked(&ledger, now_ms)?;
        Ok(true)
    }

    pub fn settle_grok_coupon(
        &self,
        settlement: &GrokSettlementInput<'_>,
        now_ms: i64,
    ) -> Result<bool, RedemptionError> {
        // Exact TS Grok transition matrix (`src/grok/reset-coupon-ledger.ts`):
        // only `(Open -> Failed)` and `(Attempted -> Settled with token_id: Some)` are legal.
        // Terminal (`Settled`/`Failed`) records are immutable and never overwritten.
        let legal_transition = matches!(
            (settlement.expected_status, settlement.final_status),
            (GrokCouponStatus::Open, GrokCouponStatus::Failed)
                | (GrokCouponStatus::Attempted, GrokCouponStatus::Settled)
        );
        if !legal_transition {
            return Ok(false);
        }
        if settlement.final_status == GrokCouponStatus::Settled && settlement.token_id.is_none() {
            return Ok(false);
        }
        let _lock = self.lock()?;
        let mut ledger = self.sync_grok_locked(now_ms)?;
        let Some(existing) = ledger.operations.get_mut(settlement.operation_id) else {
            return Ok(false);
        };
        if existing.status != settlement.expected_status
            || existing.account_id != settlement.account_id
        {
            return Ok(false);
        }
        if let (Some(req_tok), Some(rec_tok)) = (settlement.token_id, existing.token_id.as_deref())
            && req_tok != rec_tok
        {
            return Ok(false);
        }
        if settlement.final_status == GrokCouponStatus::Settled
            && existing.token_id.as_deref() != settlement.token_id
        {
            return Ok(false);
        }
        existing.status = settlement.final_status;
        existing.code = Some(settlement.code.to_owned());
        if let Some(tok) = settlement.token_id {
            existing.token_id = Some(tok.to_owned());
        }
        existing.updated_at = now_ms;
        self.persist_grok_locked(&ledger, now_ms)?;
        Ok(true)
    }

    fn persist_grok_locked(
        &self,
        ledger: &GrokCouponLedger,
        now_ms: i64,
    ) -> Result<(), RedemptionError> {
        let mut canonical = self.read_canonical()?;
        canonical.grok = ledger.operations.clone();
        self.write_canonical(&canonical)?;
        write_grok_coupon_ledger(&self.grok_coupon_path(), ledger, now_ms)?;
        Ok(())
    }

    pub fn reserve_codex_auto_redeem(
        &self,
        account_key: &str,
        granted_at: &str,
        expires_at: &str,
        credit_id: Option<&str>,
        redeem_request_id: &str,
        now_ms: i64,
    ) -> Result<CodexAutoRedeemReserveResult, RedemptionError> {
        let _lock = self.lock()?;
        let mut journal = self.sync_codex_auto_redeem_locked(now_ms)?;
        if let Some(exact) = journal.entries.iter().find(|e| {
            e.account_key == account_key
                && e.granted_at == granted_at
                && e.expires_at == expires_at
                && e.credit_id.as_deref() == credit_id
        }) {
            return Ok(if exact.state == CodexAutoRedeemState::Settled {
                CodexAutoRedeemReserveResult::AlreadySettled(exact.clone())
            } else {
                CodexAutoRedeemReserveResult::Execute(exact.clone())
            });
        }
        if credit_id.is_some() {
            if let Some(legacy_unnamed) = journal.entries.iter().find(|e| {
                e.account_key == account_key
                    && e.granted_at == granted_at
                    && e.expires_at == expires_at
                    && e.credit_id.is_none()
            }) {
                return Ok(if legacy_unnamed.state == CodexAutoRedeemState::Settled {
                    CodexAutoRedeemReserveResult::AlreadySettled(legacy_unnamed.clone())
                } else {
                    CodexAutoRedeemReserveResult::Execute(legacy_unnamed.clone())
                });
            }
        } else if let Some(named) = journal.entries.iter().find(|e| {
            e.account_key == account_key
                && e.granted_at == granted_at
                && e.expires_at == expires_at
                && e.credit_id.is_some()
        }) {
            return Ok(CodexAutoRedeemReserveResult::ConflictNamedVsUnnamed(
                named.clone(),
            ));
        }
        let created = CodexAutoRedeemEntry {
            account_key: account_key.to_owned(),
            granted_at: granted_at.to_owned(),
            expires_at: expires_at.to_owned(),
            credit_id: credit_id.map(str::to_owned),
            redeem_request_id: redeem_request_id.to_owned(),
            state: CodexAutoRedeemState::Dispatched,
            updated_at: now_ms,
            extra: BTreeMap::new(),
        };
        journal.entries.push(created.clone());
        self.persist_codex_auto_redeem_locked(&journal, now_ms)?;
        Ok(CodexAutoRedeemReserveResult::Execute(created))
    }

    pub fn settle_codex_auto_redeem(
        &self,
        account_key: &str,
        redeem_request_id: &str,
        now_ms: i64,
    ) -> Result<bool, RedemptionError> {
        let _lock = self.lock()?;
        let mut journal = self.sync_codex_auto_redeem_locked(now_ms)?;
        let Some(entry) = journal
            .entries
            .iter_mut()
            .find(|e| e.account_key == account_key && e.redeem_request_id == redeem_request_id)
        else {
            return Ok(false);
        };
        if entry.state != CodexAutoRedeemState::Settled {
            entry.state = CodexAutoRedeemState::Settled;
            entry.updated_at = now_ms;
            self.persist_codex_auto_redeem_locked(&journal, now_ms)?;
        }
        Ok(true)
    }

    fn persist_codex_auto_redeem_locked(
        &self,
        journal: &CodexAutoRedeemJournal,
        now_ms: i64,
    ) -> Result<(), RedemptionError> {
        let mut canonical = self.read_canonical()?;
        let cutoff = now_ms - CODEX_AUTO_REDEEM_RETENTION_MS;
        canonical.codex_auto_redeem = journal
            .entries
            .iter()
            .filter(|e| e.state != CodexAutoRedeemState::Settled || e.updated_at > cutoff)
            .map(|e| (e.redeem_request_id.clone(), e.clone()))
            .collect();
        self.write_canonical(&canonical)?;
        write_codex_auto_redeem_journal(&self.codex_auto_redeem_path(), journal, now_ms)?;
        Ok(())
    }
}
