//! Live atomic configuration snapshot and generation-aware reload watcher.
//!
//! Readers obtain a consistent `Arc<LiveConfigSnapshot>` without blocking on
//! disk or SQLite I/O. Reloads observe `config-mutation.sqlite` and `config.json`
//! strictly read-only, skip no-op reloads, and preserve the last-known-good
//! snapshot on corrupt JSON, newer `openaiProviderTierVersion`, or lock contention.

use std::fmt;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, SystemTime};

use ocx_config::view::extract_view;
use ocx_config::{
    CONFIG_FILENAME, ConfigDocument, ConfigView, GenerationObservation, LoadReport, LoadSource,
    NewerConfigVersion, default_config_doc, load_config_from_bytes, observe_generation, sha256_hex,
};
use tokio_util::sync::CancellationToken;

/// Hard upper bound on `config.json` size accepted during live reload.
pub const MAX_CONFIG_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MIN_WATCH_POLL_INTERVAL: Duration = Duration::from_millis(1);

#[derive(Debug, Clone)]
pub struct LiveConfigSnapshot {
    pub revision: u64,
    pub generation: GenerationObservation,
    pub source: LoadSource,
    pub raw_sha256: Option<String>,
    pub modified: Option<SystemTime>,
    pub file_len: Option<u64>,
    pub view: ConfigView,
    pub document: ConfigDocument,
    pub warnings: Vec<String>,
    pub salvaged: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReloadErrorKind {
    CorruptJson,
    NotAnObject,
    NewerVersion {
        field: String,
        found: String,
        supported: u64,
    },
    SchemaInvalid,
    Io,
    GenerationUnavailable {
        busy: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReloadError {
    pub kind: ReloadErrorKind,
    pub message: String,
    pub observed_generation: GenerationObservation,
    pub observed_sha256: Option<String>,
}

impl fmt::Display for ReloadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for ReloadError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReloadOutcome {
    Unchanged {
        revision: u64,
        generation: GenerationObservation,
    },
    Reloaded {
        previous_revision: u64,
        revision: u64,
        generation: GenerationObservation,
    },
    KeptLastKnownGood {
        revision: u64,
        error: ReloadError,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReloadStatus {
    pub revision: u64,
    pub reload_count: u64,
    pub noop_count: u64,
    pub error_count: u64,
    pub last_error: Option<ReloadError>,
    pub last_observed_generation: GenerationObservation,
}

#[derive(Debug, Clone)]
struct ReloadBookkeeping {
    reload_count: u64,
    noop_count: u64,
    error_count: u64,
    last_error: Option<ReloadError>,
    last_observed_generation: GenerationObservation,
}

struct ReadConfigEntry {
    bytes: Vec<u8>,
    sha256: String,
    modified: Option<SystemTime>,
    file_len: u64,
}

pub struct LiveConfigState {
    home_dir: PathBuf,
    config_path: PathBuf,
    current: RwLock<Arc<LiveConfigSnapshot>>,
    reload_lock: Mutex<ReloadBookkeeping>,
}

impl fmt::Debug for LiveConfigState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let status = self.status();
        let snap = self.snapshot();
        f.debug_struct("LiveConfigState")
            .field("home_dir", &self.home_dir)
            .field("revision", &snap.revision)
            .field("source", &snap.source)
            .field("generation", &snap.generation)
            .field("raw_sha256", &snap.raw_sha256)
            .field("status", &status)
            .finish()
    }
}

impl LiveConfigState {
    /// Loads the initial snapshot strictly read-only. Returns `Err(ReloadError)` if
    /// `config.json` is corrupt, newer-version, or unreadable, or if `config-mutation.sqlite`
    /// is unavailable.
    pub fn load(home_dir: impl Into<PathBuf>) -> Result<Self, ReloadError> {
        let home_dir = home_dir.into();
        let config_path = home_dir.join(CONFIG_FILENAME);
        let generation = observe_generation(&home_dir);
        if let GenerationObservation::Unavailable { busy } = generation {
            return Err(ReloadError {
                kind: ReloadErrorKind::GenerationUnavailable { busy },
                message: generation_unavailable_message(busy),
                observed_generation: generation,
                observed_sha256: None,
            });
        }

        let (modified, file_len, report) = match read_config_entry(&config_path, generation)? {
            None => (None, None, default_load_report()),
            Some(entry) => {
                let report = load_config_from_bytes(&entry.bytes);
                validate_report(&report, generation, Some(entry.sha256))?;
                (entry.modified, Some(entry.file_len), report)
            }
        };

        let snapshot = build_snapshot(1, generation, modified, file_len, report);
        Ok(Self::from_parts(
            home_dir,
            config_path,
            snapshot,
            ReloadBookkeeping {
                reload_count: 0,
                noop_count: 0,
                error_count: 0,
                last_error: None,
                last_observed_generation: generation,
            },
        ))
    }

    /// Loads the initial snapshot strictly read-only, falling back to the built-in default
    /// config and recording the initial error if `config.json` is corrupt or newer-version.
    /// Never modifies any file on disk.
    pub fn load_or_default(home_dir: impl Into<PathBuf>) -> Self {
        let home_dir = home_dir.into();
        match Self::load(home_dir.clone()) {
            Ok(state) => state,
            Err(error) => {
                let config_path = home_dir.join(CONFIG_FILENAME);
                let observed_generation = error.observed_generation;
                let snapshot =
                    build_snapshot(1, observed_generation, None, None, default_load_report());
                Self::from_parts(
                    home_dir,
                    config_path,
                    snapshot,
                    ReloadBookkeeping {
                        reload_count: 0,
                        noop_count: 0,
                        error_count: 1,
                        last_error: Some(error),
                        last_observed_generation: observed_generation,
                    },
                )
            }
        }
    }

    fn from_parts(
        home_dir: PathBuf,
        config_path: PathBuf,
        snapshot: LiveConfigSnapshot,
        bookkeeping: ReloadBookkeeping,
    ) -> Self {
        Self {
            home_dir,
            config_path,
            current: RwLock::new(Arc::new(snapshot)),
            reload_lock: Mutex::new(bookkeeping),
        }
    }

    pub fn home_dir(&self) -> &Path {
        &self.home_dir
    }

    pub fn config_path(&self) -> &Path {
        &self.config_path
    }

    /// Returns a consistent `Arc<LiveConfigSnapshot>` for an in-flight request.
    /// Disk and SQLite reload I/O never holds the `RwLock` write guard.
    pub fn snapshot(&self) -> Arc<LiveConfigSnapshot> {
        let guard = self.current.read().unwrap_or_else(PoisonError::into_inner);
        Arc::clone(&guard)
    }

    pub fn status(&self) -> ReloadStatus {
        let guard = self
            .reload_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let revision = self.snapshot().revision;
        ReloadStatus {
            revision,
            reload_count: guard.reload_count,
            noop_count: guard.noop_count,
            error_count: guard.error_count,
            last_error: guard.last_error.clone(),
            last_observed_generation: guard.last_observed_generation,
        }
    }

    /// Checks `config-mutation.sqlite` generation and `config.json` metadata/SHA-256.
    /// Skips no-op reloads, swaps the atomic `Arc` snapshot on valid change, and retains
    /// the last-known-good snapshot on error without modifying disk.
    pub fn reload_if_changed(&self) -> ReloadOutcome {
        let mut guard = self
            .reload_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let active = self.snapshot();
        let observed_gen = observe_generation(&self.home_dir);
        guard.last_observed_generation = observed_gen;

        if let GenerationObservation::Unavailable { busy } = observed_gen {
            let error = ReloadError {
                kind: ReloadErrorKind::GenerationUnavailable { busy },
                message: generation_unavailable_message(busy),
                observed_generation: observed_gen,
                observed_sha256: None,
            };
            return record_kept_error(&mut guard, active.revision, error);
        }

        let entry = match read_config_entry(&self.config_path, observed_gen) {
            Ok(entry) => entry,
            Err(error) => return record_kept_error(&mut guard, active.revision, error),
        };

        let Some(entry) = entry else {
            if active.source == LoadSource::Default && active.raw_sha256.is_none() {
                self.refresh_generation_if_drifted(&active, observed_gen);
                guard.last_error = None;
                guard.noop_count = guard.noop_count.saturating_add(1);
                return ReloadOutcome::Unchanged {
                    revision: active.revision,
                    generation: observed_gen,
                };
            }
            return self.commit_snapshot(
                &mut guard,
                active.revision,
                observed_gen,
                None,
                None,
                default_load_report(),
            );
        };

        if active.raw_sha256.as_deref() == Some(entry.sha256.as_str()) {
            self.refresh_generation_if_drifted(&active, observed_gen);
            guard.last_error = None;
            guard.noop_count = guard.noop_count.saturating_add(1);
            return ReloadOutcome::Unchanged {
                revision: active.revision,
                generation: observed_gen,
            };
        }

        let report = load_config_from_bytes(&entry.bytes);
        if let Err(error) = validate_report(&report, observed_gen, Some(entry.sha256)) {
            return record_kept_error(&mut guard, active.revision, error);
        }

        self.commit_snapshot(
            &mut guard,
            active.revision,
            observed_gen,
            entry.modified,
            Some(entry.file_len),
            report,
        )
    }

    /// Runs periodic generation-aware reloads until `cancel` is triggered.
    pub async fn watch_until_cancelled(
        self: &Arc<Self>,
        poll_interval: Duration,
        cancel: CancellationToken,
    ) {
        let interval = poll_interval.max(MIN_WATCH_POLL_INTERVAL);
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await;
        loop {
            tokio::select! {
                biased;
                () = cancel.cancelled() => break,
                _ = ticker.tick() => {
                    let state = Arc::clone(self);
                    let _ = tokio::task::spawn_blocking(move || state.reload_if_changed()).await;
                }
            }
        }
    }

    fn refresh_generation_if_drifted(
        &self,
        active: &Arc<LiveConfigSnapshot>,
        observed_gen: GenerationObservation,
    ) {
        if active.generation == observed_gen {
            return;
        }
        let mut updated = (**active).clone();
        updated.generation = observed_gen;
        let mut writer = self.current.write().unwrap_or_else(PoisonError::into_inner);
        *writer = Arc::new(updated);
    }

    fn commit_snapshot(
        &self,
        guard: &mut ReloadBookkeeping,
        previous_revision: u64,
        generation: GenerationObservation,
        modified: Option<SystemTime>,
        file_len: Option<u64>,
        report: LoadReport,
    ) -> ReloadOutcome {
        let next_revision = previous_revision.saturating_add(1);
        let next_snapshot = Arc::new(build_snapshot(
            next_revision,
            generation,
            modified,
            file_len,
            report,
        ));
        {
            let mut writer = self.current.write().unwrap_or_else(PoisonError::into_inner);
            *writer = next_snapshot;
        }
        guard.reload_count = guard.reload_count.saturating_add(1);
        guard.last_error = None;
        ReloadOutcome::Reloaded {
            previous_revision,
            revision: next_revision,
            generation,
        }
    }
}

fn default_load_report() -> LoadReport {
    let default_doc = default_config_doc();
    let view = extract_view(&default_doc, None);
    LoadReport {
        source: LoadSource::Default,
        error: None,
        warnings: Vec::new(),
        salvaged: Vec::new(),
        newer_version: None,
        raw_sha256: None,
        view,
        document: ConfigDocument::from_doc(default_doc),
    }
}

fn build_snapshot(
    revision: u64,
    generation: GenerationObservation,
    modified: Option<SystemTime>,
    file_len: Option<u64>,
    report: LoadReport,
) -> LiveConfigSnapshot {
    LiveConfigSnapshot {
        revision,
        generation,
        source: report.source,
        raw_sha256: report.raw_sha256,
        modified,
        file_len,
        view: report.view,
        document: report.document,
        warnings: report.warnings,
        salvaged: report.salvaged,
    }
}

fn record_kept_error(
    guard: &mut ReloadBookkeeping,
    revision: u64,
    error: ReloadError,
) -> ReloadOutcome {
    guard.error_count = guard.error_count.saturating_add(1);
    guard.last_error = Some(error.clone());
    ReloadOutcome::KeptLastKnownGood { revision, error }
}

/// Opens `config.json` once, validates file type and size from the open descriptor,
/// and reads at most `MAX_CONFIG_FILE_BYTES + 1` bytes. Distinguishes genuine absence
/// from a dangling symlink so broken links never silently reset live state to defaults.
fn read_config_entry(
    config_path: &Path,
    observed_generation: GenerationObservation,
) -> Result<Option<ReadConfigEntry>, ReloadError> {
    let file = match File::open(config_path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return match fs::symlink_metadata(config_path) {
                Ok(_) => Err(ReloadError {
                    kind: ReloadErrorKind::Io,
                    message: format!("{CONFIG_FILENAME} is a dangling symlink"),
                    observed_generation,
                    observed_sha256: None,
                }),
                Err(meta_err) if meta_err.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(meta_err) => Err(ReloadError {
                    kind: ReloadErrorKind::Io,
                    message: format!("failed to inspect {CONFIG_FILENAME}: {meta_err}"),
                    observed_generation,
                    observed_sha256: None,
                }),
            };
        }
        Err(err) => {
            return Err(ReloadError {
                kind: ReloadErrorKind::Io,
                message: format!("failed to open {CONFIG_FILENAME}: {err}"),
                observed_generation,
                observed_sha256: None,
            });
        }
    };

    let meta = file.metadata().map_err(|err| ReloadError {
        kind: ReloadErrorKind::Io,
        message: format!("failed to stat {CONFIG_FILENAME}: {err}"),
        observed_generation,
        observed_sha256: None,
    })?;
    if !meta.is_file() {
        return Err(ReloadError {
            kind: ReloadErrorKind::Io,
            message: format!("{CONFIG_FILENAME} is not a regular file"),
            observed_generation,
            observed_sha256: None,
        });
    }
    if meta.len() > MAX_CONFIG_FILE_BYTES {
        return Err(ReloadError {
            kind: ReloadErrorKind::Io,
            message: format!("{CONFIG_FILENAME} exceeds {MAX_CONFIG_FILE_BYTES} byte reload limit"),
            observed_generation,
            observed_sha256: None,
        });
    }

    let mut bytes = Vec::with_capacity(meta.len().min(MAX_CONFIG_FILE_BYTES) as usize);
    file.take(MAX_CONFIG_FILE_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|err| ReloadError {
            kind: ReloadErrorKind::Io,
            message: format!("failed to read {CONFIG_FILENAME}: {err}"),
            observed_generation,
            observed_sha256: None,
        })?;
    if (bytes.len() as u64) > MAX_CONFIG_FILE_BYTES {
        return Err(ReloadError {
            kind: ReloadErrorKind::Io,
            message: format!("{CONFIG_FILENAME} exceeds {MAX_CONFIG_FILE_BYTES} byte reload limit"),
            observed_generation,
            observed_sha256: None,
        });
    }

    let sha256 = sha256_hex(&bytes);
    let file_len = bytes.len() as u64;
    Ok(Some(ReadConfigEntry {
        bytes,
        sha256,
        modified: meta.modified().ok(),
        file_len,
    }))
}

fn validate_report(
    report: &LoadReport,
    observed_generation: GenerationObservation,
    observed_sha256: Option<String>,
) -> Result<(), ReloadError> {
    if let Some(newer) = &report.newer_version {
        return Err(newer_version_error(
            newer,
            observed_generation,
            observed_sha256,
        ));
    }
    if report.source == LoadSource::Fallback || report.error.is_some() {
        let message = report
            .error
            .clone()
            .unwrap_or_else(|| "config fell back to defaults".to_owned());
        let kind = classify_report_error(&message);
        return Err(ReloadError {
            kind,
            message,
            observed_generation,
            observed_sha256,
        });
    }
    Ok(())
}

fn newer_version_error(
    newer: &NewerConfigVersion,
    observed_generation: GenerationObservation,
    observed_sha256: Option<String>,
) -> ReloadError {
    let found = if newer.found.fract() == 0.0 && newer.found.abs() <= (i64::MAX as f64) {
        format!("{}", newer.found as i64)
    } else {
        format!("{}", newer.found)
    };
    ReloadError {
        kind: ReloadErrorKind::NewerVersion {
            field: newer.field.clone(),
            found,
            supported: newer.supported,
        },
        message: newer.message(CONFIG_FILENAME),
        observed_generation,
        observed_sha256,
    }
}

fn classify_report_error(message: &str) -> ReloadErrorKind {
    if message == "invalid_json" {
        ReloadErrorKind::CorruptJson
    } else if message.contains("config root must be a JSON object") {
        ReloadErrorKind::NotAnObject
    } else {
        ReloadErrorKind::SchemaInvalid
    }
}

fn generation_unavailable_message(busy: bool) -> String {
    if busy {
        "config-mutation.sqlite is locked by an active config writer".to_owned()
    } else {
        "config-mutation.sqlite is unreadable or corrupt".to_owned()
    }
}
