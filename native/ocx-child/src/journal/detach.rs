use super::{
    DetachError, DetachOutcome, exact_config, prepare_strip, read_journal,
    reconcile_modified_models_cache, validate_journal_paths, write_journal,
};
use crate::codex_home::{CodexHomeGuard, RestoreStepError};
use crate::platform::{reject_symlink, sha256_hex, write_regular_atomic};
use crate::state::CATALOG_FILENAME;
use crate::toml_surgeon::{CatalogPathMatch, config_catalog_reference};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use std::fs;
use std::path::Path;

/// Performs 100% offline two-tier restoration of `config.toml`, `opencodex-catalog.json`, and `models_cache.json`.
pub fn offline_detach(
    guard: &CodexHomeGuard,
    keep_catalog: bool,
) -> Result<DetachOutcome, DetachError> {
    offline_detach_inner(guard, keep_catalog, false)
}

/// Restore client files while retaining recovery records until lifecycle cleanup succeeds.
pub fn offline_detach_deferred(
    guard: &CodexHomeGuard,
    keep_catalog: bool,
) -> Result<DetachOutcome, DetachError> {
    offline_detach_inner(guard, keep_catalog, true)
}

pub fn remove_optional_file(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => {
            #[cfg(unix)]
            {
                let parent = path.parent().ok_or("removed file has no parent")?;
                crate::platform::sync_parent_directory(parent)?;
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("file");
            Err(format!("failed removing {name}: {e}"))
        }
    }
}

