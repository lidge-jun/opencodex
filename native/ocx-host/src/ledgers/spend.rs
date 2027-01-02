use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use crate::ledgers::spend_journal::{
    CheckpointScopeEntry, CheckpointSendEntry, JournalRecord, PoolContinuity, ReservationStatus,
    ScopeRef, SpendJournal, SpendJournalError, SpendScope, UnparsedLineClass,
    classify_unparsed_line, hash_spend_alias, parse_spend_journal_record,
};
use crate::ledgers::spend_owner::{SpendLedgerOwnerError, SpendLedgerOwnerErrorCode};
pub use crate::ledgers::spend_types::{
    DEFAULT_COMPACT_AFTER_RECORDS, DEFAULT_MAX_TRACKED_SCOPES, DEFAULT_MAX_TRACKED_SENDS,
    DEFAULT_RETENTION_MS, ScopeSpendSnapshot, SpendDenial, SpendReservationDecision,
    SpendReservationPolicy, SpendReservationRequest, SpendScopeLimit, SpendScopes, SpendUsage,
};

#[derive(Debug, Clone, Default)]
pub(crate) struct ScopeState {
    pub(crate) settled: u64,
    pub(crate) reserved: u64,
    pub(crate) unresolved: u64,
    pub(crate) last_seen_at: u64,
}

