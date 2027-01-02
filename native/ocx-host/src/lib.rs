#![forbid(unsafe_code)]

pub mod attestation;
pub mod auth;
pub mod combo_cooldown;
pub mod config;
pub mod dashboard;
pub mod diagnostics;
pub mod drain;
pub mod errors;
pub mod health;
pub mod http;
pub mod listener;
pub mod live_state;
pub mod management;
pub mod peer_scope;
pub mod preflight;
pub mod relay;
pub mod relay_settle;
pub mod router;
pub mod secret;
pub mod security;
pub mod slug_codec;
pub mod sse_helpers;
pub mod state;
pub mod turn;
pub mod turn_guard;
pub mod upstream_http;
pub mod usage_store;

pub use config::{CliArgs, ComboConfig, ComboTarget, HostConfig, ProviderConfig};
pub use errors::HostError;
pub use listener::{RunningServer, start_server};
pub use live_state::{
    LiveConfigSnapshot, LiveConfigState, ReloadError, ReloadErrorKind, ReloadOutcome, ReloadStatus,
};
pub use secret::SecretString;
pub use state::HostState;
