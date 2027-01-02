use std::collections::HashSet;

use crate::ledgers::spend::{ScopeState, SpendReservationLedger};
use crate::ledgers::spend_journal::{
    CheckpointScopeEntry, CheckpointSendEntry, JournalRecord, ScopeRef, SpendJournal,
    SpendJournalError, SpendScope, validate_pool_alias_owners,
};
use crate::ledgers::spend_owner::SpendLedgerOwnerError;
use crate::ledgers::spend_types::{
    DEFAULT_COMPACT_AFTER_RECORDS, DEFAULT_MAX_TRACKED_SCOPES, DEFAULT_MAX_TRACKED_SENDS,
    SpendDenial,
};

impl<J: SpendJournal> SpendReservationLedger<J> {
    pub fn prune(&mut self, now_ms: u64) -> Result<(), SpendLedgerOwnerError> {
        let _ = self.flush_pending()?;
        let _ = self.evict_sends(now_ms, false)?;
        let _ = self.evict_scopes(now_ms, false)?;
        Ok(())
    }

    pub fn compact_now(&mut self, now_ms: u64) -> Result<bool, SpendLedgerOwnerError> {
        if !self.pending_records.is_empty() {
            return Ok(false);
        }
        let cp = self.checkpoint_record(now_ms);
        match self.journal.rewrite_lines(&[cp.to_jsonl_line()]) {
            Ok(()) => {
                self.records_on_disk = 1;
                Ok(true)
            }
            Err(SpendJournalError::Owner(err)) => Err(err),
            Err(SpendJournalError::Io(_)) => {
                self.persist_failures += 1;
                Ok(false)
            }
        }
    }

    pub(crate) fn pool_state(&self, alias: &str) -> Option<(ScopeState, bool)> {
        let group = self.pool_continuity.resolve(alias);
        let mut total: Option<ScopeState> = None;
        let mut group_last_seen: Option<u64> = None;
        let mut includes_unbound = false;
        for ((scope, member), state) in &self.scopes {
            if *scope != SpendScope::Pool {
                continue;
            }
            let unbound = !self.pool_continuity.known(member);
            if unbound {
                if state.total() == 0 {
                    continue;
                }
                includes_unbound = true;
            } else if self.pool_continuity.resolve(member) != group {
                continue;
            } else {
                group_last_seen = Some(
                    group_last_seen.map_or(state.last_seen_at, |cur| cur.max(state.last_seen_at)),
                );
            }
            let acc = total.get_or_insert_with(ScopeState::default);
            acc.settled = acc.settled.saturating_add(state.settled);
            acc.reserved = acc.reserved.saturating_add(state.reserved);
            acc.unresolved = acc.unresolved.saturating_add(state.unresolved);
            acc.last_seen_at = acc.last_seen_at.max(state.last_seen_at);
        }
        total.map(|mut t| {
            if let Some(seen) = group_last_seen {
                t.last_seen_at = seen;
            }
            (t, includes_unbound)
        })
    }

    pub(crate) fn prepare_pool_continuity(
        &self,
        requested_provider: Option<&str>,
    ) -> Option<SpendDenial> {
        let mut providers: Vec<String> = self
            .policy
            .canonical_provider_ids
            .clone()
            .unwrap_or_default();
        if let Some(req) = requested_provider {
            providers.push(req.to_owned());
        }
        if !self.pool_continuity.valid
            || !validate_pool_alias_owners(
                self.policy.pool_aliases.as_ref(),
                &self.salt,
                &providers,
            )
        {
            return Some(SpendDenial::PoolHistoryUnresolved);
        }
        None
    }

    pub(crate) fn checkpoint_record(&self, at: u64) -> JournalRecord {
        let scopes = self
            .scopes
            .iter()
            .map(|((scope, alias), state)| CheckpointScopeEntry {
                scope: *scope,
                alias: alias.clone(),
                settled: state.settled,
                unresolved: state.unresolved,
                seen_at: state.last_seen_at,
            })
            .collect();
        let sends = self
            .reservations
            .iter()
            .map(|(send, res)| CheckpointSendEntry {
                send: send.clone(),
                status: res.status,
                targets: res.targets.clone(),
                tokens: res.tokens,
                at: res.at,
                resolved_at: res.resolved_at,
            })
            .collect();
        JournalRecord::Checkpoint { at, scopes, sends }
    }

    pub(crate) fn compact_if_needed(&mut self, at: u64) -> Result<(), SpendLedgerOwnerError> {
        let threshold = self
            .policy
            .compact_after_records
            .unwrap_or(DEFAULT_COMPACT_AFTER_RECORDS);
        if self.records_on_disk >= threshold && self.pending_records.is_empty() {
            let _ = self.compact_now(at)?;
        }
        Ok(())
    }

