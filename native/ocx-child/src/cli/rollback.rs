use crate::attach_plan::{Plan, Target};
use crate::codex_home::{CodexHomeGuard, RestoreStepError};
use crate::codex_routing;
use crate::daemon::{probe_local_healthz, start_or_rollover_daemon, stop_owned_daemon};
use crate::journal::remove_optional_file;
use crate::platform::{
    DirectoryIdentity, SecretBytes, directory_identity, ensure_private_dir, reject_symlink,
    volatile_zero_bytes, write_private_atomic, write_regular_atomic,
};
use crate::state::{
    ChildPaths, ChildStateV1, StateReadOutcome, read_child_state, read_verified_link_key,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub struct AttachRollbackSnapshot {
    opencodex_home: String,
    codex_home: String,
    opencodex_home_identity: DirectoryIdentity,
    codex_home_identity: DirectoryIdentity,
    prior_state: Option<ChildStateV1>,
    prior_was_serving: bool,
    journal: Option<Vec<u8>>,
    routing: Option<Vec<u8>>,
    config: Option<Vec<u8>>,
    catalog: Option<Vec<u8>>,
    catalog_backup: Option<Vec<u8>>,
    models_cache: Option<Vec<u8>>,
    key: Option<SecretBytes>,
    state_bytes: Option<Vec<u8>>,
}

const MAX_ROLLBACK_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachRollbackRecordRef<'a> {
    schema: &'static str,
    opencodex_home: String,
    codex_home: String,
    opencodex_home_identity: DirectoryIdentity,
    codex_home_identity: DirectoryIdentity,
    prior_state: &'a Option<ChildStateV1>,
    prior_was_serving: bool,
    journal: Option<&'a [u8]>,
    config: Option<&'a [u8]>,
    catalog: Option<&'a [u8]>,
    catalog_backup: Option<&'a [u8]>,
    models_cache: Option<&'a [u8]>,
    key: Option<&'a [u8]>,
    state_bytes: Option<&'a [u8]>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachRollbackRecord {
    schema: String,
    opencodex_home: String,
    codex_home: String,
    opencodex_home_identity: DirectoryIdentity,
    codex_home_identity: DirectoryIdentity,
    prior_state: Option<ChildStateV1>,
    prior_was_serving: bool,
    journal: Option<Vec<u8>>,
    config: Option<Vec<u8>>,
    catalog: Option<Vec<u8>>,
    catalog_backup: Option<Vec<u8>>,
    models_cache: Option<Vec<u8>>,
    key: Option<Vec<u8>>,
    state_bytes: Option<Vec<u8>>,
}

impl Drop for AttachRollbackRecord {
    fn drop(&mut self) {
        for bytes in [
            &mut self.journal,
            &mut self.config,
            &mut self.catalog,
            &mut self.catalog_backup,
            &mut self.models_cache,
            &mut self.key,
            &mut self.state_bytes,
        ]
        .into_iter()
        .flatten()
        {
            volatile_zero_bytes(bytes);
        }
    }
}

pub(crate) fn rollback_pending(paths: &ChildPaths) -> Result<bool, String> {
    match fs::symlink_metadata(&paths.rollback_file) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("cannot inspect rollback snapshot: {e}")),
    }
}

impl Drop for AttachRollbackSnapshot {
    fn drop(&mut self) {
        for bytes in [
            &mut self.journal,
            &mut self.config,
            &mut self.catalog,
            &mut self.catalog_backup,
            &mut self.models_cache,
            &mut self.state_bytes,
        ]
        .into_iter()
        .flatten()
        {
            volatile_zero_bytes(bytes);
        }
    }
}

// The v1 record is the commit point. Older binaries reject unknown keys,
// so its optional routing backup must be durable first and removed last.
pub(super) fn clear_rollback(paths: &ChildPaths) -> Result<(), String> {
    remove_optional_file(&paths.rollback_file)?;
    remove_optional_file(&paths.rollback_routing_file)?;
    remove_optional_file(&Plan::path(paths))
}