impl ScopeState {
    pub(crate) fn total(&self) -> u64 {
        self.settled
            .saturating_add(self.reserved)
            .saturating_add(self.unresolved)
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Reservation {
    pub(crate) targets: Vec<ScopeRef>,
    pub(crate) tokens: u64,
    pub(crate) status: ReservationStatus,
    pub(crate) at: u64,
    pub(crate) resolved_at: u64,
}

pub struct SpendReservationLedger<J: SpendJournal> {
    pub(crate) journal: J,
    pub(crate) policy: SpendReservationPolicy,
    pub(crate) salt: String,
    pub(crate) scopes: BTreeMap<(SpendScope, String), ScopeState>,
    pub(crate) reservations: BTreeMap<String, Reservation>,
    pub(crate) pending_records: VecDeque<JournalRecord>,
    nondurable_reserves: HashMap<String, JournalRecord>,
    retained_ordinary: HashSet<String>,
    pub(crate) pool_continuity: PoolContinuity,
    pub(crate) persist_failures: usize,
    corrupt_records: usize,
    pub(crate) records_on_disk: usize,
}

impl<J: SpendJournal> SpendReservationLedger<J> {
    pub fn open(
        mut journal: J,
        salt: String,
        policy: SpendReservationPolicy,
        now_ms: u64,
    ) -> Result<Self, SpendLedgerOwnerError> {
        let lines = match journal.read_lines() {
            Ok(lines) => lines,
            Err(SpendJournalError::Owner(err)) => return Err(err),
            Err(SpendJournalError::Io(err)) => {
                return Err(SpendLedgerOwnerError::new(
                    SpendLedgerOwnerErrorCode::Unavailable,
                    format!("Spend-ledger journal could not be opened safely: {err}"),
                ));
            }
        };
        let pool_continuity = PoolContinuity::resolve_from_config(
            policy.pool_aliases.as_ref(),
            &salt,
            policy.canonical_provider_ids.as_deref(),
        );
        let mut ledger = Self {
            journal,
            policy,
            salt,
            scopes: BTreeMap::new(),
            reservations: BTreeMap::new(),
            pending_records: VecDeque::new(),
            nondurable_reserves: HashMap::new(),
            retained_ordinary: HashSet::new(),
            pool_continuity,
            persist_failures: 0,
            corrupt_records: 0,
            records_on_disk: lines.len(),
        };
        for (idx, line) in lines.iter().enumerate() {
            let is_final = idx + 1 == lines.len();
            let Some(record) = parse_spend_journal_record(line) else {
                if classify_unparsed_line(line, is_final) == UnparsedLineClass::Corrupt {
                    ledger.corrupt_records += 1;
                }
                continue;
            };
            ledger.apply_record(record);
        }
        // Any live reservation surviving replay lost its owning process: move it to `lost`
        // (reserved -> unresolved) so zero overspend holds across crash/kill.
        let enforced_replay = ledger.policy.ceilings_configured();
        let all_sends: Vec<(String, bool)> = ledger
            .reservations
            .iter()
            .map(|(send, res)| (send.clone(), res.status.is_live()))
            .collect();
        for (send, was_live) in all_sends {
            if was_live {
                let lost_rec = JournalRecord::Lost {
                    send: send.clone(),
                    at: now_ms,
                };
                let durable = ledger.append_record(&lost_rec)?;
                ledger.apply_resolve(&send, ReservationStatus::Lost, 0, now_ms);
                if !durable && enforced_replay {
                    ledger.pending_records.push_back(lost_rec);
                }
            }
            if enforced_replay && ledger.flush_pending()? {
                let forget_rec = JournalRecord::Forget {
                    send: send.clone(),
                    at: now_ms,
                };
                if ledger.append_record(&forget_rec)? {
                    ledger.apply_forget(&send);
                }
            }
        }
        Ok(ledger)
    }

    pub fn policy(&self) -> &SpendReservationPolicy {
        &self.policy
    }

    pub fn persist_failures(&self) -> usize {
        self.persist_failures
    }

    pub fn corrupt_records(&self) -> usize {
        self.corrupt_records
    }

    pub fn degraded(&self) -> bool {
        self.persist_failures > 0 || self.corrupt_records > 0
    }

    pub fn reconfigure(&mut self, next: SpendReservationPolicy) {
        self.pool_continuity = PoolContinuity::resolve_from_config(
            next.pool_aliases.as_ref(),
            &self.salt,
            next.canonical_provider_ids.as_deref(),
        );
        self.policy = next;
    }

    pub fn check_pool_continuity(&self) -> Option<SpendDenial> {
        self.policy.pool.max_tokens?;
        if self.corrupt_records > 0 {
            return Some(SpendDenial::JournalCorrupt {
                corrupt_records: self.corrupt_records,
            });
        }
        self.prepare_pool_continuity(None)
    }

    pub fn has_unbound_positive_pool_history(&self) -> bool {
        self.scopes.iter().any(|((scope, alias), state)| {
            *scope == SpendScope::Pool && state.total() > 0 && !self.pool_continuity.known(alias)
        })
    }

    pub fn reserve(
        &mut self,
        request: &SpendReservationRequest,
    ) -> Result<SpendReservationDecision, SpendLedgerOwnerError> {
        let pending_durable = self.flush_pending()?;
        let tokens = request
            .input_tokens
            .saturating_add(request.output_ceiling_tokens);
        let at = request.at;
        let send = self.alias_for("send", &request.send_id);
        let refs = self.refs_for(&request.scopes);
        let enforced = refs
            .iter()
            .any(|r| self.policy.limit_for(r.scope).is_some());

        if self.reservations.contains_key(&send) {
            return Ok(SpendReservationDecision::Denied(
                SpendDenial::DuplicateSendId {
                    send_id: request.send_id.clone(),
                },
            ));
        }
        if enforced && self.corrupt_records > 0 {
            return Ok(SpendReservationDecision::Denied(
                SpendDenial::JournalCorrupt {
                    corrupt_records: self.corrupt_records,
                },
            ));
        }
        if enforced && !request.already_sent && !pending_durable {
            return Ok(SpendReservationDecision::Denied(
                SpendDenial::ReserveNotDurable {
                    send_id: request.send_id.clone(),
                },
            ));
        }
        if enforced
            && !request.already_sent
            && let Some(denial) = self.prepare_pool_continuity(request.scopes.pool_id.as_deref())
        {
            return Ok(SpendReservationDecision::Denied(denial));
        }
        if let Some(denial) = self.make_room(&refs, at)? {
            return Ok(SpendReservationDecision::Denied(denial));
        }
        if let Some(denial) = self.check_scope_limits(request, &refs, tokens) {
            return Ok(SpendReservationDecision::Denied(denial));
        }
        let record = JournalRecord::Reserve {
            send: send.clone(),
            targets: refs.clone(),
            tokens,
            at,
        };
        let durable = self.append_record(&record)?;
        if !durable && enforced && !request.already_sent {
            return Ok(SpendReservationDecision::Denied(
                SpendDenial::ReserveNotDurable {
                    send_id: request.send_id.clone(),
                },
            ));
        }
        self.apply_reserve(&send, refs, tokens, at);
        if !durable {
            self.nondurable_reserves.insert(send, record);
        }
        self.compact_if_needed(at)?;
        Ok(SpendReservationDecision::Reserved {
            send_id: request.send_id.clone(),
            tokens,
            durable,
        })
    }

    fn check_scope_limits(
        &self,
        request: &SpendReservationRequest,
        refs: &[ScopeRef],
        tokens: u64,
    ) -> Option<SpendDenial> {
        for r in refs {
            let limit = if request.already_sent {
                None
            } else {
                self.policy.limit_for(r.scope)
            };
            let Some(limit) = limit else { continue };
            let (state, includes_unbound) = if r.scope == SpendScope::Pool {
                match self.pool_state(&r.alias) {
                    Some((tot, unbound)) => (Some(tot), unbound),
                    None => (None, false),
                }
            } else {
                (self.scopes.get(&(r.scope, r.alias.clone())).cloned(), false)
            };
            let projected = state
                .as_ref()
                .map_or(0, ScopeState::total)
                .saturating_add(tokens);
            if projected > limit {
                let scope_id = match r.scope {
                    SpendScope::Root => request.scopes.root_id.clone().unwrap_or_default(),
                    SpendScope::Identity => request.scopes.identity_id.clone().unwrap_or_default(),
                    SpendScope::Pool => request.scopes.pool_id.clone().unwrap_or_default(),
                };
                return Some(SpendDenial::SpendLimitExceeded {
                    scope: r.scope,
                    scope_id,
                    limit,
                    projected,
                    includes_unbound_pool_history: includes_unbound,
                });
            }
        }
        None
    }

    pub fn mark_dispatched(
        &mut self,
        send_id: &str,
        now_ms: u64,
    ) -> Result<bool, SpendLedgerOwnerError> {
        let send = self.alias_for("send", send_id);
        let Some(res) = self.reservations.get(&send) else {
            return Ok(false);
        };
        if res.status != ReservationStatus::Open {
            return Ok(false);
        }
        self.repair_reserve_prefix(&send);
        self.apply_dispatch(&send, now_ms);
        let rec = JournalRecord::Dispatch {
            send: send.clone(),
            at: now_ms,
        };
        if self.retained_ordinary.contains(&send) {
            self.append_reported(rec)?;
        } else {
            let _ = self.append_record(&rec)?;
        }
        Ok(true)
    }

    pub fn abandon(&mut self, send_id: &str, now_ms: u64) -> Result<bool, SpendLedgerOwnerError> {
        let send = self.alias_for("send", send_id);
        let Some(res) = self.reservations.get(&send) else {
            return Ok(false);
        };
        if res.status != ReservationStatus::Open {
            return Ok(false);
        }
        self.apply_resolve(&send, ReservationStatus::Abandoned, 0, now_ms);
        let _ = self.append_record(&JournalRecord::Abandon { send, at: now_ms })?;
        Ok(true)
    }

    pub fn settle(
        &mut self,
        send_id: &str,
        usage: SpendUsage,
        now_ms: u64,
    ) -> Result<bool, SpendLedgerOwnerError> {
        let send = self.alias_for("send", send_id);
        let Some(res) = self.reservations.get(&send) else {
            return Ok(false);
        };
        if !res.status.is_live() {
            return Ok(false);
        }
        self.repair_reserve_prefix(&send);
        let tokens = usage.input_tokens.saturating_add(usage.output_tokens);
        let rec = JournalRecord::Settle {
            send: send.clone(),
            tokens,
            at: now_ms,
        };
        if self.retained_ordinary.contains(&send) {
            self.append_reported(rec)?;
        } else {
            let _ = self.append_record(&rec)?;
        }
        self.apply_resolve(&send, ReservationStatus::Settled, tokens, now_ms);
        Ok(true)
    }

    pub fn mark_lost(&mut self, send_id: &str, now_ms: u64) -> Result<bool, SpendLedgerOwnerError> {
        let send = self.alias_for("send", send_id);
        let Some(res) = self.reservations.get(&send) else {
            return Ok(false);
        };
        if !res.status.is_live() {
            return Ok(false);
        }
        self.repair_reserve_prefix(&send);
        let rec = JournalRecord::Lost {
            send: send.clone(),
            at: now_ms,
        };
        if self.retained_ordinary.contains(&send) {
            self.append_reported(rec)?;
        } else {
            let _ = self.append_record(&rec)?;
        }
        self.apply_resolve(&send, ReservationStatus::Lost, 0, now_ms);
        Ok(true)
    }

    pub fn knows(&self, send_id: &str) -> bool {
        self.reservations
            .contains_key(&self.alias_for("send", send_id))
    }

    pub fn snapshot(&self, scope: SpendScope, scope_id: &str) -> Option<ScopeSpendSnapshot> {
        let alias = self.alias_for(scope.as_str(), scope_id);
        let state = if scope == SpendScope::Pool {
            self.pool_state(&alias).map(|(s, _)| s)?
        } else {
            self.scopes.get(&(scope, alias))?.clone()
        };
        Some(ScopeSpendSnapshot {
            settled: state.settled,
            reserved: state.reserved,
            unresolved: state.unresolved,
            exhausted: self.is_exhausted(scope, &state),
        })
    }

    pub fn exhausted(
        &self,
        scope: SpendScope,
        scope_id: &str,
        excluding_send_id: Option<&str>,
    ) -> bool {
        let alias = self.alias_for(scope.as_str(), scope_id);
        let Some(mut state) = (if scope == SpendScope::Pool {
            self.pool_state(&alias).map(|(s, _)| s)
        } else {
            self.scopes.get(&(scope, alias.clone())).cloned()
        }) else {
            return false;
        };
        if let Some(ex_id) = excluding_send_id
            && let Some(own) = self.reservations.get(&self.alias_for("send", ex_id))
            && own.status == ReservationStatus::Open
            && own.targets.iter().any(|t| {
                t.scope == scope
                    && if scope == SpendScope::Pool {
                        !self.pool_continuity.known(&t.alias)
                            || self.pool_continuity.resolve(&t.alias)
                                == self.pool_continuity.resolve(&alias)
                    } else {
                        t.alias == alias
                    }
            })
        {
            state.reserved = state.reserved.saturating_sub(own.tokens);
        }
        self.is_exhausted(scope, &state)
    }

    fn alias_for(&self, kind: &str, id: &str) -> String {
        hash_spend_alias(&self.salt, kind, id)
    }

    fn refs_for(&self, scopes: &SpendScopes) -> Vec<ScopeRef> {
        let mut refs = Vec::new();
        if let Some(ref id) = scopes.root_id {
            refs.push(ScopeRef {
                scope: SpendScope::Root,
                alias: self.alias_for("root", id),
            });
        }
        if let Some(ref id) = scopes.identity_id {
            refs.push(ScopeRef {
                scope: SpendScope::Identity,
                alias: self.alias_for("identity", id),
            });
        }
        if let Some(ref id) = scopes.pool_id {
            refs.push(ScopeRef {
                scope: SpendScope::Pool,
                alias: self.alias_for("pool", id),
            });
        }
        refs
    }

    pub(crate) fn is_exhausted(&self, scope: SpendScope, state: &ScopeState) -> bool {
        self.policy
            .limit_for(scope)
            .is_some_and(|limit| state.total() >= limit)
    }

    pub(crate) fn append_record(
        &mut self,
        record: &JournalRecord,
    ) -> Result<bool, SpendLedgerOwnerError> {
        match self.journal.append_line(&record.to_jsonl_line()) {
            Ok(()) => {
                self.records_on_disk += 1;
                Ok(true)
            }
            Err(SpendJournalError::Owner(err)) => Err(err),
            Err(SpendJournalError::Io(_)) => {
                self.persist_failures += 1;
                Ok(false)
            }
        }
    }

    fn append_reported(&mut self, record: JournalRecord) -> Result<(), SpendLedgerOwnerError> {
        self.pending_records.push_back(record);
        if self.pending_records.len() == 1
            && let Some(front) = self.pending_records.front().cloned()
            && self.append_record(&front)?
        {
            self.pending_records.pop_front();
        }
        Ok(())
    }

    pub(crate) fn flush_pending(&mut self) -> Result<bool, SpendLedgerOwnerError> {
        while let Some(front) = self.pending_records.front().cloned() {
            if !self.append_record(&front)? {
                return Ok(false);
            }
            self.pending_records.pop_front();
        }
        Ok(true)
    }

    fn repair_reserve_prefix(&mut self, send: &str) {
        let Some(reserve) = self.nondurable_reserves.remove(send) else {
            return;
        };
        self.pending_records.push_back(reserve);
        if let Some(res) = self.reservations.get(send)
            && res.status == ReservationStatus::Dispatched
        {
            self.pending_records.push_back(JournalRecord::Dispatch {
                send: send.to_owned(),
                at: res.resolved_at,
            });
        }
        self.retained_ordinary.insert(send.to_owned());
    }

    fn apply_record(&mut self, record: JournalRecord) {
        match record {
            JournalRecord::Reserve {
                send,
                targets,
                tokens,
                at,
            } => self.apply_reserve(&send, targets, tokens, at),
            JournalRecord::Dispatch { send, at } => self.apply_dispatch(&send, at),
            JournalRecord::Settle { send, tokens, at } => {
                self.apply_resolve(&send, ReservationStatus::Settled, tokens, at)
            }
            JournalRecord::Lost { send, at } => {
                self.apply_resolve(&send, ReservationStatus::Lost, 0, at)
            }
            JournalRecord::Abandon { send, at } => {
                self.apply_resolve(&send, ReservationStatus::Abandoned, 0, at)
            }
            JournalRecord::Forget { send, .. } => self.apply_forget(&send),
            JournalRecord::Drop { scope, alias, .. } => self.apply_drop(scope, &alias),
            JournalRecord::Checkpoint { scopes, sends, .. } => self.apply_checkpoint(scopes, sends),
        }
    }

    fn apply_reserve(&mut self, send: &str, targets: Vec<ScopeRef>, tokens: u64, at: u64) {
        if self.reservations.contains_key(send) {
            return;
        }
        for r in &targets {
            let state = self.scopes.entry((r.scope, r.alias.clone())).or_default();
            state.reserved = state.reserved.saturating_add(tokens);
            state.last_seen_at = state.last_seen_at.max(at);
        }
        self.reservations.insert(
            send.to_owned(),
            Reservation {
                targets,
                tokens,
                status: ReservationStatus::Open,
                at,
                resolved_at: at,
            },
        );
    }

    fn apply_dispatch(&mut self, send: &str, at: u64) {
        if let Some(res) = self.reservations.get_mut(send)
            && res.status == ReservationStatus::Open
        {
            res.status = ReservationStatus::Dispatched;
            res.resolved_at = at;
        }
    }

    fn apply_resolve(&mut self, send: &str, outcome: ReservationStatus, tokens: u64, at: u64) {
        let Some(res) = self.reservations.get_mut(send) else {
            return;
        };
        if !res.status.is_live() {
            return;
        }
        self.nondurable_reserves.remove(send);
        self.retained_ordinary.remove(send);
        res.status = outcome;
        res.resolved_at = at;
        let reserved_tokens = res.tokens;
        let targets = res.targets.clone();
        for r in &targets {
            let state = self.scopes.entry((r.scope, r.alias.clone())).or_default();
            state.reserved = state.reserved.saturating_sub(reserved_tokens);
            if outcome == ReservationStatus::Lost {
                state.unresolved = state.unresolved.saturating_add(reserved_tokens);
            } else if outcome == ReservationStatus::Settled {
                state.settled = state.settled.saturating_add(tokens);
            }
            state.last_seen_at = state.last_seen_at.max(at);
        }
    }

    pub(crate) fn apply_forget(&mut self, send: &str) {
        if self
            .reservations
            .get(send)
            .is_some_and(|r| !r.status.is_live())
        {
            self.reservations.remove(send);
            self.nondurable_reserves.remove(send);
            self.retained_ordinary.remove(send);
        }
    }

    fn apply_drop(&mut self, scope: SpendScope, alias: &str) {
        let key = (scope, alias.to_owned());
        if self.scopes.get(&key).is_some_and(|s| s.reserved == 0) {
            self.scopes.remove(&key);
        }
    }

    fn apply_checkpoint(
        &mut self,
        scopes: Vec<CheckpointScopeEntry>,
        sends: Vec<CheckpointSendEntry>,
    ) {
        self.scopes.clear();
        self.reservations.clear();
        for entry in scopes {
            self.scopes.insert(
                (entry.scope, entry.alias),
                ScopeState {
                    settled: entry.settled,
                    reserved: 0,
                    unresolved: entry.unresolved,
                    last_seen_at: entry.seen_at,
                },
            );
        }
        for entry in sends {
            if entry.status.is_live() {
                self.apply_reserve(&entry.send, entry.targets, entry.tokens, entry.at);
                if entry.status == ReservationStatus::Dispatched {
                    self.apply_dispatch(&entry.send, entry.resolved_at);
                }
            } else {
                self.reservations.insert(
                    entry.send,
                    Reservation {
                        targets: entry.targets,
                        tokens: entry.tokens,
                        status: entry.status,
                        at: entry.at,
                        resolved_at: entry.resolved_at,
                    },
                );
            }
        }
    }
}
