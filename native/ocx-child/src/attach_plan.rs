//! Write-ahead evidence for attach rollback. Keep the strict v1 rollback
//! snapshot readable by older children. A planned deletion differs from an
//! unplanned target, and a file can have several intermediate publications.
use crate::{
    cli::rollback_pending,
    platform::{reject_symlink, sha256_hex, write_private_atomic},
    state::ChildPaths,
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, io, path::PathBuf};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Target {
    Config,
    Catalog,
    Cache,
    Backup,
    Journal,
    Routing,
    State,
    Key,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Plan {
    prior_routing_sha256: Option<String>,
    writes: BTreeMap<Target, Vec<Option<String>>>,
}

impl Plan {
    pub(crate) fn path(paths: &ChildPaths) -> PathBuf {
        paths.child_dir.join("attach-rollback-plan.json")
    }

    pub(crate) fn prepare(paths: &ChildPaths, routing: Option<&[u8]>) -> Result<(), String> {
        Self {
            prior_routing_sha256: routing.map(sha256_hex),
            writes: BTreeMap::new(),
        }
        .save(paths)
    }

    fn save(&self, paths: &ChildPaths) -> Result<(), String> {
        let path = Self::path(paths);
        reject_symlink(&path)?;
        let bytes =
            serde_json::to_vec(self).map_err(|e| format!("cannot encode rollback plan: {e}"))?;
        write_private_atomic(&path, &bytes)
    }

    pub(crate) fn load(paths: &ChildPaths) -> Result<Option<Self>, String> {
        let path = Self::path(paths);
        reject_symlink(&path)?;
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| "invalid attach rollback plan".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("cannot read rollback plan: {e}")),
        }
    }

    pub(crate) fn record<'a>(
        paths: &ChildPaths,
        writes: impl IntoIterator<Item = (Target, Option<&'a [u8]>)>,
    ) -> Result<(), String> {
        if !rollback_pending(paths)? {
            return Ok(());
        }
        let mut plan = Self::load(paths)?.ok_or("missing attach rollback plan")?;
        for (target, bytes) in writes {
            plan.writes
                .entry(target)
                .or_default()
                .push(bytes.map(sha256_hex));
        }
        plan.save(paths)
    }

    pub(crate) fn check_companion(&self, routing: Option<&[u8]>) -> Result<(), String> {
        if self.prior_routing_sha256 != routing.map(sha256_hex) {
            return Err("routing rollback companion changed".into());
        }
        Ok(())
    }

    pub(crate) fn permits(&self, target: Target, bytes: Option<&[u8]>) -> bool {
        self.writes
            .get(&target)
            .is_some_and(|hashes| hashes.contains(&bytes.map(sha256_hex)))
    }
}
