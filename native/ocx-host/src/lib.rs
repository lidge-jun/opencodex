#![forbid(unsafe_code)]

#[cfg(all(feature = "engine-replay", feature = "live-server"))]
compile_error!(
    "ocx-host feature 'engine-replay' must be built with --no-default-features --features engine-replay so live network and TLS dependencies are excluded"
);

#[cfg(feature = "live-server")]
pub mod attestation;
#[cfg(feature = "live-server")]
pub mod auth;
#[cfg(feature = "live-server")]
pub mod combo_cooldown;
#[cfg(feature = "live-server")]
pub mod config;
#[cfg(feature = "live-server")]
pub mod dashboard;
#[cfg(feature = "live-server")]
pub mod diagnostics;
#[cfg(feature = "live-server")]
pub mod drain;
#[cfg(feature = "live-server")]
pub mod errors;
#[cfg(feature = "live-server")]
pub mod health;
#[cfg(feature = "live-server")]
pub mod http;
#[cfg(feature = "live-server")]
pub mod listener;
#[cfg(feature = "live-server")]
pub mod management;
#[cfg(feature = "live-server")]
pub mod peer_scope;
#[cfg(feature = "live-server")]
pub mod preflight;
#[cfg(feature = "live-server")]
pub mod relay;
#[cfg(feature = "live-server")]
pub mod relay_settle;
#[cfg(feature = "engine-replay")]
pub mod replay;
#[cfg(feature = "live-server")]
pub mod router;
pub mod secret;
#[cfg(feature = "live-server")]
pub mod security;
pub mod slug_codec;
#[cfg(feature = "live-server")]
pub mod sse_helpers;
#[cfg(feature = "live-server")]
pub mod state;
#[cfg(feature = "live-server")]
pub mod turn;
#[cfg(feature = "live-server")]
pub mod turn_guard;
#[cfg(feature = "live-server")]
pub mod upstream_http;
#[cfg(feature = "live-server")]
pub mod usage_store;

#[cfg(feature = "live-server")]
pub use config::{CliArgs, ComboConfig, ComboTarget, HostConfig, ProviderConfig};
#[cfg(feature = "live-server")]
pub use errors::HostError;
#[cfg(feature = "live-server")]
pub use listener::{RunningServer, start_server};
pub use secret::SecretString;
#[cfg(feature = "live-server")]
pub use state::HostState;
