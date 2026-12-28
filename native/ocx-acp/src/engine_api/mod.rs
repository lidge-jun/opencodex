//! What the remaining engine modules share.

use crate::contracts::ids::ProviderInstanceId;
use goat2_usage::usage::ProviderUsageSnapshot;

/// Usage-limits side effect of a provider probe.
#[derive(Debug, Clone, PartialEq)]
pub enum ProbeUsageUpdate {
    /// Record a new usage snapshot for this instance.
    Snapshot(ProviderUsageSnapshot<ProviderInstanceId>),
    /// Clear any previously recorded usage for this instance (e.g. signed out or unsupported).
    Clear,
}
