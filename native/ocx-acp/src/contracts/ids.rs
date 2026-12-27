// The types of https://github.com/goat-si/goat, MIT license, commit 9f94716d7c13f57d13e60858cac709c9449e944a,
// crates/goat2-contracts/src/ids.rs, that the engine modules use.
// Left out: every other type, and the attributes that generate TypeScript and JSON schemas.
// The whole file replaces this one once goat2 has a small usage crate. Do not edit it here.

use serde::{Deserialize, Serialize};

/// Names one configured provider account.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ProviderInstanceId(String);

impl ProviderInstanceId {
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}