impl AttachRollbackSnapshot {
    pub(super) fn verify_inputs(
        &self,
        paths: &ChildPaths,
        prepared: &crate::journal::PreparedApply<'_>,
    ) -> Result<(), String> {
        prepared.verify_attach_inputs(
            paths,
            self.config.as_deref(),
            self.catalog.as_deref(),
            self.models_cache.as_deref(),
            self.routing.as_deref(),
        )
    }

    fn read_optional(path: &std::path::Path) -> Result<Option<Vec<u8>>, String> {
        reject_symlink(path)?;
        match fs::read(path) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("attach failed reading {}: {e}", path.display())),
        }
    }

    pub fn capture(
        guard: &CodexHomeGuard,
        prior_state: Option<ChildStateV1>,
    ) -> Result<Self, String> {
        let paths = guard.paths();
        ensure_private_dir(&paths.child_dir)?;
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&paths.codex_home)
            .map_err(|e| format!("cannot create Codex home for rollback: {e}"))?;
        let (opencodex_home, codex_home) = Self::canonical_homes(paths)?;
        let opencodex_home_identity = directory_identity(std::path::Path::new(&opencodex_home))?;
        let codex_home_identity = directory_identity(std::path::Path::new(&codex_home))?;
        let prior_was_serving = prior_state.as_ref().is_some_and(|st| {
            probe_local_healthz(st.listen_port, Duration::from_millis(300)).is_some()
        });
        let snapshot = Self {
            opencodex_home,
            codex_home,
            opencodex_home_identity,
            codex_home_identity,
            prior_state,
            prior_was_serving,
            routing: Self::read_optional(&paths.routing_file)?,
            journal: Self::read_optional(&paths.journal_file)?,
            config: Self::read_optional(&paths.codex_config_path())?,
            catalog: Self::read_optional(&paths.codex_catalog_path())?,
            catalog_backup: Self::read_optional(&paths.catalog_backup_file)?,
            models_cache: Self::read_optional(&paths.codex_models_cache_path())?,
            key: Self::read_optional(&paths.key_file)?.map(SecretBytes::new),
            state_bytes: Self::read_optional(&paths.state_file)?,
        };
        snapshot.validate_homes(paths)?;
        snapshot.persist(paths)?;
        Ok(snapshot)
    }

    fn canonical_homes(paths: &ChildPaths) -> Result<(String, String), String> {
        let ocx = fs::canonicalize(&paths.opencodex_home)
            .map_err(|e| format!("cannot resolve OpenCodex home for rollback: {e}"))?;
        let codex = fs::canonicalize(&paths.codex_home)
            .map_err(|e| format!("cannot resolve Codex home for rollback: {e}"))?;
        let ocx = ocx.to_str().ok_or("OpenCodex home is not UTF-8")?;
        let codex = codex.to_str().ok_or("Codex home is not UTF-8")?;
        Ok((ocx.to_owned(), codex.to_owned()))
    }

    fn validate_homes(&self, paths: &ChildPaths) -> Result<(), String> {
        let (ocx, codex) = Self::canonical_homes(paths)?;
        if ocx != self.opencodex_home
            || codex != self.codex_home
            || directory_identity(std::path::Path::new(&ocx))? != self.opencodex_home_identity
            || directory_identity(std::path::Path::new(&codex))? != self.codex_home_identity
        {
            return Err("rollback snapshot belongs to a different home".to_owned());
        }
        Ok(())
    }

    fn persist(&self, paths: &ChildPaths) -> Result<(), String> {
        ensure_private_dir(&paths.child_dir)?;
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&paths.codex_home)
            .map_err(|e| format!("cannot create Codex home for rollback: {e}"))?;
        reject_symlink(&paths.rollback_file)?;
        match fs::symlink_metadata(&paths.rollback_file) {
            Ok(_) => return Err("attach refused: unresolved rollback snapshot exists".to_owned()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("cannot inspect rollback snapshot: {e}")),
        }
        self.validate_homes(paths)?;
        let record = AttachRollbackRecordRef {
            schema: "ocx.child.attach-rollback/1",
            opencodex_home_identity: self.opencodex_home_identity.clone(),
            codex_home_identity: self.codex_home_identity.clone(),
            opencodex_home: self.opencodex_home.clone(),
            codex_home: self.codex_home.clone(),
            prior_state: &self.prior_state,
            prior_was_serving: self.prior_was_serving,
            journal: self.journal.as_deref(),
            config: self.config.as_deref(),
            catalog: self.catalog.as_deref(),
            catalog_backup: self.catalog_backup.as_deref(),
            models_cache: self.models_cache.as_deref(),
            key: self.key.as_ref().map(SecretBytes::as_slice),
            state_bytes: self.state_bytes.as_deref(),
        };
        let mut bytes = serde_json::to_vec(&record)
            .map_err(|e| format!("cannot serialize rollback snapshot: {e}"))?;
        if bytes.len() as u64 > MAX_ROLLBACK_BYTES {
            volatile_zero_bytes(&mut bytes);
            return Err("rollback snapshot exceeds size limit".to_owned());
        }
        let result = self.persist_records(paths, &bytes);
        volatile_zero_bytes(&mut bytes);
        result
    }

    fn persist_records(&self, paths: &ChildPaths, bytes: &[u8]) -> Result<(), String> {
        reject_symlink(&paths.rollback_routing_file)?;
        match &self.routing {
            Some(routing) => write_private_atomic(&paths.rollback_routing_file, routing)?,
            None => remove_optional_file(&paths.rollback_routing_file)?,
        }
        let result = Plan::prepare(paths, self.routing.as_deref())
            .and_then(|()| write_private_atomic(&paths.rollback_file, bytes));
        if result.is_err() && !rollback_pending(paths)? {
            remove_optional_file(&paths.rollback_routing_file)?;
            remove_optional_file(&Plan::path(paths))?;
        }
        result
    }

    pub(super) fn load(paths: &ChildPaths) -> Result<Option<Self>, String> {
        reject_symlink(&paths.rollback_file)?;
        let file = match fs::File::open(&paths.rollback_file) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("cannot open rollback snapshot: {e}")),
        };
        let mut bytes = Vec::new();
        file.take(MAX_ROLLBACK_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("cannot read rollback snapshot: {e}"))?;
        if bytes.len() as u64 > MAX_ROLLBACK_BYTES {
            volatile_zero_bytes(&mut bytes);
            return Err("rollback snapshot exceeds size limit".to_owned());
        }
        let parsed = serde_json::from_slice::<AttachRollbackRecord>(&bytes);
        volatile_zero_bytes(&mut bytes);
        let mut record = parsed.map_err(|e| format!("invalid rollback snapshot: {e}"))?;
        let (ocx, codex) = Self::canonical_homes(paths)?;
        if record.schema != "ocx.child.attach-rollback/1"
            || record.opencodex_home != ocx
            || record.codex_home != codex
            || record.opencodex_home_identity != directory_identity(std::path::Path::new(&ocx))?
            || record.codex_home_identity != directory_identity(std::path::Path::new(&codex))?
        {
            return Err("rollback snapshot belongs to a different home".to_owned());
        }
        let routing = Self::read_optional(&paths.rollback_routing_file)?;
        if let Some(bytes) = &routing {
            let prior = record
                .prior_state
                .as_ref()
                .ok_or("routing rollback lacks prior state")?;
            codex_routing::parse(bytes, &prior.link_id)?;
        }
        let snapshot = Self {
            opencodex_home: record.opencodex_home.clone(),
            codex_home: record.codex_home.clone(),
            opencodex_home_identity: record.opencodex_home_identity.clone(),
            codex_home_identity: record.codex_home_identity.clone(),
            prior_state: record.prior_state.take(),
            // A recovery requested by detach restores files without starting a daemon.
            prior_was_serving: false,
            routing,
            journal: record.journal.take(),
            config: record.config.take(),
            catalog: record.catalog.take(),
            catalog_backup: record.catalog_backup.take(),
            models_cache: record.models_cache.take(),
            key: record.key.take().map(SecretBytes::new),
            state_bytes: record.state_bytes.take(),
        };
        let _ = record.prior_was_serving;
        snapshot.verify_targets(paths)?;
        Ok(Some(snapshot))
    }

    fn targets(&self, paths: &ChildPaths) -> [(Target, PathBuf, Option<&[u8]>); 8] {
        [
            (
                Target::Config,
                paths.codex_config_path(),
                self.config.as_deref(),
            ),
            (
                Target::Catalog,
                paths.codex_catalog_path(),
                self.catalog.as_deref(),
            ),
            (
                Target::Cache,
                paths.codex_models_cache_path(),
                self.models_cache.as_deref(),
            ),
            (
                Target::Backup,
                paths.catalog_backup_file.clone(),
                self.catalog_backup.as_deref(),
            ),
            (
                Target::Key,
                paths.key_file.clone(),
                self.key.as_ref().map(SecretBytes::as_slice),
            ),
            (
                Target::State,
                paths.state_file.clone(),
                self.state_bytes.as_deref(),
            ),
            (
                Target::Routing,
                paths.routing_file.clone(),
                self.routing.as_deref(),
            ),
            (
                Target::Journal,
                paths.journal_file.clone(),
                self.journal.as_deref(),
            ),
        ]
    }

    fn verify_target(
        plan: Option<&Plan>,
        target: Target,
        path: &Path,
        captured: Option<&[u8]>,
    ) -> Result<(), String> {
        let current = Self::read_optional(path)?.map(SecretBytes::new);
        let bytes = current.as_ref().map(SecretBytes::as_slice);
        if bytes != captured && !plan.is_some_and(|plan| plan.permits(target, bytes)) {
            return Err(format!(
                "attach rollback conflict: {} changed",
                path.display()
            ));
        }
        Ok(())
    }

    fn verify_targets(&self, paths: &ChildPaths) -> Result<Option<Plan>, String> {
        let plan = Plan::load(paths)?;
        if let Some(plan) = &plan {
            plan.check_companion(self.routing.as_deref())?;
        }
        // Check the entire set before changing even the first file. Already
        // restored files match the capture, so interrupted recovery can retry.
        // Older snapshots without a plan can only prove their captured bytes.
        for (target, path, captured) in self.targets(paths) {
            Self::verify_target(plan.as_ref(), target, &path, captured)?;
        }
        Ok(plan)
    }

    pub(super) fn recover(&self, guard: &CodexHomeGuard) -> Result<(), String> {
        let paths = guard.paths();
        match read_child_state(&paths.state_file) {
            StateReadOutcome::Valid(state) => stop_owned_daemon(&state)?,
            StateReadOutcome::Absent => {}
            StateReadOutcome::Invalid(e) => {
                return Err(e.refusal("attach recovery", &paths.state_file));
            }
        }
        self.restore(guard)
    }

    pub fn restore(&self, guard: &CodexHomeGuard) -> Result<(), String> {
        let paths = guard.paths();
        self.validate_homes(paths)?;
        let plan = self
            .verify_targets(paths)
            .map_err(|e| format!("attach rollback incomplete: {e}"))?;
        let mut errors = Vec::new();
        for (target, path, bytes) in self.targets(paths) {
            // Keep the private recovery material until the Codex files are
            // restored, and the journal until all other writes succeed.
            if matches!(target, Target::Backup | Target::Journal) && !errors.is_empty() {
                break;
            }
            let private = !matches!(target, Target::Config | Target::Catalog | Target::Cache);
            let result = guard
                .restore_step(|| {
                    // An editor is not serialized by the lifecycle lock. Recheck
                    // immediately before the write, including after daemon stop.
                    Self::verify_target(plan.as_ref(), target, &path, bytes)?;
                    Ok(match bytes {
                        Some(b) if private => write_private_atomic(&path, b),
                        Some(b) => write_regular_atomic(&path, b),
                        None => remove_optional_file(&path),
                    })
                })
                .map_err(|e| format!("attach rollback stopped: {}", e.into_message()))?;
            if let Err(e) = result {
                errors.push(format!("restore {}: {e}", path.display()));
            }
        }
        let mut restarted = None;
        if let Some(mut prev) = self.prior_state.clone()
            && self.prior_was_serving
            && errors.is_empty()
            && probe_local_healthz(prev.listen_port, Duration::from_millis(250)).is_none()
        {
            let state_key_consistent = match read_child_state(&paths.state_file) {
                StateReadOutcome::Valid(st)
                    if st.link_id == prev.link_id
                        && st.token_fingerprint == prev.token_fingerprint =>
                {
                    read_verified_link_key(&paths.key_file, &st.token_fingerprint).is_ok()
                }
                _ => false,
            };
            if !state_key_consistent {
                errors.push("prior relay restart skipped: restored state.json and link-key are inconsistent".to_owned());
            } else {
                // The state naming the new generation and PID is durable once this returns.
                match start_or_rollover_daemon(paths, &mut prev, None) {
                    Ok(pending) => restarted = Some(pending),
                    Err(e) => errors.push(format!("restart prior daemon: {e}")),
                }
            }
        }
        if errors.is_empty() {
            // The rollback record goes only after restoration verified both homes, and before a
            // restarted prior relay is committed, so that relay never serves while recovery
            // could still restore files underneath it. Dropping an uncommitted relay stops it.
            guard
                .restore_step(|| clear_rollback(paths))
                .map_err(RestoreStepError::into_message)?;
            if let Some(pending) = restarted {
                pending.commit().map_err(|e| {
                    format!("attach rolled back, but the prior relay did not restart: {e}")
                })?;
            }
            Ok(())
        } else {
            Err(format!("attach rollback incomplete: {}", errors.join("; ")))
        }
    }

    /// Restore after a failed attach; true when every file and record was restored.
    pub(super) fn restore_and_report(&self, guard: &CodexHomeGuard) -> bool {
        match self.restore(guard) {
            Ok(()) => true,
            Err(rb_err) => {
                eprintln!("{rb_err}");
                false
            }
        }
    }
}

/// The link an unresolved attach rollback would put back: `None` without a snapshot,
/// `Some(None)` for a first attach (no prior state), `Some(Some(id))` for a re-attach. The
/// snapshot is parsed and checked exactly as `AttachRollbackSnapshot::recover` will, so a
/// record recovery would refuse is refused here, before anything changes.
pub(super) fn rollback_prior_link(paths: &ChildPaths) -> Result<Option<Option<String>>, String> {
    let Some(record) = AttachRollbackSnapshot::load(paths)? else {
        return Ok(None);
    };
    // Attach reads an unreadable state.json as no prior state but still snapshots its bytes: such a
    // snapshot would put back an earlier attachment whose link nobody can name, so it is refused.
    if record.prior_state.is_none()
        && (record.state_bytes.is_some()
            || record.journal.is_some()
            || record.routing.is_some()
            || record.key.is_some()
            || record.catalog_backup.is_some())
    {
        return Err(
            "rollback snapshot holds an earlier attachment's files but no readable prior state"
                .to_owned(),
        );
    }
    Ok(Some(
        record
            .prior_state
            .as_ref()
            .map(|prior| prior.link_id.clone()),
    ))
}