    pub(crate) fn make_room(
        &mut self,
        refs: &[ScopeRef],
        at: u64,
    ) -> Result<Option<SpendDenial>, SpendLedgerOwnerError> {
        let max_sends = self
            .policy
            .max_tracked_sends
            .unwrap_or(DEFAULT_MAX_TRACKED_SENDS);
        let max_scopes = self
            .policy
            .max_tracked_scopes
            .unwrap_or(DEFAULT_MAX_TRACKED_SCOPES);
        let _ = self.evict_sends(at, false)?;
        let _ = self.evict_scopes(at, false)?;
        while self.reservations.len() >= max_sends {
            if self.evict_sends(at, true)? == 0 {
                return Ok(Some(SpendDenial::TrackingCapacityExhausted { scope: None }));
            }
        }
        loop {
            let fresh = refs
                .iter()
                .filter(|r| !self.scopes.contains_key(&(r.scope, r.alias.clone())))
                .count();
            if self.scopes.len() + fresh <= max_scopes {
                return Ok(None);
            }
            if self.evict_scopes(at, true)? == 0 {
                return Ok(Some(SpendDenial::TrackingCapacityExhausted {
                    scope: refs.first().map(|r| r.scope),
                }));
            }
        }
    }

    fn evict_sends(&mut self, at: u64, force: bool) -> Result<usize, SpendLedgerOwnerError> {
        let cutoff = at.saturating_sub(self.policy.retention_ms);
        let mut candidates: Vec<(String, u64)> = self
            .reservations
            .iter()
            .filter(|(_, res)| !res.status.is_live() && (force || res.resolved_at < cutoff))
            .map(|(send, res)| (send.clone(), res.resolved_at))
            .collect();
        if force {
            candidates.sort_by_key(|(_, resolved_at)| *resolved_at);
            candidates.truncate(1);
        }
        let mut removed = 0;
        for (send, _) in candidates {
            if !self.flush_pending()? {
                break;
            }
            if self.append_record(&JournalRecord::Forget {
                send: send.clone(),
                at,
            })? {
                self.apply_forget(&send);
                removed += 1;
            }
        }
        Ok(removed)
    }

    fn evict_scopes(&mut self, at: u64, force: bool) -> Result<usize, SpendLedgerOwnerError> {
        let cutoff = at.saturating_sub(self.policy.retention_ms);
        let mut active_keys: HashSet<(SpendScope, String)> = HashSet::new();
        for res in self.reservations.values() {
            if res.status.is_live() {
                for r in &res.targets {
                    active_keys.insert((r.scope, r.alias.clone()));
                }
            }
        }
        let mut removed = 0;
        let expired_unbound: Vec<String> = self
            .scopes
            .iter()
            .filter(|((scope, alias), state)| {
                *scope == SpendScope::Pool
                    && !self.pool_continuity.known(alias)
                    && state.reserved == 0
                    && !active_keys.contains(&(SpendScope::Pool, alias.clone()))
                    && state.last_seen_at < cutoff
            })
            .map(|((_, alias), _)| alias.clone())
            .collect();
        for alias in expired_unbound {
            if !self.flush_pending()? {
                break;
            }
            if self.append_record(&JournalRecord::Drop {
                scope: SpendScope::Pool,
                alias: alias.clone(),
                at,
            })? {
                self.scopes.remove(&(SpendScope::Pool, alias));
                removed += 1;
            }
        }
        let mut pinned_pool_groups: HashSet<String> = HashSet::new();
        for (scope, alias) in &active_keys {
            if *scope == SpendScope::Pool {
                pinned_pool_groups.insert(self.pool_continuity.resolve(alias));
            }
        }
        let mut candidates: Vec<(SpendScope, String, u64)> = Vec::new();
        for ((scope, alias), state) in &self.scopes {
            if state.reserved > 0 || active_keys.contains(&(*scope, alias.clone())) {
                continue;
            }
            let unbound = *scope == SpendScope::Pool && !self.pool_continuity.known(alias);
            if unbound && state.total() > 0 {
                continue;
            }
            if *scope == SpendScope::Pool
                && !unbound
                && pinned_pool_groups.contains(&self.pool_continuity.resolve(alias))
            {
                continue;
            }
            let effective = if *scope == SpendScope::Pool && !unbound {
                self.pool_state(alias)
                    .map(|(s, _)| s)
                    .unwrap_or_else(|| state.clone())
            } else {
                state.clone()
            };
            if effective.reserved > 0 || self.is_exhausted(*scope, &effective) {
                continue;
            }
            if !force && effective.last_seen_at >= cutoff {
                continue;
            }
            candidates.push((*scope, alias.clone(), state.last_seen_at));
        }
        if force {
            candidates.sort_by_key(|(_, _, seen)| *seen);
            candidates.truncate(1);
        }
        for (scope, alias, _) in candidates {
            if !self.flush_pending()? {
                break;
            }
            if self.append_record(&JournalRecord::Drop {
                scope,
                alias: alias.clone(),
                at,
            })? {
                self.scopes.remove(&(scope, alias));
                removed += 1;
            }
        }
        Ok(removed)
    }
}