fn offline_detach_inner(
    guard: &CodexHomeGuard,
    keep_catalog: bool,
    defer_cleanup: bool,
) -> Result<DetachOutcome, DetachError> {
    let paths = guard.paths();
    let Some(mut journal) = read_journal(&paths.journal_file).map_err(DetachError::Io)? else {
        return Ok(DetachOutcome::NotAttached);
    };
    validate_journal_paths(paths, &journal).map_err(DetachError::Conflict)?;
    let config_path = paths.codex_config_path();
    let catalog_path = Path::new(&journal.catalog_path);
    let cache_path = paths.codex_models_cache_path();
    reject_symlink(&config_path).map_err(DetachError::Io)?;
    reject_symlink(catalog_path).map_err(DetachError::Io)?;
    reject_symlink(&cache_path).map_err(DetachError::Io)?;

    let prior_catalog =
        if !keep_catalog && journal.pre_attach_catalog_existed {
            let encoded = journal
                .pre_attach_catalog_bytes_b64
                .as_ref()
                .ok_or_else(|| {
                    DetachError::Conflict("missing pre-attach catalog snapshot".to_owned())
                })?;
            Some(BASE64.decode(encoded).map_err(|e| {
                DetachError::Conflict(format!("bad pre-attach catalog snapshot: {e}"))
            })?)
        } else {
            None
        };

    if !keep_catalog && catalog_path.exists() {
        let cat_bytes = fs::read(catalog_path)
            .map_err(|e| DetachError::Io(format!("failed reading catalog: {e}")))?;
        let cur_cat_sha = sha256_hex(&cat_bytes);
        let matches_known_injected = cur_cat_sha == journal.latest_catalog_sha256
            || Some(cur_cat_sha.as_str()) == journal.previous_catalog_sha256.as_deref();
        if !matches_known_injected {
            let matches_prior = prior_catalog
                .as_ref()
                .is_some_and(|prior| *prior == cat_bytes);
            if !matches_prior {
                return Err(DetachError::Conflict(
                    "client_catalog_ownership_changed: opencodex-catalog.json was modified externally".to_owned(),
                ));
            }
        }
    }

    enum CacheDetachPlan {
        Noop,
        Remove,
        Write(Vec<u8>),
    }

    let cache_plan = if cache_path.exists() {
        let cur_cache = fs::read(&cache_path)
            .map_err(|e| DetachError::Io(format!("failed reading models_cache.json: {e}")))?;
        let cur_cache_sha = sha256_hex(&cur_cache);
        let cache_untouched = Some(cur_cache_sha.as_str())
            == journal.latest_models_cache_sha256.as_deref()
            || Some(cur_cache_sha.as_str()) == journal.previous_models_cache_sha256.as_deref();
        if journal.pre_attach_models_cache_existed {
            let prior_cache = journal
                .pre_attach_models_cache_bytes_b64
                .as_ref()
                .ok_or_else(|| {
                    DetachError::Conflict("missing pre-attach models_cache snapshot".to_owned())
                })
                .and_then(|b64| {
                    BASE64.decode(b64).map_err(|e| {
                        DetachError::Conflict(format!("bad models_cache snapshot: {e}"))
                    })
                })?;
            if cache_untouched || cur_cache == prior_cache {
                if cur_cache != prior_cache {
                    CacheDetachPlan::Write(prior_cache)
                } else {
                    CacheDetachPlan::Noop
                }
            } else {
                let reconciled = reconcile_modified_models_cache(
                    &cur_cache,
                    Some(&prior_cache),
                    &paths.catalog_backup_file,
                )
                .map_err(DetachError::Conflict)?;
                CacheDetachPlan::Write(reconciled)
            }
        } else if cache_untouched {
            CacheDetachPlan::Remove
        } else {
            let reconciled =
                reconcile_modified_models_cache(&cur_cache, None, &paths.catalog_backup_file)
                    .map_err(DetachError::Conflict)?;
            CacheDetachPlan::Write(reconciled)
        }
    } else {
        CacheDetachPlan::Noop
    };

    let cur_cfg_bytes = match fs::read(&config_path) {
        Ok(b) => Some(b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(DetachError::Io(format!("failed reading config.toml: {e}"))),
    };

    let outcome = match cur_cfg_bytes {
        None if !journal.pre_attach_config_existed && journal.untouched_by_external_writer => {
            DetachOutcome::ExactRestore
        }
        None => DetachOutcome::SurgicalRestore,
        Some(bytes) => {
            let cur_sha = sha256_hex(&bytes);
            if exact_config(&journal, &cur_sha) {
                if journal.pre_attach_config_existed {
                    let orig = journal
                        .pre_attach_config_bytes_b64
                        .as_ref()
                        .ok_or_else(|| {
                            DetachError::Conflict("missing pre-attach config snapshot".to_owned())
                        })
                        .and_then(|b64| {
                            BASE64.decode(b64).map_err(|e| {
                                DetachError::Conflict(format!("bad snapshot base64: {e}"))
                            })
                        })?;
                    guard
                        .restore_step(|| write_regular_atomic(&config_path, &orig))
                        .map_err(step_err)?;
                } else {
                    guard
                        .restore_step(|| remove_optional_file(&config_path))
                        .map_err(step_err)?;
                }
                DetachOutcome::ExactRestore
            } else {
                let text = std::str::from_utf8(&bytes)
                    .map_err(|_| DetachError::Conflict("config.toml is not UTF-8".to_owned()))?;
                let stripped =
                    prepare_strip(paths, &journal, text).map_err(DetachError::Conflict)?;
                match stripped {
                    Some(updated) => {
                        guard
                            .restore_step(|| write_regular_atomic(&config_path, updated.as_bytes()))
                            .map_err(step_err)?;
                    }
                    None => {
                        guard
                            .restore_step(|| remove_optional_file(&config_path))
                            .map_err(step_err)?;
                    }
                }
                DetachOutcome::SurgicalRestore
            }
        }
    };

    if !keep_catalog {
        if journal.pre_attach_catalog_existed {
            if let Some(prior_bytes) = &prior_catalog {
                guard
                    .restore_step(|| write_regular_atomic(catalog_path, prior_bytes))
                    .map_err(step_err)?;
            }
        } else {
            // Preserve the catalog whenever a retained binding may still reference it.
            // This is best effort against external writers such as Codex or an editor:
            // they can change config.toml between this check and the unlink.
            guard
                .restore_step(|| {
                    reject_symlink(&config_path)?;
                    match fs::read_to_string(&config_path) {
                        Ok(config) => match config_catalog_reference(&config, catalog_path)? {
                            Some(CatalogPathMatch::Same) => return Ok(()),
                            Some(CatalogPathMatch::Unresolved) => {
                                eprintln!(
                                    "detach kept {CATALOG_FILENAME}: could not resolve the retained model_catalog_json binding"
                                );
                                return Ok(());
                            }
                            Some(CatalogPathMatch::Different) | None => {}
                        },
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => return Err(format!("failed reading remaining config.toml: {e}")),
                    }
                    remove_optional_file(catalog_path)
                })
                .map_err(step_err)?;
        }
    }

    match cache_plan {
        CacheDetachPlan::Noop => {}
        CacheDetachPlan::Remove => {
            guard
                .restore_step(|| remove_optional_file(&cache_path))
                .map_err(step_err)?;
        }
        CacheDetachPlan::Write(reconciled) => {
            guard
                .restore_step(|| write_regular_atomic(&cache_path, &reconciled))
                .map_err(step_err)?;
        }
    }

    // A retry after cleanup starts must recognize the restored cache without
    // relying on the catalog backup, which cleanup may already have removed.
    match fs::read(&cache_path) {
        Ok(restored) => {
            journal.pre_attach_models_cache_existed = true;
            journal.pre_attach_models_cache_bytes_b64 = Some(BASE64.encode(&restored));
            journal.latest_models_cache_sha256 = Some(sha256_hex(&restored));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            journal.pre_attach_models_cache_existed = false;
            journal.pre_attach_models_cache_bytes_b64 = None;
            journal.latest_models_cache_sha256 = None;
        }
        Err(e) => {
            return Err(DetachError::Io(format!(
                "failed reading restored cache: {e}"
            )));
        }
    }
    journal.previous_models_cache_sha256 = None;
    guard
        .restore_step(|| write_journal(&paths.journal_file, &journal))
        .map_err(step_err)?;

    if !defer_cleanup {
        guard
            .restore_step(|| remove_optional_file(&paths.routing_file))
            .map_err(step_err)?;
        guard
            .restore_step(|| remove_optional_file(&paths.catalog_backup_file))
            .map_err(step_err)?;
        guard
            .restore_step(|| remove_optional_file(&paths.journal_file))
            .map_err(step_err)?;
    }
    Ok(outcome)
}

fn step_err(e: RestoreStepError) -> DetachError {
    DetachError::Io(e.into_message())
}
