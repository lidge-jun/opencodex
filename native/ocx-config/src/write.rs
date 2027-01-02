use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use ocx_wire::JsonDoc;

use crate::document::{
    CONFIG_FILENAME, ConfigReadError, check_newer_version, default_config_doc, read_config_file,
    sha256_hex,
};
use crate::lock::{ConfigLockError, ConfigMutationLock};
use crate::merge::{MergeError, apply_merge_patch};
use crate::provenance::ConfigProvenance;

static ATOMIC_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WriteOptions {
    /// Update `configRebaseProvenance` when top-level keys are deleted or re-added.
    pub record_provenance: bool,
    /// Initialize from TS defaults if `config.json` does not exist yet.
    pub create_if_missing: bool,
    /// Refuse writes when existing `config.json` has `openaiProviderTierVersion` above supported.
    pub validate_not_newer: bool,
}

impl Default for WriteOptions {
    fn default() -> Self {
        Self {
            record_provenance: false,
            create_if_missing: false,
            validate_not_newer: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteOutcome {
    Unchanged {
        generation: u64,
        sha256: String,
    },
    Written {
        generation: u64,
        sha256: String,
        bytes_written: usize,
    },
}

impl WriteOutcome {
    pub fn changed(&self) -> bool {
        matches!(self, Self::Written { .. })
    }

    pub fn generation(&self) -> u64 {
        match self {
            Self::Unchanged { generation, .. } | Self::Written { generation, .. } => *generation,
        }
    }

    pub fn sha256(&self) -> &str {
        match self {
            Self::Unchanged { sha256, .. } | Self::Written { sha256, .. } => sha256,
        }
    }
}

#[derive(Debug)]
pub enum WriteError {
    Lock(ConfigLockError),
    Read(ConfigReadError),
    Merge(MergeError),
    MissingFile(PathBuf),
    SymlinkUnresolvable(PathBuf),
    Io(io::Error),
}

impl WriteError {
    pub fn is_lock_busy(&self) -> bool {
        matches!(self, Self::Lock(err) if err.is_busy())
    }

    pub fn http_status(&self) -> u16 {
        match self {
            Self::Lock(err) => err.http_status(),
            Self::Read(ConfigReadError::NewerVersion(_))
            | Self::Merge(MergeError::NewerVersion(_)) => 409,
            Self::Merge(MergeError::InvalidPatchJson(_) | MergeError::PatchNotAnObject) => 400,
            Self::MissingFile(_) => 404,
            Self::Read(_) | Self::Merge(_) | Self::SymlinkUnresolvable(_) | Self::Io(_) => 500,
        }
    }

    pub fn retry_after_secs(&self) -> Option<u32> {
        match self {
            Self::Lock(err) => err.retry_after_secs(),
            _ => None,
        }
    }

    pub fn retry_after_header(&self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Lock(err) => err.retry_after_header(),
            _ => None,
        }
    }
}

impl From<ConfigLockError> for WriteError {
    fn from(err: ConfigLockError) -> Self {
        Self::Lock(err)
    }
}

impl From<ConfigReadError> for WriteError {
    fn from(err: ConfigReadError) -> Self {
        Self::Read(err)
    }
}

impl From<MergeError> for WriteError {
    fn from(err: MergeError) -> Self {
        Self::Merge(err)
    }
}

impl From<io::Error> for WriteError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

impl fmt::Display for WriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Lock(err) => write!(f, "{err}"),
            Self::Read(err) => write!(f, "{err}"),
            Self::Merge(err) => write!(f, "{err}"),
            Self::MissingFile(path) => write!(f, "config file does not exist: {}", path.display()),
            Self::SymlinkUnresolvable(path) => {
                write!(
                    f,
                    "refusing to replace unresolvable symlink: {}",
                    path.display()
                )
            }
            Self::Io(err) => write!(f, "config write IO error: {err}"),
        }
    }
}

impl std::error::Error for WriteError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Lock(err) => Some(err),
            Self::Read(err) => Some(err),
            Self::Merge(err) => Some(err),
            Self::Io(err) => Some(err),
            Self::MissingFile(_) | Self::SymlinkUnresolvable(_) => None,
        }
    }
}

/// Canonical 2-space pretty JSON + trailing newline matching `persistConfigUnlocked()`.
pub fn serialize_config_doc(doc: &JsonDoc) -> String {
    format!("{}\n", doc.to_json_string_pretty("  "))
}

