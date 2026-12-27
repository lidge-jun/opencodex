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

/// Two functions of `models.rs` in goat2-engine-claude, unchanged.
pub(crate) mod models {
    /// Strip cloud backend decoration from a wire model id so Bedrock and Vertex ids match
    /// canonical first-party catalog slugs (v1 `stripClaudeBackendDecoration`,
    /// `ClaudeModelCatalog.ts:181-186`):
    /// - Bedrock region/vendor prefix: `^(?:[a-z-]+\.)?anthropic\.`
    /// - Bedrock version suffix: `-v\d+(?::\d+)?$`
    /// - Vertex date/version suffix: `@[^@]*$`
    pub fn strip_claude_backend_decoration(wire_model: &str) -> String {
        let mut s = wire_model;

        // 1. Optional `[a-z-]+\.` prefix followed by `anthropic.`
        if let Some(rest) = s.strip_prefix("anthropic.") {
            s = rest;
        } else if let Some((prefix, rest)) = s.split_once(".anthropic.")
            && !prefix.is_empty()
            && prefix.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
        {
            s = rest;
        }

        // 2. Trailing `-v\d+(?::\d+)?$`
        if let Some((head, version)) = s.rsplit_once("-v") {
            let valid_version = match version.split_once(':') {
                Some((major, minor)) => {
                    !major.is_empty()
                        && !minor.is_empty()
                        && major.bytes().all(|b| b.is_ascii_digit())
                        && minor.bytes().all(|b| b.is_ascii_digit())
                }
                None => !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()),
            };
            if valid_version {
                s = head;
            }
        }

        // 3. Trailing `@[^@]*$`
        if let Some((head, _)) = s.rsplit_once('@') {
            s = head;
        }

        s.to_owned()
    }

    /// Strip a trailing `-YYYYMMDD` date suffix (8 ASCII digits).
    pub(crate) fn strip_date_suffix(value: &str) -> &str {
        if let Some((head, tail)) = value.rsplit_once('-')
            && tail.len() == 8
            && tail.bytes().all(|b| b.is_ascii_digit())
        {
            return head;
        }
        value
    }
}

/// One function of `launch/parse.rs` in goat2-engine-claude, unchanged.
pub(crate) mod launch_parse {
    /// Base-10 integer (optionally with a `k`/`K` or `m`/`M` multiplier suffix) in
    /// `100_000..=1_000_000` with no sign or leading zeros.
    pub(crate) fn valid_auto_compact_window(raw: &str) -> Option<u64> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('0') {
            return None;
        }
        let (digits, mult) = match trimmed.as_bytes().last().copied() {
            Some(b'k' | b'K') => (&trimmed[..trimmed.len() - 1], 1_000u64),
            Some(b'm' | b'M') => (&trimmed[..trimmed.len() - 1], 1_000_000u64),
            _ => (trimmed, 1u64),
        };
        if digits.is_empty()
            || digits.starts_with('0')
            || !digits.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        digits
            .parse::<u64>()
            .ok()
            .and_then(|n| n.checked_mul(mult))
            .filter(|n| (100_000..=1_000_000).contains(n))
    }
}
