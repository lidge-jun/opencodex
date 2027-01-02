//! Original-format-preserving surgical client configuration patchers.
//!
//! Pure, zero-I/O, `#![forbid(unsafe_code)]` implementations for JSON/JSONC/JSON5,
//! TOML (root keys, section keys, and `[table]` blocks), and `.env` documents.
//! Every patcher preserves comments, sibling key order, indentation, quoting,
//! byte-order marks, and line endings, and fails closed without corruption on
//! ambiguous or malformed input.

pub mod dotenv;
pub mod jsonc;
mod jsonc_scan;
pub mod toml;
mod toml_lex;
mod toml_validate;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;

pub use dotenv::{
    DotenvPatchRequest, DotenvUpsert, parse_dotenv, patch_dotenv, patch_dotenv_request,
};
pub use jsonc::{JsonPatchRequest, JsonUpsert, patch_jsonc, patch_jsonc_request};
pub use toml::{
    TomlKeyPath, TomlKeyUpsert, TomlPatchRequest, TomlTableUpsert, patch_toml, patch_toml_request,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchErrorCode {
    InvalidSyntax,
    UnsupportedLayout,
    DuplicateKey,
    CommentConflict,
    InvalidKey,
    InvalidValue,
    NestingLimitExceeded,
    NonObjectRoot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchError {
    pub code: PatchErrorCode,
    pub message: String,
}

impl PatchError {
    pub fn new(code: PatchErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn code_str(&self) -> &'static str {
        match self.code {
            PatchErrorCode::InvalidSyntax => "invalid_syntax",
            PatchErrorCode::UnsupportedLayout => "unsupported_layout",
            PatchErrorCode::DuplicateKey => "duplicate_key",
            PatchErrorCode::CommentConflict => "comment_conflict",
            PatchErrorCode::InvalidKey => "invalid_key",
            PatchErrorCode::InvalidValue => "invalid_value",
            PatchErrorCode::NestingLimitExceeded => "nesting_limit_exceeded",
            PatchErrorCode::NonObjectRoot => "non_object_root",
        }
    }
}

impl fmt::Display for PatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PatchError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchResult {
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retained: Vec<Vec<String>>,
}

pub fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub fn missing_line_end_fingerprint(text: &str) -> Option<String> {
    if text.is_empty() || text.ends_with('\n') {
        None
    } else {
        Some(sha256_hex(text))
    }
}