/// Resolves a write target through any symlink so dotfile links survive atomic rename.
fn resolve_write_target(path: &Path) -> Result<PathBuf, WriteError> {
    match fs::canonicalize(path) {
        Ok(real) => Ok(real),
        Err(_) => match fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                Err(WriteError::SymlinkUnresolvable(path.to_path_buf()))
            }
            Ok(_) => Ok(path.to_path_buf()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(path.to_path_buf()),
            Err(err) => Err(WriteError::Io(err)),
        },
    }
}

/// Atomically writes `next_bytes` to `path` via temp-file + `sync_all` + rename only if bytes differ.
/// Returns `Ok(false)` without touching the file or its mtime when existing bytes are identical.
pub fn atomic_write_if_changed(path: &Path, next_bytes: &[u8]) -> Result<bool, WriteError> {
    let target = resolve_write_target(path)?;

    match fs::read(&target) {
        Ok(existing) if existing == next_bytes => return Ok(false),
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(WriteError::Io(err)),
    }

    let parent = target.parent().ok_or_else(|| {
        WriteError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "target path has no parent directory",
        ))
    })?;
    if !parent.exists() {
        fs::create_dir_all(parent)?;
    }

    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(CONFIG_FILENAME);
    let temp_path = create_and_sync_temp(parent, file_name, next_bytes)?;

    if let Err(err) = fs::rename(&temp_path, &target) {
        let _ = fs::remove_file(&temp_path);
        return Err(WriteError::Io(err));
    }

    sync_parent_dir_best_effort(parent);
    Ok(true)
}

fn create_and_sync_temp(
    parent: &Path,
    file_name: &str,
    bytes: &[u8],
) -> Result<PathBuf, WriteError> {
    let pid = std::process::id();
    for _ in 0..16 {
        let seq = ATOMIC_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let temp_path = parent.join(format!(".{file_name}.tmp.{pid}.{seq}"));
        let open_result = open_private_new(&temp_path);
        let mut file = match open_result {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(WriteError::Io(err)),
        };

        let write_result = (|| -> io::Result<()> {
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(())
        })();
        drop(file);

        if let Err(err) = write_result {
            let _ = fs::remove_file(&temp_path);
            return Err(WriteError::Io(err));
        }
        return Ok(temp_path);
    }

    Err(WriteError::Io(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate unique temp file name",
    )))
}

fn open_private_new(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn sync_parent_dir_best_effort(parent: &Path) {
    #[cfg(unix)]
    {
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = parent;
    }
}

/// Acquires the TS-compatible `config-mutation.sqlite` lock (immediate fail on contention),
/// applies a surgical RFC 7396 merge patch via `ocx_wire::JsonDoc`, skips rewriting on no-op,
/// and commits atomically with `fsync` + rename + `config_generation` bump.
pub fn mutate_config_file(
    home_dir: &Path,
    patch: &JsonDoc,
    options: WriteOptions,
) -> Result<WriteOutcome, WriteError> {
    let lock = ConfigMutationLock::acquire(home_dir)?;
    let config_path = home_dir.join(CONFIG_FILENAME);

    let mut doc = match read_config_file(&config_path) {
        Ok(Some(existing)) => existing.into_doc(),
        Ok(None) if options.create_if_missing => default_config_doc(),
        Ok(None) => return Err(WriteError::MissingFile(config_path)),
        Err(err) => return Err(WriteError::Read(err)),
    };

    if options.validate_not_newer
        && let Some(newer) = check_newer_version(&doc)
    {
        return Err(WriteError::Read(ConfigReadError::NewerVersion(newer)));
    }

    let mut provenance = if options.record_provenance {
        Some(ConfigProvenance::from_doc(&doc))
    } else {
        None
    };

    apply_merge_patch(&mut doc, patch)?;

    if let Some(ref mut prov) = provenance {
        prov.record_patch_intent(patch);
        prov.apply_to_doc(&mut doc);
    }

    let serialized = serialize_config_doc(&doc);
    let next_bytes = serialized.as_bytes();
    let digest = sha256_hex(next_bytes);

    let written = atomic_write_if_changed(&config_path, next_bytes)?;
    if written {
        let generation = lock.bump_generation()?;
        lock.commit()?;
        Ok(WriteOutcome::Written {
            generation,
            sha256: digest,
            bytes_written: next_bytes.len(),
        })
    } else {
        let generation = lock.read_generation()?;
        lock.commit()?;
        Ok(WriteOutcome::Unchanged {
            generation,
            sha256: digest,
        })
    }
}

pub fn mutate_config_file_str(
    home_dir: &Path,
    patch_json: &str,
    options: WriteOptions,
) -> Result<WriteOutcome, WriteError> {
    let patch = JsonDoc::parse_str(patch_json).map_err(MergeError::InvalidPatchJson)?;
    mutate_config_file(home_dir, &patch, options)
}
