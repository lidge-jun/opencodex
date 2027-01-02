use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ledgers::format_guard::ForwardFormatError;
use crate::ledgers::fs_io::{PrivateIoError, SidecarLockError};
use crate::ledgers::redemptions_legacy::{
    AnthropicOperationRecord, AnthropicResetStatus, CodexAutoRedeemEntry, CodexAutoRedeemState,
    GrokCouponOperationRecord, GrokCouponStatus, LegacyLedgerError,
};

pub const CANONICAL_REDEMPTIONS_VERSION: u64 = 1;

/// P10-41 monotonic progression rank for irreversible paid operations.
/// Completed (`Terminal = 2`) NEVER recedes to `Dispatched (1)` or `Unsent (0)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(u8)]
pub enum RedemptionRank {
    Unsent = 0,
    Dispatched = 1,
    Terminal = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CodexOperationState {
    Pending,
    Ambiguous,
    Confirmed,
    Stopped,
}

impl RedemptionRank {
    pub fn as_u8(self) -> u8 {
        self as u8
    }

    pub fn from_anthropic_status(status: AnthropicResetStatus) -> Self {
        // Anthropic `open` is written before/during an in-flight claim with no separate
        // `attempted` state, so it MUST map to rank 1 (dispatched / outcome unknown).
        match status {
            AnthropicResetStatus::Open => Self::Dispatched,
            AnthropicResetStatus::Settled => Self::Terminal,
        }
    }

    pub fn from_grok_v2_status(status: GrokCouponStatus) -> Self {
        match status {
            GrokCouponStatus::Open => Self::Unsent,
            GrokCouponStatus::Attempted => Self::Dispatched,
            GrokCouponStatus::Settled | GrokCouponStatus::Failed => Self::Terminal,
        }
    }

    pub fn from_codex_auto_redeem_state(state: CodexAutoRedeemState) -> Self {
        match state {
            CodexAutoRedeemState::Dispatched => Self::Dispatched,
            CodexAutoRedeemState::Settled => Self::Terminal,
        }
    }

