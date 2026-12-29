use super::{
    CHILD_JOURNAL_SCHEMA, ChildJournalV1, JournalWriteFault, assert_no_full_ocx_conflict,
    bound_port, interim_catalog_backup, read_journal, reconcile_modified_models_cache,
    render_codex_models_cache, validate_catalog_json, validate_journal_paths,
};
use crate::codex_home::CodexHomeGuard;
use crate::codex_routing::{self, Routing, RoutingCommit};
use crate::codex_settings::{CodexRoutingDocument, CodexRoutingMode, HomeCodexSettings};
use crate::journal_record::encode_journal;
use crate::persisted::UnknownFields;
use crate::platform::{
    DirectoryIdentity, directory_identity, ensure_private_dir, reject_symlink, sha256_hex,
    write_private_atomic, write_regular_atomic,
};
use crate::state::{CATALOG_FILENAME, ChildPaths};
use crate::toml_surgeon::StripPolicy;
use crate::toml_surgeon::{apply_design_b_config, detect_unowned_root_routing_conflict};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use std::fs;
use std::path::Path;

pub fn apply_attach_or_sync(
    guard: &CodexHomeGuard,
    link_id: &str,
    api_key_id: &str,
    listen_port: u16,
    catalog_bytes: &[u8],
    settings: &HomeCodexSettings,
) -> Result<ChildJournalV1, String> {
    apply_attach_or_sync_with_fault(
        guard,
        link_id,
        api_key_id,
        listen_port,
        catalog_bytes,
        settings,
        None,
    )
}

pub fn apply_attach_or_sync_with_fault(
    guard: &CodexHomeGuard,
    link_id: &str,
    api_key_id: &str,
    listen_port: u16,
    catalog_bytes: &[u8],
    settings: &HomeCodexSettings,
    fault: Option<JournalWriteFault>,
) -> Result<ChildJournalV1, String> {
    let prepared = prepare_attach_or_sync(
        guard,
        link_id,
        api_key_id,
        listen_port,
        catalog_bytes,
        settings,
        None,
    )?;
    let (journal, commit) = prepared.publish(guard, fault)?;
    commit.commit(guard.paths())?;
    Ok(journal)
}

fn read_input(path: &Path) -> Result<Option<Vec<u8>>, String> {
    reject_symlink(path)?;
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("failed reading {}: {e}", path.display())),
    }
}

/// The identity of `path`, as the journal already records it when that is still the same directory.
fn recorded_or_read(
    recorded: Option<&DirectoryIdentity>,
    path: &Path,
) -> Result<DirectoryIdentity, String> {
    let current = directory_identity(path)?;
    Ok(recorded
        .filter(|r| **r == current)
        .cloned()
        .unwrap_or(current))
}

struct InputHashes {
    config: Option<String>,
    catalog: Option<String>,
    models_cache: Option<String>,
    routing: Option<String>,
}

pub(crate) struct PreparedApply<'a> {
    inputs: InputHashes,
    journal: ChildJournalV1,
    previous: Option<Routing>,
    document: Option<CodexRoutingDocument>,
    catalog_bytes: &'a [u8],
    interim_backup: Option<Vec<u8>>,
    prepared_cache: Option<Vec<u8>>,
    next_cfg_text: String,
}

