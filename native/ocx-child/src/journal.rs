use crate::codex_routing;
use crate::platform::{directory_identity, reject_symlink, sha256_hex};
use crate::state::{CATALOG_FILENAME, ChildPaths};
use crate::state::{StateReadOutcome, read_child_state};
use crate::toml_surgeon::StripPolicy;
use crate::toml_surgeon::surgical_detach_config;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

pub use crate::journal_record::{
    CHILD_JOURNAL_SCHEMA, ChildJournalV1, read_journal, write_journal,
};

mod apply;
mod detach;
pub(crate) use apply::{PreparedApply, prepare_attach_or_sync};
pub use apply::{apply_attach_or_sync, apply_attach_or_sync_with_fault};
pub use detach::{offline_detach, offline_detach_deferred, remove_optional_file};

/// Deterministic fault-injection points for write-ahead crash-recovery tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JournalWriteFault {
    AfterJournalWrite,
    AfterCatalogWrite,
    AfterCacheWrite,
    AfterConfigWrite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DetachOutcome {
    ExactRestore,
    SurgicalRestore,
    NotAttached,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DetachError {
    Conflict(String),
    Io(String),
}

fn validate_journal_paths(paths: &ChildPaths, journal: &ChildJournalV1) -> Result<(), String> {
    let current_ocx = fs::canonicalize(&paths.opencodex_home)
        .map_err(|e| format!("cannot resolve current OpenCodex home: {e}"))?;
    let current_codex = fs::canonicalize(&paths.codex_home)
        .map_err(|e| format!("cannot resolve current Codex home: {e}"))?;
    let catalog = Path::new(&journal.catalog_path);
    let expected_ocx_identity = journal
        .opencodex_home_identity
        .as_ref()
        .ok_or("child journal lacks OpenCodex directory identity")?;
    let expected_codex_identity = journal
        .codex_home_identity
        .as_ref()
        .ok_or("child journal lacks Codex directory identity")?;
    if current_ocx != Path::new(&journal.opencodex_home)
        || current_codex != Path::new(&journal.codex_home)
        || catalog != current_codex.join(CATALOG_FILENAME)
        || &directory_identity(&current_ocx)? != expected_ocx_identity
        || &directory_identity(&current_codex)? != expected_codex_identity
    {
        return Err("child journal belongs to a different home or catalog path".to_owned());
    }
    Ok(())
}

/// Verify an existing journal before any lifecycle operation changes state or stops a daemon.
pub fn validate_existing_journal_paths(paths: &ChildPaths) -> Result<bool, String> {
    match read_journal(&paths.journal_file)? {
        Some(journal) => {
            validate_journal_paths(paths, &journal)?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// Fail-closed check ensuring full `ocx` does not own `$OPENCODEX_HOME` or `$CODEX_HOME`.
pub fn assert_no_full_ocx_conflict(paths: &ChildPaths) -> Result<(), String> {
    for name in [
        "runtime-port.json",
        "ocx.pid",
        "service-api-token",
        "client-connect-pending",
    ] {
        let candidate = paths.opencodex_home.join(name);
        if candidate.exists() {
            return Err(format!(
                "attach refused: full OpenCodex runtime state exists at {}",
                candidate.display()
            ));
        }
    }
    let cfg_json = paths.opencodex_home.join("config.json");
    if let Ok(raw) = fs::read(&cfg_json) {
        let non_empty = serde_json::from_slice::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .is_some_and(|obj| !obj.is_empty());
        if non_empty {
            return Err(format!(
                "attach refused: full OpenCodex config.json exists at {}",
                cfg_json.display()
            ));
        }
    }
    for jname in ["opencodex-journal.json", ".opencodex-journal.json"] {
        let jpath = paths.codex_home.join(jname);
        if jpath.exists() {
            return Err(format!(
                "attach refused: full OpenCodex Codex journal exists at {}",
                jpath.display()
            ));
        }
    }
    Ok(())
}

pub fn validate_catalog_json(bytes: &[u8]) -> Result<Vec<serde_json::Value>, String> {
    if bytes.len() > 4 * 1024 * 1024 {
        return Err("downloaded catalog exceeds 4 MiB safety bound".to_owned());
    }
    let val: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|e| format!("invalid catalog JSON: {e}"))?;
    let models = val
        .get("models")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "catalog JSON missing models array".to_owned())?;
    if models.len() > 2000 {
        return Err("catalog models array exceeds 2000 entries".to_owned());
    }
    let mut seen = HashSet::with_capacity(models.len());
    for item in models {
        let slug = item
            .get("slug")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.trim().is_empty() && s.bytes().all(|b| (0x21..=0x7e).contains(&b)))
            .ok_or_else(|| "catalog contains missing or invalid model slug".to_owned())?;
        if !seen.insert(slug.to_owned()) {
            return Err(format!("catalog contains duplicate slug: {slug}"));
        }
    }
    Ok(models.clone())
}

fn render_codex_models_cache(
    existing_bytes: Option<&[u8]>,
    catalog_models: &[serde_json::Value],
    retain_unmarked: bool,
) -> Result<(Option<Vec<u8>>, String), String> {
    let catalog_slugs: HashSet<&str> = catalog_models
        .iter()
        .filter_map(|m| m.get("slug").and_then(serde_json::Value::as_str))
        .collect();
    let mut observed_native = Vec::new();
    if let Some(raw) = existing_bytes
        && let Ok(val) = serde_json::from_slice::<serde_json::Value>(raw)
        && let Some(arr) = val.get("models").and_then(serde_json::Value::as_array)
    {
        for entry in arr {
            let is_obs = entry
                .get("opencodex_account_observed_native")
                .and_then(serde_json::Value::as_bool)
                == Some(true);
            let slug = entry
                .get("slug")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if retain_unmarked && slug.is_empty() {
                return Err(
                    "client_models_cache_conflict: local model is missing a slug".to_owned(),
                );
            }
            if (is_obs || retain_unmarked) && !slug.is_empty() && !catalog_slugs.contains(slug) {
                observed_native.push(entry.clone());
            }
        }
    }
    let mut combined = Vec::with_capacity(catalog_models.len() + observed_native.len());
    combined.extend_from_slice(catalog_models);
    combined.extend(observed_native);
    let wrapper = serde_json::json!({
        "fetched_at": "2000-01-01T00:00:00Z",
        "client_version": "0.0.0",
        "models": combined,
    });
    let mut rendered = serde_json::to_vec_pretty(&wrapper)
        .map_err(|e| format!("failed serializing models_cache.json: {e}"))?;
    rendered.push(b'\n');
    let digest = sha256_hex(&rendered);
    let to_write = (existing_bytes != Some(rendered.as_slice())).then_some(rendered);
    Ok((to_write, digest))
}

fn bound_port(paths: &ChildPaths, link_id: &str) -> Option<u16> {
    match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) if st.link_id == link_id && st.listen_port != 0 => {
            Some(st.listen_port)
        }
        _ => None,
    }
}