    pub fn from_codex_operation_state(state: CodexOperationState) -> Self {
        match state {
            CodexOperationState::Pending => Self::Unsent,
            CodexOperationState::Ambiguous => Self::Dispatched,
            CodexOperationState::Confirmed | CodexOperationState::Stopped => Self::Terminal,
        }
    }
}

#[derive(Debug)]
pub enum RedemptionError {
    ForwardFormat(ForwardFormatError),
    Corrupt(String),
    Busy,
    Io(PrivateIoError),
}

impl std::fmt::Display for RedemptionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ForwardFormat(err) => write!(f, "{err}"),
            Self::Corrupt(msg) => write!(f, "{msg}"),
            Self::Busy => f.write_str("redemption ledger lock is busy"),
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for RedemptionError {}

impl From<ForwardFormatError> for RedemptionError {
    fn from(err: ForwardFormatError) -> Self {
        Self::ForwardFormat(err)
    }
}

impl From<LegacyLedgerError> for RedemptionError {
    fn from(err: LegacyLedgerError) -> Self {
        match err {
            LegacyLedgerError::ForwardFormat(e) => Self::ForwardFormat(e),
            LegacyLedgerError::Corrupt(msg) => Self::Corrupt(msg),
            LegacyLedgerError::Io(e) => Self::Io(e),
        }
    }
}

impl From<PrivateIoError> for RedemptionError {
    fn from(err: PrivateIoError) -> Self {
        Self::Io(err)
    }
}

impl From<SidecarLockError> for RedemptionError {
    fn from(err: SidecarLockError) -> Self {
        match err {
            SidecarLockError::Busy => Self::Busy,
            SidecarLockError::Io(e) => Self::Io(e),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnthropicBeginDecision {
    Execute {
        attempt: u64,
    },
    Replay {
        code: String,
        resets_left: Option<i64>,
        settled_at: i64,
        claimed_at: i64,
        cleared: Vec<String>,
    },
    IdentityMismatch,
    InFlight,
    Expired,
    UnresolvedPrior {
        operation_id: String,
    },
    Capacity,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnthropicIdentity {
    pub operation_id: String,
    pub account_id: String,
    pub grant_id: String,
    pub org_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnthropicSettlementResult {
    pub code: String,
    pub resets_left: Option<i64>,
    pub settled_at: i64,
    pub claimed_at: i64,
    pub cleared: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GrokOpenDecision {
    Execute {
        operation_id: String,
        account_id: String,
        token_id: Option<String>,
    },
    Replay {
        operation_id: String,
        account_id: String,
        token_id: Option<String>,
        token_validity_end: Option<i64>,
        attempted_at: Option<i64>,
        code: Option<String>,
        settled_at: i64,
        status: GrokCouponStatus,
        terminal: bool,
    },
    IdentityMismatch,
    TokenMismatch,
    Capacity,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrokSettlementInput<'a> {
    pub operation_id: &'a str,
    pub account_id: &'a str,
    pub token_id: Option<&'a str>,
    pub expected_status: GrokCouponStatus,
    pub final_status: GrokCouponStatus,
    pub code: &'a str,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CodexAutoRedeemReserveResult {
    Execute(CodexAutoRedeemEntry),
    AlreadySettled(CodexAutoRedeemEntry),
    ConflictNamedVsUnnamed(CodexAutoRedeemEntry),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalRedemptionsDoc {
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_reader: Option<u64>,
    #[serde(default)]
    pub codex_auto_redeem: BTreeMap<String, CodexAutoRedeemEntry>,
    #[serde(default)]
    pub anthropic: BTreeMap<String, BTreeMap<String, AnthropicOperationRecord>>,
    #[serde(default)]
    pub grok: BTreeMap<String, GrokCouponOperationRecord>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl Default for CanonicalRedemptionsDoc {
    fn default() -> Self {
        Self {
            version: CANONICAL_REDEMPTIONS_VERSION,
            min_reader: None,
            codex_auto_redeem: BTreeMap::new(),
            anthropic: BTreeMap::new(),
            grok: BTreeMap::new(),
            extra: BTreeMap::new(),
        }
    }
}

pub fn merge_codex_auto_redeem_entry(
    left: &CodexAutoRedeemEntry,
    right: &CodexAutoRedeemEntry,
) -> CodexAutoRedeemEntry {
    let lr = RedemptionRank::from_codex_auto_redeem_state(left.state);
    let rr = RedemptionRank::from_codex_auto_redeem_state(right.state);
    let (primary, secondary) = if rr > lr {
        (right, left)
    } else if lr > rr {
        (left, right)
    } else if right.updated_at > left.updated_at {
        (right, left)
    } else {
        (left, right)
    };
    let mut merged = primary.clone();
    if merged.credit_id.is_none() {
        merged.credit_id = secondary.credit_id.clone();
    }
    for (k, v) in &secondary.extra {
        merged.extra.entry(k.clone()).or_insert_with(|| v.clone());
    }
    merged
}

pub fn merge_anthropic_record(
    left: &AnthropicOperationRecord,
    right: &AnthropicOperationRecord,
) -> AnthropicOperationRecord {
    let lr = RedemptionRank::from_anthropic_status(left.status);
    let rr = RedemptionRank::from_anthropic_status(right.status);
    let (primary, secondary) = if rr > lr {
        (right, left)
    } else if lr > rr {
        (left, right)
    } else if lr == RedemptionRank::Terminal {
        if right.updated_at < left.updated_at {
            (right, left)
        } else {
            (left, right)
        }
    } else if right.attempts > left.attempts
        || (right.attempts == left.attempts && right.updated_at > left.updated_at)
    {
        (right, left)
    } else {
        (left, right)
    };
    let mut merged = primary.clone();
    merged.created_at = left.created_at.min(right.created_at);
    merged.attempts = left.attempts.max(right.attempts);
    if merged.status == AnthropicResetStatus::Open {
        merged.lease_until = left.lease_until.max(right.lease_until);
        merged.updated_at = left.updated_at.max(right.updated_at);
    }
    for (k, v) in &secondary.extra {
        merged.extra.entry(k.clone()).or_insert_with(|| v.clone());
    }
    merged
}

pub fn merge_grok_record(
    left: &GrokCouponOperationRecord,
    right: &GrokCouponOperationRecord,
) -> GrokCouponOperationRecord {
    let lr = RedemptionRank::from_grok_v2_status(left.status);
    let rr = RedemptionRank::from_grok_v2_status(right.status);
    let (primary, secondary) = if rr > lr {
        (right, left)
    } else if lr > rr {
        (left, right)
    } else if lr == RedemptionRank::Terminal {
        let left_settled = left.status == GrokCouponStatus::Settled;
        let right_settled = right.status == GrokCouponStatus::Settled;
        if right_settled && !left_settled {
            (right, left)
        } else if left_settled && !right_settled {
            (left, right)
        } else if right.updated_at < left.updated_at {
            (right, left)
        } else {
            (left, right)
        }
    } else if right.updated_at > left.updated_at {
        (right, left)
    } else {
        (left, right)
    };
    let mut merged = primary.clone();
    merged.created_at = left.created_at.min(right.created_at);
    if merged.token_id.is_none() {
        merged.token_id = secondary.token_id.clone();
    }
    if merged.token_validity_end.is_none() {
        merged.token_validity_end = secondary.token_validity_end;
    }
    for (k, v) in &secondary.extra {
        merged.extra.entry(k.clone()).or_insert_with(|| v.clone());
    }
    merged
}
