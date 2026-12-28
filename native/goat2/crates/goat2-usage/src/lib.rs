//! Provider usage as data: the usage and rate limit types, and the parsers that turn a provider's answer
//! into them.
//!
//! This crate is shared 1:1 with OpenCodex. It depends on serde and serde_json only, reads no file, clock,
//! process or network, and references nothing outside its own folder: a caller passes in text, JSON, the
//! current time and a provider instance id of its own type (the `I` of the generic types).
//! Percentages are used percent (0 to 100) and times are RFC 3339 strings.
//!
//! `goat2_contract_schema` is never set for this crate. goat2-contracts sets it when it compiles
//! [usage] a second time to generate TypeScript and JSON Schema from the same definitions.

mod open_enum;
pub(crate) use open_enum::open_enum;

pub mod limits;
pub mod serde_util;
pub mod time;
pub mod usage;
pub mod usage_antigravity;
pub mod usage_grok;

/// Claude Code.
pub mod claude {
    pub mod launch;
    pub mod models;
    pub mod usage;
}

/// Codex.
pub mod codex {
    pub mod usage;
}

/// Muse.
pub mod muse {
    pub mod usage;
}
