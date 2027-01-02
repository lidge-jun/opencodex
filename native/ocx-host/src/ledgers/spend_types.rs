use std::collections::BTreeMap;

use crate::ledgers::spend_journal::SpendScope;

pub const DEFAULT_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;
pub const DEFAULT_MAX_TRACKED_SCOPES: usize = 4_096;
pub const DEFAULT_MAX_TRACKED_SENDS: usize = 16_384;
pub const DEFAULT_COMPACT_AFTER_RECORDS: usize = 8_192;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SpendScopeLimit {
    pub max_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpendReservationPolicy {
    pub pool_aliases: Option<BTreeMap<String, String>>,
    pub canonical_provider_ids: Option<Vec<String>>,
    pub root: SpendScopeLimit,
    pub identity: SpendScopeLimit,
    pub pool: SpendScopeLimit,
    pub retention_ms: u64,
    pub max_tracked_scopes: Option<usize>,
    pub max_tracked_sends: Option<usize>,
    pub compact_after_records: Option<usize>,
}

impl Default for SpendReservationPolicy {
    fn default() -> Self {
        Self {
            pool_aliases: None,
            canonical_provider_ids: None,
            root: SpendScopeLimit::default(),
            identity: SpendScopeLimit::default(),
            pool: SpendScopeLimit::default(),
            retention_ms: DEFAULT_RETENTION_MS,
            max_tracked_scopes: None,
            max_tracked_sends: None,
            compact_after_records: None,
        }
    }
}

impl SpendReservationPolicy {
    pub fn ceilings_configured(&self) -> bool {
        self.root.max_tokens.is_some()
            || self.identity.max_tokens.is_some()
            || self.pool.max_tokens.is_some()
    }

    pub(crate) fn limit_for(&self, scope: SpendScope) -> Option<u64> {
        match scope {
            SpendScope::Root => self.root.max_tokens,
            SpendScope::Identity => self.identity.max_tokens,
            SpendScope::Pool => self.pool.max_tokens,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SpendScopes {
    pub root_id: Option<String>,
    pub identity_id: Option<String>,
    pub pool_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpendUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpendReservationRequest {
    pub send_id: String,
    pub scopes: SpendScopes,
    pub input_tokens: u64,
    pub output_ceiling_tokens: u64,
    pub at: u64,
    pub already_sent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpendDenial {
    PoolHistoryUnresolved,
    SpendLimitExceeded {
        scope: SpendScope,
        scope_id: String,
        limit: u64,
        projected: u64,
        includes_unbound_pool_history: bool,
    },
    DuplicateSendId {
        send_id: String,
    },
    ReserveNotDurable {
        send_id: String,
    },
    JournalCorrupt {
        corrupt_records: usize,
    },
    TrackingCapacityExhausted {
        scope: Option<SpendScope>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpendReservationDecision {
    Reserved {
        send_id: String,
        tokens: u64,
        durable: bool,
    },
    Denied(SpendDenial),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ScopeSpendSnapshot {
    pub settled: u64,
    pub reserved: u64,
    pub unresolved: u64,
    pub exhausted: bool,
}