pub(crate) fn prepare_attach_or_sync<'a>(
    guard: &CodexHomeGuard,
    link_id: &str,
    api_key_id: &str,
    listen_port: u16,
    catalog_bytes: &'a [u8],
    settings: &HomeCodexSettings,
    document: Option<CodexRoutingDocument>,
) -> Result<PreparedApply<'a>, String> {
    if !guard.is_owner() {
        return Err("attach refused: this OpenCodex home does not own the Codex home".to_owned());
    }
    let paths = guard.paths();
    assert_no_full_ocx_conflict(paths)?;
    let catalog_models = validate_catalog_json(catalog_bytes)?;
    let config_path = paths.codex_config_path();
    let catalog_path = paths.codex_catalog_path();
    let cache_path = paths.codex_models_cache_path();
    let existing_journal = read_journal(&paths.journal_file)?;
    if let Some(journal) = &existing_journal {
        validate_journal_paths(paths, journal)?;
    }
    let current_cfg_bytes = read_input(&config_path)?;
    let current_catalog = read_input(&catalog_path)?;
    let current_cache = read_input(&cache_path)?;
    let routing_bytes = read_input(&paths.routing_file)?;
    let inputs = InputHashes {
        config: current_cfg_bytes.as_deref().map(sha256_hex),
        catalog: current_catalog.as_deref().map(sha256_hex),
        models_cache: current_cache.as_deref().map(sha256_hex),
        routing: routing_bytes.as_deref().map(sha256_hex),
    };
    let current_cfg_text = match &current_cfg_bytes {
        Some(b) => std::str::from_utf8(b)
            .map_err(|_| "config.toml is not valid UTF-8".to_owned())?
            .to_owned(),
        None => String::new(),
    };

    if existing_journal.is_none() && !current_cfg_text.is_empty() {
        detect_unowned_root_routing_conflict(&current_cfg_text)?;
    }

    ensure_private_dir(&paths.child_dir)?;
    fs::create_dir_all(&paths.codex_home)
        .map_err(|e| format!("failed to create Codex home: {e}"))?;
    let canonical_ocx = fs::canonicalize(&paths.opencodex_home)
        .map_err(|e| format!("cannot resolve OpenCodex home: {e}"))?;
    let canonical_codex = fs::canonicalize(&paths.codex_home)
        .map_err(|e| format!("cannot resolve Codex home: {e}"))?;
    let default_catalog = canonical_codex.join(CATALOG_FILENAME);
    let catalog_path_str = default_catalog
        .to_str()
        .ok_or("canonical catalog path is not UTF-8")?
        .to_owned();
    // A replacement link strips the old link's artifacts. The journal and
    // state must agree on the owner of any sidecar before we trust its claims.
    let previous = routing_bytes
        .as_deref()
        .map(|bytes| {
            let prior = existing_journal
                .as_ref()
                .ok_or("missing journal for codex-routing.json")?;
            codex_routing::parse(bytes, &prior.link_id)
        })
        .transpose()?;
    let prior_port = existing_journal
        .as_ref()
        .and_then(|j| bound_port(paths, &j.link_id));
    if previous.is_some() && prior_port.is_none() {
        return Err("missing link-bound state for config.toml routing".into());
    }
    let policy = StripPolicy::for_routing(
        previous.as_ref(),
        &current_cfg_text,
        Some(prior_port.unwrap_or(listen_port)),
    );
    let (next_cfg_text, next_ledger) = apply_design_b_config(
        &current_cfg_text,
        listen_port,
        existing_journal
            .as_ref()
            .map_or(default_catalog.as_path(), |j| Path::new(&j.catalog_path)),
        settings,
        existing_journal.as_ref().map(|j| &j.ledger),
        document
            .as_ref()
            .map_or(CodexRoutingMode::Default, |d| d.mode),
        policy,
    )?;
    let next_cfg_sha = sha256_hex(next_cfg_text.as_bytes());
    let next_cat_sha = sha256_hex(catalog_bytes);

    let (pre_cfg_existed, pre_cfg_b64, pre_cfg_sha, first_inj_sha, prev_inj_sha, untouched) =
        if let Some(prev) = &existing_journal {
            let cur_sha = inputs.config.clone();
            let cur_matches_owned = cur_sha.as_deref()
                == Some(prev.latest_injected_config_sha256.as_str())
                || (cur_sha.is_some() && cur_sha == prev.previous_injected_config_sha256);
            let still_untouched = prev.untouched_by_external_writer
                && (cur_matches_owned || cur_sha == prev.pre_attach_config_sha256);
            let carried_prev_cfg = if cur_matches_owned {
                cur_sha
            } else {
                prev.previous_injected_config_sha256
                    .clone()
                    .or_else(|| Some(prev.latest_injected_config_sha256.clone()))
            };
            (
                prev.pre_attach_config_existed,
                prev.pre_attach_config_bytes_b64.clone(),
                prev.pre_attach_config_sha256.clone(),
                prev.first_injected_config_sha256.clone(),
                carried_prev_cfg,
                still_untouched,
            )
        } else {
            let b64 = current_cfg_bytes.as_ref().map(|b| BASE64.encode(b));
            let sha = inputs.config.clone();
            (
                current_cfg_bytes.is_some(),
                b64,
                sha,
                next_cfg_sha.clone(),
                None,
                true,
            )
        };

    let (pre_cat_existed, pre_cat_b64, prev_cat_sha) = if let Some(prev) = &existing_journal {
        let mut carried_prev_cat = prev
            .previous_catalog_sha256
            .clone()
            .or_else(|| Some(prev.latest_catalog_sha256.clone()));
        if let (Some(existing_cat), Some(existing_cat_sha)) =
            (current_catalog.as_deref(), inputs.catalog.as_ref())
        {
            let matches_owned_injected = existing_cat_sha == &prev.latest_catalog_sha256
                || Some(existing_cat_sha.as_str()) == prev.previous_catalog_sha256.as_deref();
            let matches_pre_attach = prev
                .pre_attach_catalog_bytes_b64
                .as_ref()
                .and_then(|b64| BASE64.decode(b64).ok())
                .is_some_and(|p| p == existing_cat);
            if !matches_owned_injected && !matches_pre_attach {
                return Err(
                    "client_catalog_ownership_changed: opencodex-catalog.json was modified externally"
                        .to_owned(),
                );
            }
            if matches_owned_injected {
                carried_prev_cat = Some(existing_cat_sha.clone());
            }
        }
        (
            prev.pre_attach_catalog_existed,
            prev.pre_attach_catalog_bytes_b64.clone(),
            carried_prev_cat,
        )
    } else {
        (
            current_catalog.is_some(),
            current_catalog.as_ref().map(|b| BASE64.encode(b)),
            None,
        )
    };

    let (mut pre_cache_existed, mut pre_cache_b64, prev_cache_sha) =
        if let Some(prev) = &existing_journal {
            let carried_prev_cache = inputs
                .models_cache
                .clone()
                .filter(|hash| {
                    Some(hash) == prev.latest_models_cache_sha256.as_ref()
                        || Some(hash) == prev.previous_models_cache_sha256.as_ref()
                })
                .or_else(|| prev.previous_models_cache_sha256.clone())
                .or_else(|| prev.latest_models_cache_sha256.clone());
            (
                prev.pre_attach_models_cache_existed,
                prev.pre_attach_models_cache_bytes_b64.clone(),
                carried_prev_cache,
            )
        } else {
            (
                current_cache.is_some(),
                current_cache.as_ref().map(|b| BASE64.encode(b)),
                None,
            )
        };

    let mut retained_external_cache_entries = existing_journal
        .as_ref()
        .is_some_and(|j| j.retained_external_cache_entries);
    let (prepared_cache, latest_cache_sha) = if let Some(prev) = &existing_journal {
        let current = current_cache.as_deref();
        let externally_modified = inputs.models_cache.as_ref().is_some_and(|hash| {
            Some(hash.as_str()) != prev.latest_models_cache_sha256.as_deref()
                && Some(hash.as_str()) != prev.previous_models_cache_sha256.as_deref()
        });
        if let Some(current) = current
            && (externally_modified || retained_external_cache_entries)
        {
            let original = match (
                &prev.pre_attach_models_cache_bytes_b64,
                prev.pre_attach_models_cache_existed,
            ) {
                (Some(encoded), true) => Some(
                    BASE64
                        .decode(encoded)
                        .map_err(|e| format!("bad models_cache snapshot: {e}"))?,
                ),
                (None, false) => None,
                _ => return Err("missing pre-attach models_cache snapshot".to_owned()),
            };
            // `reconciled` is the detach snapshot: injected slugs carry their pre-attach
            // versions there. The live cache below lets the new catalog win every shared slug,
            // exactly as first attach does, and keeps only entries whose slug it does not carry.
            let reconciled = reconcile_modified_models_cache(
                current,
                original.as_deref(),
                &paths.catalog_backup_file,
            )?;
            let (rendered, hash) =
                render_codex_models_cache(Some(&reconciled), &catalog_models, true)?;
            pre_cache_existed = true;
            pre_cache_b64 = Some(BASE64.encode(&reconciled));
            retained_external_cache_entries = true;
            (rendered.or(Some(reconciled)), hash)
        } else {
            render_codex_models_cache(current_cache.as_deref(), &catalog_models, false)?
        }
    } else {
        render_codex_models_cache(current_cache.as_deref(), &catalog_models, false)?
    };
    // Until the cache write lands, the cache may still hold the previous catalog's entries, so
    // the backup that tells reconciliation which slugs the Child injected names both catalogs.
    let interim_backup = match &existing_journal {
        Some(_) => interim_catalog_backup(&paths.catalog_backup_file, &catalog_models)?,
        None => None,
    };

    let journal = ChildJournalV1 {
        schema: CHILD_JOURNAL_SCHEMA.to_owned(),
        link_id: link_id.to_owned(),
        api_key_id: api_key_id.to_owned(),
        opencodex_home: canonical_ocx
            .to_str()
            .ok_or("canonical OpenCodex home is not UTF-8")?
            .to_owned(),
        codex_home: canonical_codex
            .to_str()
            .ok_or("canonical Codex home is not UTF-8")?
            .to_owned(),
        opencodex_home_identity: Some(recorded_or_read(
            existing_journal
                .as_ref()
                .and_then(|j| j.opencodex_home_identity.as_ref()),
            &canonical_ocx,
        )?),
        codex_home_identity: Some(recorded_or_read(
            existing_journal
                .as_ref()
                .and_then(|j| j.codex_home_identity.as_ref()),
            &canonical_codex,
        )?),
        catalog_path: catalog_path_str,
        pre_attach_config_existed: pre_cfg_existed,
        pre_attach_config_bytes_b64: pre_cfg_b64,
        pre_attach_config_sha256: pre_cfg_sha,
        first_injected_config_sha256: first_inj_sha,
        latest_injected_config_sha256: next_cfg_sha,
        previous_injected_config_sha256: prev_inj_sha,
        untouched_by_external_writer: untouched,
        pre_attach_catalog_existed: pre_cat_existed,
        pre_attach_catalog_bytes_b64: pre_cat_b64,
        latest_catalog_sha256: next_cat_sha,
        previous_catalog_sha256: prev_cat_sha,
        pre_attach_models_cache_existed: pre_cache_existed,
        pre_attach_models_cache_bytes_b64: pre_cache_b64,
        latest_models_cache_sha256: Some(latest_cache_sha),
        previous_models_cache_sha256: prev_cache_sha,
        retained_external_cache_entries,
        ledger: next_ledger,
        unknown: existing_journal
            .as_ref()
            .map_or_else(UnknownFields::default, |j| j.unknown.clone()),
    };
    Ok(PreparedApply {
        inputs,
        journal,
        previous,
        document,
        catalog_bytes,
        interim_backup,
        prepared_cache,
        next_cfg_text,
    })
}

