//! What the engine modules share.

pub mod time;

use crate::contracts::usage::ProviderUsageSnapshot;

/// Usage-limits side effect of a provider probe.
#[derive(Debug, Clone, PartialEq)]
pub enum ProbeUsageUpdate {
    /// Leave any previously recorded usage for this instance untouched.
    Unchanged,
    /// Record a new usage snapshot for this instance.
    Snapshot(ProviderUsageSnapshot),
    /// Clear any previously recorded usage for this instance (e.g. signed out or unsupported).
    Clear,
}
