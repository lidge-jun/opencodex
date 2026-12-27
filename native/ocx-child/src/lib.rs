#![deny(unsafe_op_in_unsafe_fn)]

pub mod acp_fallback;
mod acp_fallback_wire;
pub mod acp_quota;
mod attach_plan;
pub mod build_identity;
pub mod cli;
pub mod codex_home;
mod codex_routing;
pub mod codex_settings;
mod config {
    #[expect(
        clippy::disallowed_methods,
        reason = "Child CLI, ACP settings and lifecycle test hooks share Unicode environment semantics"
    )]
    pub(crate) fn var(name: &str) -> Result<String, std::env::VarError> {
        std::env::var(name)
    }
}

pub mod daemon;
mod detach_receipt;
pub mod directory_identity;
pub mod http_wire;
pub mod injected_ledger;
pub mod journal;
pub mod journal_record;
pub mod link_ws;
pub mod link_ws_advert;
pub mod link_ws_frame;
pub mod parity;
pub mod persisted;
pub mod platform;
pub mod relay;
pub mod relay_auth;
mod relay_exchange;
pub mod replant;
mod replant_transaction;
pub mod routes;
pub mod state;
pub mod test_hooks;
pub mod toml_surgeon;

/// OpenCodex wire/CLI protocol version reported by `ocx-child --version` and peer headers.
/// Kept >= 2.93.0 so Home enrollment (`>= 2.66.0`) and `ocx sync` fan-out (`>= 2.93.0`) accept it,
/// while decoupled from the crate's own `0.1.0` Cargo version.
pub const OCX_PROTOCOL_COMPAT_VERSION: &str = "2.98.0";
pub const DEFAULT_LISTEN_PORT: u16 = 10100;