impl PreparedApply<'_> {
    // Check both windows: preparation to rollback capture (including the
    // daemon probe), then capture to publication. Absence differs from empty.
    pub(crate) fn verify_attach_inputs(
        &self,
        paths: &ChildPaths,
        config: Option<&[u8]>,
        catalog: Option<&[u8]>,
        models_cache: Option<&[u8]>,
        routing: Option<&[u8]>,
    ) -> Result<(), String> {
        for (path, expected, captured) in [
            (paths.codex_catalog_path(), &self.inputs.catalog, catalog),
            (
                paths.codex_models_cache_path(),
                &self.inputs.models_cache,
                models_cache,
            ),
            (paths.routing_file.clone(), &self.inputs.routing, routing),
            (paths.codex_config_path(), &self.inputs.config, config),
        ] {
            if captured.map(sha256_hex) != *expected || read_input(&path)?.as_deref() != captured {
                return Err(format!(
                    "attach refused: {} changed during preparation",
                    path.display()
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn publish(
        self,
        guard: &CodexHomeGuard,
        fault: Option<JournalWriteFault>,
    ) -> Result<(ChildJournalV1, RoutingCommit), String> {
        let paths = guard.paths();
        let config_path = paths.codex_config_path();
        let catalog_path = paths.codex_catalog_path();
        let cache_path = paths.codex_models_cache_path();
        let Self {
            inputs,
            journal,
            previous,
            document,
            catalog_bytes,
            interim_backup,
            prepared_cache,
            next_cfg_text,
        } = self;
        let commit = codex_routing::stage(
            paths,
            &journal.link_id,
            previous,
            document,
            inputs.config.as_deref(),
            &journal.latest_injected_config_sha256,
        )?;
        // Persist recovery journal BEFORE mutating any file in $CODEX_HOME (write-ahead durability).
        use crate::attach_plan::{Plan, Target};
        let journal_bytes = encode_journal(&journal)?;
        let mut writes = vec![
            (Target::Journal, Some(journal_bytes.as_slice())),
            (Target::Catalog, Some(catalog_bytes)),
            (Target::Backup, Some(catalog_bytes)),
            (Target::Config, Some(next_cfg_text.as_bytes())),
        ];
        if let Some(bytes) = interim_backup.as_deref() {
            writes.push((Target::Backup, Some(bytes)));
        }
        if let Some(bytes) = prepared_cache.as_deref() {
            writes.push((Target::Cache, Some(bytes)));
        }
        Plan::record(paths, writes)?;
        write_private_atomic(&paths.journal_file, &journal_bytes)?;
        if fault == Some(JournalWriteFault::AfterJournalWrite) {
            return Err("injected fault: AfterJournalWrite".to_owned());
        }
        write_regular_atomic(&catalog_path, catalog_bytes)?;
        write_private_atomic(
            &paths.catalog_backup_file,
            interim_backup.as_deref().unwrap_or(catalog_bytes),
        )?;
        if fault == Some(JournalWriteFault::AfterCatalogWrite) {
            return Err("injected fault: AfterCatalogWrite".to_owned());
        }
        if let Some(cache_bytes) = prepared_cache {
            write_regular_atomic(&cache_path, &cache_bytes)?;
        }
        if interim_backup.is_some() {
            write_private_atomic(&paths.catalog_backup_file, catalog_bytes)?;
        }
        if fault == Some(JournalWriteFault::AfterCacheWrite) {
            return Err("injected fault: AfterCacheWrite".to_owned());
        }
        write_regular_atomic(&config_path, next_cfg_text.as_bytes())?;
        if fault == Some(JournalWriteFault::AfterConfigWrite) {
            return Err("injected fault: AfterConfigWrite".to_owned());
        }
        Ok((journal, commit))
    }
}
