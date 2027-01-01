#![forbid(unsafe_code)]

//! Isolated Antigravity CLI ACP (`agy acp`) runtime for OpenCodex, with account usage probes for
//! several providers and a capture-only MCP server.
//!
//! Speaks pure newline-delimited JSON-RPC 2.0 on stdio without external ACP protocol
//! crates or `serde_json/preserve_order`. Delegated turns are admitted by default and a
//! host can restrict the provider to local, interactive turns. In every mode the runtime
//! approves no permission request and disables the CLI's local built-in tools.

pub mod account_pool;
pub mod binary;
mod bounded_file;
pub mod capture_catalog;
pub mod capture_mcp;
#[cfg(test)]
mod claude_launch_parse;
#[cfg(test)]
mod claude_models;
mod codec;
pub mod env;
pub mod grok_sign_in;
mod http;
mod idle;
pub mod launch;
pub mod options;
pub mod policy;
pub mod pool;
pub mod process;
mod program_path;
pub mod prompt_blocks;
pub mod protocol;
mod registry;
pub mod session;
mod session_prep;
pub mod stderr;
mod stderr_markers;
#[cfg(test)]
mod test_http;
mod turn;
mod turn_io;
pub mod types;
pub mod usage_antigravity;
pub mod usage_antigravity_parse;
pub mod usage_claude;
pub mod usage_cli;
pub mod usage_codex;
pub mod usage_grok;
pub mod usage_muse;
pub mod usage_types;
mod usage_wire;

// These retained non-usage compatibility modules are still partial copies from goat2.
#[allow(dead_code)]
mod contracts;
#[allow(dead_code)]
mod engine_acp;
#[allow(dead_code)]
mod engine_api;
#[allow(dead_code)]
mod port_seams;
use port_seams::items;

pub use account_pool::{
    DEFAULT_MAX_FAILOVERS, PoolAccount, PoolRequestError, PoolSelectionDecision,
    PoolSelectionRequest, QuotaTarget, SelectionReason, SelectionStrategy, SkipReason,
    SkippedAccount, fail_over_after_429, select_account,
};
pub use binary::{
    AGY_ACP_MIN_VERSION, ExecutableIdentity, MAX_AGY_VERSION_OUTPUT_LENGTH, VersionProbeResult,
    parse_agy_version, read_executable_identity, version_at_least,
};
pub use capture_catalog::{
    CaptureTool, CatalogError, MAX_CATALOG_BYTES, load_catalog, parse_catalog,
};
pub use capture_mcp::{CaptureServer, MAX_ARGUMENT_BYTES, serve as serve_capture};
pub use env::{
    DENIED_ENV_KEYS, EgressError, ProxyConfig, agy_acp_network_env, agy_acp_probe_env,
    current_host_env,
};
pub use grok_sign_in::{GrokAuthFile, grok_sign_in};
pub use options::{
    AcpConfigOption, AcpSelectValue, ModelPhase, ModelProof, ModelProofError, current_selection,
    effort_labels, find_selector, match_value, parse_config_options, prove_model,
};
pub use policy::{
    AGY_ACP_DELEGATION_ENV, AGY_ACP_INTERACTIVE_ONLY, AGY_ACP_LOCAL_ONLY, InboundTransport,
    PolicyRefusal, PolicySignals, RESTRICT_LOCAL_BUILTINS, RequestPeerSnapshot,
    agy_acp_policy_refusal, classify_request_peer, is_unattended_agy_acp_http_turn,
    local_interactive_acp_refusal, restricted_from_env_value, restricted_from_process_env,
};
pub use pool::{
    AGY_IDLE_RESUME_CLARIFICATION, ChatMessage, IdleReclaimedSessions, PoolLimits, RetiredSessions,
    SessionOwnerKey, SessionPool, is_false_server_restart_notice,
};
pub use process::{
    LaunchSpec, ManagedChild, ReapOptions, StderrFailureReceiver, TurnWorkspace, is_pid_alive,
    is_process_group_alive, resolve_program, spawn_locked,
};
pub use prompt_blocks::{
    AcpPromptBlock, PromptCapabilities, parse_prompt_capabilities, prompt_budget_bytes,
};
pub use protocol::{
    ACP_AUTH_REQUIRED, ACP_METHOD_NOT_FOUND, AcpFailureCode, AcpTerminal, AcpUsage,
    ClassifiedFrame, JsonRpcId, MAX_ACP_LINE_BYTES, MAX_ACP_TOTAL_BYTES, NdjsonLineDecoder,
    TurnEvent, acp_terminal, acp_update_to_events, classify_frame, initialize_frame, map_acp_usage,
    map_acp_usage_update, method_not_found_frame, permission_cancelled_frame, session_cancel_frame,
    session_new_frame, session_prompt_blocks_frame, session_prompt_frame, session_resume_frame,
    set_config_option_frame,
};
pub use session::AcpRuntime;
pub use stderr::{STDERR_LINE_LIMIT, StderrFailureAction, StderrScanner, StderrStats};
pub use types::{
    AGY_ACP_ARGS, AGY_ACP_CANCEL_GRACE, AGY_ACP_IDENTITY_URL, AcpClientConfig, AcpError,
    CleanupStatus, TurnOutcome, TurnRequest, TurnStopReason,
};
pub use usage_antigravity::{
    AGY_USAGE_MIN_VERSION, ANTIGRAVITY_PROVIDER, AntigravityUsageProbe, DEFAULT_USAGE_BUDGET,
};
pub use usage_antigravity_parse::{UsageParseError, classify_usage_failure, parse_usage_output};
pub use usage_claude::{CLAUDE_PROVIDER, ClaudeRateLimits, ClaudeUsageError, ClaudeUsageProbe};
pub use usage_cli::CliProbeSettings;
pub use usage_codex::{CODEX_PROVIDER, CodexRateLimits, CodexUsageProbe};
pub use usage_grok::{GROK_PROVIDER, GrokUsageProbe};
pub use usage_muse::{MUSE_PROVIDER, MuseUsage, MuseUsageProbe, parse_muse_usage};
pub use usage_types::{
    AccountRefusal, ModelFamily, QuotaBucket, QuotaGroup, QuotaSource, QuotaStatus, QuotaWindow,
    UnifiedAccountQuota,
};

#[cfg(test)]
mod claude_parsing_tests {
    use super::claude_launch_parse::valid_auto_compact_window;
    use super::claude_models::{strip_claude_backend_decoration, strip_date_suffix};

    #[test]
    fn compact_windows_require_positive_digits_and_stay_in_range() {
        assert_eq!(valid_auto_compact_window(" 100K "), Some(100_000));
        assert_eq!(valid_auto_compact_window("1m"), Some(1_000_000));
        for invalid in ["99k", "0100k", "1000001", "18446744073709551615M"] {
            assert_eq!(valid_auto_compact_window(invalid), None);
        }
    }

    #[test]
    fn model_decorations_and_date_suffixes_are_independent() {
        let name = strip_claude_backend_decoration("us.anthropic.claude-20260101-v1:0");
        assert_eq!(name, "claude-20260101");
        assert_eq!(strip_date_suffix(&name), "claude");
        assert_eq!(strip_date_suffix("claude-2026010"), "claude-2026010");
        assert_eq!(
            strip_claude_backend_decoration("claude-v2beta"),
            "claude-v2beta"
        );
    }
}
