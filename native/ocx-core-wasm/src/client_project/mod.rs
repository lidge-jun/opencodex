//! Pure zero-I/O canonical client projection, skill frontmatter/path validation,
//! and prompt fence helpers (`#![forbid(unsafe_code)]`).

pub mod fence;
pub mod frontmatter;
pub mod mcp;
mod mcp_parse;

use serde::{Deserialize, Serialize};
use std::fmt;

pub use fence::{
    FenceOperation, FenceRequest, FenceResult, PromptFence, apply_prompt_fence, find_prompt_fences,
    remove_prompt_fence, upsert_prompt_fence,
};
pub use frontmatter::{
    SkillEntryKind, SkillFrontmatter, SkillPathEntry, parse_skill_frontmatter,
    validate_relative_path, validate_skill_paths,
};
pub use mcp::{
    CanonicalMcpServer, McpClientId, McpConfigFormat, McpProjection, McpTransport,
    parse_canonical_mcp_server, project_mcp_server,
};
pub use mcp_parse::parse_client_mcp_entry;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectErrorCode {
    InvalidField,
    MissingField,
    UnknownKey,
    MixedTransportKeys,
    UnsupportedTransport,
    UnsupportedField,
    InvalidFrontmatter,
    DuplicateKey,
    InvalidPath,
    SymlinkNotAllowed,
    ReservedName,
    CaseCollision,
    MalformedFence,
    DuplicateFence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectError {
    pub code: ProjectErrorCode,
    pub message: String,
}

impl ProjectError {
    pub fn new(code: ProjectErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn code_str(&self) -> &'static str {
        match self.code {
            ProjectErrorCode::InvalidField => "invalid_field",
            ProjectErrorCode::MissingField => "missing_field",
            ProjectErrorCode::UnknownKey => "unknown_key",
            ProjectErrorCode::MixedTransportKeys => "mixed_transport_keys",
            ProjectErrorCode::UnsupportedTransport => "unsupported_transport",
            ProjectErrorCode::UnsupportedField => "unsupported_field",
            ProjectErrorCode::InvalidFrontmatter => "invalid_frontmatter",
            ProjectErrorCode::DuplicateKey => "duplicate_key",
            ProjectErrorCode::InvalidPath => "invalid_path",
            ProjectErrorCode::SymlinkNotAllowed => "symlink_not_allowed",
            ProjectErrorCode::ReservedName => "reserved_name",
            ProjectErrorCode::CaseCollision => "case_collision",
            ProjectErrorCode::MalformedFence => "malformed_fence",
            ProjectErrorCode::DuplicateFence => "duplicate_fence",
        }
    }
}

impl fmt::Display for ProjectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ProjectError {}
