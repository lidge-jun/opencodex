//! The names that the modules from https://github.com/goat-si/goat import from their own crates.
//!
//! Those modules stay as they are in goat2, so a patch for one applies to the other. Everything they
//! need from here and everything OpenCodex adds lives outside them. For a file of
//! `crates/goat2-engine-codex/src`, a goat2 patch applies with
//! `git apply -p4 --directory=native/ocx-acp/src/engine_codex`, and the same for the other engines.

pub(crate) use crate::engine_api::time as items;

pub(crate) mod util {
    pub use crate::engine_api::time::*;

    #[cfg(test)]
    pub fn uuid() -> String {
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let next = NEXT.fetch_add(1, Ordering::Relaxed);
        format!("{}-{}-{next}", std::process::id(), now_ms())
    }
}

/// `engine_acp/usage_grok.rs` ends with an entry point for goat2's own engine setup. OpenCodex calls
/// the function below it, so the types of that setup have no values here.
pub(crate) mod engine {
    pub enum AcpEngineFactory {}
}

pub(crate) mod probe {
    use std::convert::Infallible;
    use std::path::Path;

    use super::engine::AcpEngineFactory;

    /// `data/` of goat2-engine-claude.
    pub(crate) const MANIFEST: &str =
        include_str!("engine_claude/data/model-manifest.claudeAgent.json");

    /// The private field keeps it from being made or taken apart.
    pub struct Command(Infallible);

    pub struct ProbeConfig {
        pub enabled: bool,
    }

    pub fn effective_command(
        factory: &AcpEngineFactory,
        _config: &ProbeConfig,
        _cwd: &Path,
    ) -> Result<Command, ()> {
        match *factory {}
    }

    pub mod support {
        use std::collections::BTreeMap;
        use std::path::PathBuf;

        use super::Command;

        pub fn command_environments(command: &Command) -> (BTreeMap<String, String>, ()) {
            match command.0 {}
        }

        pub fn safe_process_cwd() -> Option<PathBuf> {
            std::env::current_dir().ok()
        }
    }
}

pub(crate) use crate::claude_models as models;
