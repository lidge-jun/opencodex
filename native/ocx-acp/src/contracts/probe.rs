// The types of https://github.com/goat-si/goat, MIT license, commit 9f94716d7c13f57d13e60858cac709c9449e944a,
// crates/goat2-contracts/src/probe.rs, that the engine modules use.
// Left out: every other type, and the attributes that generate TypeScript and JSON schemas.
// The whole file replaces this one once goat2 has a small usage crate. Do not edit it here.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServerProviderState {
    Ready,
    Warning,
    Error,
    Disabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServerProviderAuthStatus {
    Authenticated,
    Unauthenticated,
    Unknown,
}

pub struct ServerProviderAuth {
    pub status: ServerProviderAuthStatus,
}

pub struct ProviderProbeResult {
    pub installed: bool,
    pub status: ServerProviderState,
    pub auth: ServerProviderAuth,
}