fn exact_config(journal: &ChildJournalV1, sha: &str) -> bool {
    journal.untouched_by_external_writer
        && (sha == journal.latest_injected_config_sha256
            || Some(sha) == journal.pre_attach_config_sha256.as_deref()
            || Some(sha) == journal.previous_injected_config_sha256.as_deref())
}

fn prepare_strip(
    paths: &ChildPaths,
    journal: &ChildJournalV1,
    text: &str,
) -> Result<Option<String>, String> {
    let routing = codex_routing::read(paths, &journal.link_id)?;
    let policy =
        StripPolicy::for_routing(routing.as_ref(), text, bound_port(paths, &journal.link_id));
    surgical_detach_config(
        text,
        &journal.ledger,
        Path::new(&journal.catalog_path),
        policy,
    )
}

/// Refuse ambiguous ownership before setting disconnect pending or stopping the relay.
/// The actual restore checks again in case an editor changed the file.
pub(crate) fn preflight_detach(paths: &ChildPaths) -> Result<(), String> {
    let Some(journal) = read_journal(&paths.journal_file)? else {
        return Ok(());
    };
    validate_journal_paths(paths, &journal)?;
    let path = paths.codex_config_path();
    reject_symlink(&path)?;
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("failed reading config.toml: {e}")),
    };
    if !exact_config(&journal, &sha256_hex(&bytes)) {
        let text = std::str::from_utf8(&bytes).map_err(|_| "config.toml is not UTF-8")?;
        prepare_strip(paths, &journal, text)?;
    }
    Ok(())
}

