//! Link-bound routing ownership. Pending claims only cover the exact bytes we planned.
use crate::{
    attach_plan::{Plan, Target},
    codex_settings::{CodexRoutingDocument, CodexRoutingMode, codex_routing_digest},
    journal::remove_optional_file,
    platform::{reject_symlink, sha256_hex, write_private_atomic},
    relay_auth::is_valid_hex64,
    state::ChildPaths,
};
use serde::{Deserialize, Serialize};
use std::fs;
const SCHEMA: &str = "ocx.child.routing/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Claims {
    pub authless_unit: bool,
    pub root_urls: bool,
}
impl Claims {
    pub(crate) fn for_mode(mode: CodexRoutingMode) -> Self {
        Self {
            authless_unit: mode == CodexRoutingMode::Authless,
            root_urls: mode == CodexRoutingMode::Default,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending {
    authless_unit: bool,
    root_urls: bool,
    config_sha256: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Applied {
    digest: String,
    document: CodexRoutingDocument,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Routing {
    schema: String,
    link_id: String,
    applied: Option<Applied>,
    owned: Claims,
    pending: Option<Pending>,
}

pub(crate) fn read(paths: &ChildPaths, link_id: &str) -> Result<Option<Routing>, String> {
    reject_symlink(&paths.routing_file)?;
    let bytes = match fs::read(&paths.routing_file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("failed reading codex-routing.json: {e}")),
    };
    parse(&bytes, link_id).map(Some)
}

pub(crate) fn parse(bytes: &[u8], link_id: &str) -> Result<Routing, String> {
    let invalid = "invalid or unbound codex-routing.json";
    let routing: Routing = serde_json::from_slice(bytes).map_err(|_| invalid)?;
    if routing.schema != SCHEMA
        || routing.link_id != link_id
        || routing.owned.authless_unit == routing.owned.root_urls
        || routing.applied.as_ref().is_some_and(|a| {
            !a.document.valid()
                || a.digest != codex_routing_digest(&a.document)
                || routing.owned != Claims::for_mode(a.document.mode)
        })
        || routing
            .pending
            .as_ref()
            .is_some_and(|p| p.authless_unit == p.root_urls || !is_valid_hex64(&p.config_sha256))
    {
        return Err(invalid.into());
    }
    Ok(routing)
}

pub(crate) fn applied_digest(paths: &ChildPaths, link_id: &str) -> Option<String> {
    let applied = read(paths, link_id).ok()??.applied?;
    let path = paths.codex_config_path();
    reject_symlink(&path).ok()?;
    let config = fs::read_to_string(path).ok()?;
    crate::toml_surgeon::check_selected_mode(&config, applied.document.mode).ok()?;
    Some(applied.digest)
}

pub(crate) fn stale_document(
    paths: &ChildPaths,
    link_id: &str,
) -> Result<Option<CodexRoutingDocument>, String> {
    match read(paths, link_id)? {
        None => Ok(None),
        Some(Routing {
            pending: None,
            applied: Some(applied),
            ..
        }) => Ok(Some(applied.document)),
        _ => Err("routing change pending; the Home is unreachable".into()),
    }
}

// A mismatched pending claim cannot authorize deletion, but still identifies
// remnants that must block publication or surgical detach.
pub(crate) fn authorized(routing: Option<&Routing>, config: &str) -> (Claims, Option<Claims>) {
    let Some(routing) = routing else {
        return (Claims::for_mode(CodexRoutingMode::Default), None);
    };
    let Some(pending) = &routing.pending else {
        return (routing.owned, None);
    };
    let claims = Claims {
        authless_unit: pending.authless_unit,
        root_urls: pending.root_urls,
    };
    if sha256_hex(config.as_bytes()) == pending.config_sha256 {
        (claims, None)
    } else {
        (routing.owned, Some(claims))
    }
}

impl Routing {
    // Preserve evidence for the config actually on disk if another apply
    // replaces pending and crashes before writing its own config.
    fn promote_proven_pending(&mut self, current_sha: Option<&str>) {
        if let Some(pending) = &self.pending
            && Some(pending.config_sha256.as_str()) == current_sha
        {
            self.owned = Claims {
                authless_unit: pending.authless_unit,
                root_urls: pending.root_urls,
            };
            self.applied = None;
        }
    }

    fn write(&self, paths: &ChildPaths) -> Result<(), String> {
        let bytes = serde_json::to_vec(self)
            .map_err(|e| format!("failed serializing codex-routing.json: {e}"))?;
        Plan::record(paths, [(Target::Routing, Some(bytes.as_slice()))])?;
        write_private_atomic(&paths.routing_file, &bytes)
    }
}

// A 404 with no prior routing evidence stays completely sidecar-free. When downgrading,
// retain the old claims until the new default config and state have both landed.
pub(crate) struct RoutingCommit(Option<Routing>);

pub(crate) fn stage(
    paths: &ChildPaths,
    link_id: &str,
    previous: Option<Routing>,
    document: Option<CodexRoutingDocument>,
    current_sha: Option<&str>,
    sha: &str,
) -> Result<RoutingCommit, String> {
    if previous.is_none() && document.is_none() {
        return Ok(RoutingCommit(None));
    }
    let next = Claims::for_mode(
        document
            .as_ref()
            .map_or(CodexRoutingMode::Default, |d| d.mode),
    );
    let applied = document.map(|document| Applied {
        digest: codex_routing_digest(&document),
        document,
    });
    // A replacement attach has its own rollback. Prior evidence authorized
    // preparing the strip but must never become the new link's applied record.
    let mut record = previous
        .filter(|r| r.link_id == link_id)
        .unwrap_or_else(|| Routing {
            schema: SCHEMA.into(),
            link_id: link_id.into(),
            owned: Claims::for_mode(CodexRoutingMode::Default),
            applied: None,
            pending: None,
        });
    record.promote_proven_pending(current_sha);
    record.pending = Some(Pending {
        authless_unit: next.authless_unit,
        root_urls: next.root_urls,
        config_sha256: sha.into(),
    });
    if record.applied.as_ref().map(|a| &a.digest) != applied.as_ref().map(|a| &a.digest) {
        record.applied = None;
    }
    record.write(paths)?;
    record.owned = next;
    record.applied = applied;
    Ok(RoutingCommit(Some(record)))
}

impl RoutingCommit {
    pub(crate) fn commit(self, paths: &ChildPaths) -> Result<(), String> {
        match self.0 {
            None => Ok(()),
            Some(mut record) => {
                let path = paths.codex_config_path();
                reject_symlink(&path)?;
                let config =
                    fs::read(path).map_err(|e| format!("failed reading config.toml: {e}"))?;
                if record
                    .pending
                    .take()
                    .is_none_or(|p| p.config_sha256 != sha256_hex(&config))
                {
                    return Err("config.toml changed before routing commit".into());
                }
                if record.applied.is_none() {
                    Plan::record(paths, [(Target::Routing, None)])?;
                    remove_optional_file(&paths.routing_file)
                } else {
                    record.write(paths)
                }
            }
        }
    }
}