/// Catalog backup naming the slugs of both the new catalog and the last one the Child injected,
/// or `None` when there is no previous backup to merge.
fn interim_catalog_backup(
    backup_path: &Path,
    catalog_models: &[serde_json::Value],
) -> Result<Option<Vec<u8>>, String> {
    reject_symlink(backup_path)?;
    let previous = match fs::read(backup_path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("failed reading catalog backup: {e}")),
    };
    let previous: serde_json::Value = serde_json::from_slice(&previous).map_err(|e| {
        format!("client_models_cache_reconcile_failed: invalid catalog backup JSON: {e}")
    })?;
    let previous_models = previous
        .get("models")
        .and_then(serde_json::Value::as_array)
        .ok_or("client_models_cache_reconcile_failed: catalog backup missing models array")?;
    let new_slugs: HashSet<&str> = catalog_models
        .iter()
        .filter_map(|m| m.get("slug").and_then(serde_json::Value::as_str))
        .collect();
    let mut merged = catalog_models.to_vec();
    merged.extend(
        previous_models
            .iter()
            .filter(|m| {
                m.get("slug")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|slug| !new_slugs.contains(slug))
            })
            .cloned(),
    );
    serde_json::to_vec(&serde_json::json!({ "models": merged }))
        .map(Some)
        .map_err(|e| format!("failed serializing catalog backup: {e}"))
}

/// Rebuilds the pre-attach view of a `models_cache.json` that changed externally while attached.
///
/// Every slug of the last catalog the Child injected is Child-owned while attached, whatever its
/// current content: Codex rewrites the cache and may re-serialize those entries. Such an entry is
/// replaced by its pre-attach version, or dropped when the pre-attach cache did not have the slug.
/// Entries with any other slug were added outside the Child and are kept as they are.
fn reconcile_modified_models_cache(
    cur_cache_bytes: &[u8],
    prior_cache_bytes: Option<&[u8]>,
    last_child_catalog_path: &Path,
) -> Result<Vec<u8>, String> {
    let mut cur_val: serde_json::Value = serde_json::from_slice(cur_cache_bytes).map_err(|e| {
        format!("client_models_cache_reconcile_failed: invalid models_cache.json: {e}")
    })?;
    let cur_models = cur_val
        .get("models")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .ok_or_else(|| {
            "client_models_cache_reconcile_failed: models_cache.json missing models array"
                .to_owned()
        })?;
    let backup_bytes = fs::read(last_child_catalog_path).map_err(|e| {
        format!("client_models_cache_reconcile_failed: missing catalog backup: {e}")
    })?;
    let backup_val: serde_json::Value = serde_json::from_slice(&backup_bytes).map_err(|e| {
        format!("client_models_cache_reconcile_failed: invalid catalog backup JSON: {e}")
    })?;
    let backup_models = backup_val
        .get("models")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| {
            "client_models_cache_reconcile_failed: catalog backup missing models array".to_owned()
        })?;
    let child_slugs: HashSet<&str> = backup_models
        .iter()
        .filter_map(|m| m.get("slug").and_then(serde_json::Value::as_str))
        .collect();
    let prior_by_slug: HashMap<String, serde_json::Value> = match prior_cache_bytes {
        Some(raw) => {
            let pv: serde_json::Value = serde_json::from_slice(raw).map_err(|e| {
                format!(
                    "client_models_cache_reconcile_failed: invalid prior models_cache snapshot: {e}"
                )
            })?;
            pv.get("models")
                .and_then(serde_json::Value::as_array)
                .ok_or_else(|| {
                    "client_models_cache_reconcile_failed: prior models_cache missing models array"
                        .to_owned()
                })?
                .iter()
                .filter_map(|m| {
                    m.get("slug")
                        .and_then(serde_json::Value::as_str)
                        .map(|s| (s.to_owned(), m.clone()))
                })
                .collect()
        }
        None => HashMap::new(),
    };
    let kept: Vec<serde_json::Value> = cur_models
        .into_iter()
        .filter_map(|entry| {
            let slug = entry
                .get("slug")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if child_slugs.contains(slug) {
                prior_by_slug.get(slug).cloned()
            } else {
                Some(entry)
            }
        })
        .collect();
    if let Some(obj) = cur_val.as_object_mut() {
        obj.insert("models".to_owned(), serde_json::Value::Array(kept));
    }
    let mut out = serde_json::to_vec_pretty(&cur_val)
        .map_err(|e| format!("client_models_cache_reconcile_failed: {e}"))?;
    out.push(b'\n');
    Ok(out)
}
