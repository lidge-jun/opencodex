//! Symlink-safe, `0600`, atomic raw-JSON persistence for `$OPENCODEX_HOME/config.json`
//! and sibling sidecar JSON files (`feature-safety.json`, `quota-resets.json`).
//!
//! Operates on `serde_json::Map<String, Value>` so unknown TypeScript config fields
//! are preserved verbatim and round-trip cleanly into TS `loadConfig()`.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Map, Value};

use crate::security::generate_csprng_hex_token;

const MAX_CONFIG_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// Highest `openaiProviderTierVersion` supported (`src/types/wire.ts`, `src/config/newer-version.ts`).
pub const SUPPORTED_OPENAI_PROVIDER_TIER_VERSION: u64 = 2;

#[derive(Debug, Clone, PartialEq)]
pub enum StoreError {
    NewerConfigVersion {
        field: &'static str,
        found: f64,
        supported: u64,
    },
    Unavailable(String),
    Busy(String),
    Io(String),
}

impl StoreError {
    pub fn message(&self) -> String {
        match self {
            Self::NewerConfigVersion {
                field,
                found,
                supported,
            } => format!(
                "config.json was written by newer version: {field} is {found}, and this OpenCodex supports up to {supported}. The file was not changed. Update OpenCodex to use it."
            ),
            Self::Unavailable(msg) | Self::Busy(msg) | Self::Io(msg) => msg.clone(),
        }
    }
}

/// Thread-safe, atomic raw-JSON store rooted at `$OPENCODEX_HOME`.
pub struct RawConfigStore {
    home: PathBuf,
    lock: Mutex<()>,
}

impl RawConfigStore {
    pub fn new(home: PathBuf) -> Self {
        Self {
            home,
            lock: Mutex::new(()),
        }
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn config_path(&self) -> PathBuf {
        self.home.join("config.json")
    }

    pub fn feature_safety_path(&self) -> PathBuf {
        self.home.join("feature-safety.json")
    }

    pub fn quota_resets_path(&self) -> PathBuf {
        self.home.join("quota-resets.json")
    }

    pub fn read_config(&self) -> Result<Map<String, Value>, StoreError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| StoreError::Busy("config store lock poisoned".to_owned()))?;
        read_json_object_locked(&self.config_path())
    }

    pub fn read_config_if_present(&self) -> Result<Option<Map<String, Value>>, StoreError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| StoreError::Busy("config store lock poisoned".to_owned()))?;
        let path = self.config_path();
        if !path.exists() {
            return Ok(None);
        }
        read_json_object_locked(&path).map(Some)
    }

    /// Atomically mutate `config.json` under the in-process lock, checking `configVersion`
    /// before applying edits and rolling back automatically if `mutator` returns `Err`.
    pub fn mutate_config<T, E, F>(&self, mutator: F) -> Result<Result<T, E>, StoreError>
    where
        F: FnOnce(&mut Map<String, Value>) -> Result<T, E>,
    {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| StoreError::Busy("config store lock poisoned".to_owned()))?;
        let path = self.config_path();
        let mut root = read_json_object_locked(&path)?;
        check_newer_config_version(&root)?;
        match mutator(&mut root) {
            Ok(val) => {
                write_json_object_atomic(&self.home, &path, &root)?;
                Ok(Ok(val))
            }
            Err(err) => Ok(Err(err)),
        }
    }

    pub fn read_sidecar_json(&self, path: &Path) -> Result<Map<String, Value>, StoreError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| StoreError::Busy("config store lock poisoned".to_owned()))?;
        read_json_object_locked(path)
    }

    pub fn mutate_sidecar_json<T, E, F>(
        &self,
        path: &Path,
        mutator: F,
    ) -> Result<Result<T, E>, StoreError>
    where
        F: FnOnce(&mut Map<String, Value>) -> Result<T, E>,
    {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| StoreError::Busy("config store lock poisoned".to_owned()))?;
        let mut root = read_json_object_locked(path)?;
        match mutator(&mut root) {
            Ok(val) => {
                let parent = path.parent().unwrap_or(&self.home);
                write_json_object_atomic(parent, path, &root)?;
                Ok(Ok(val))
            }
            Err(err) => Ok(Err(err)),
        }
    }
}

fn check_newer_config_version(root: &Map<String, Value>) -> Result<(), StoreError> {
    if let Some(found) = root
        .get("openaiProviderTierVersion")
        .and_then(Value::as_f64)
        && found.is_finite()
        && found > SUPPORTED_OPENAI_PROVIDER_TIER_VERSION as f64
    {
        return Err(StoreError::NewerConfigVersion {
            field: "openaiProviderTierVersion",
            found,
            supported: SUPPORTED_OPENAI_PROVIDER_TIER_VERSION,
        });
    }
    Ok(())
}

fn read_json_object_locked(path: &Path) -> Result<Map<String, Value>, StoreError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(StoreError::Unavailable(format!(
                    "{} must not be a symlink",
                    path.file_name().and_then(|n| n.to_str()).unwrap_or("file")
                )));
            }
            if !meta.file_type().is_file() {
                return Err(StoreError::Unavailable(
                    "target is not a regular file".to_owned(),
                ));
            }
            if meta.len() > MAX_CONFIG_FILE_BYTES {
                return Err(StoreError::Unavailable(
                    "file exceeds size limit".to_owned(),
                ));
            }
            let file = File::open(path).map_err(|e| StoreError::Io(e.to_string()))?;
            let fd_meta = file.metadata().map_err(|e| StoreError::Io(e.to_string()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if fd_meta.dev() != meta.dev() || fd_meta.ino() != meta.ino() {
                    return Err(StoreError::Unavailable(
                        "file changed during open (possible symlink race)".to_owned(),
                    ));
                }
            }
            if fd_meta.len() > MAX_CONFIG_FILE_BYTES {
                return Err(StoreError::Unavailable(
                    "file exceeds size limit".to_owned(),
                ));
            }
            let mut raw = Vec::new();
            file.take(MAX_CONFIG_FILE_BYTES + 1)
                .read_to_end(&mut raw)
                .map_err(|e| StoreError::Io(e.to_string()))?;
            if raw.len() as u64 > MAX_CONFIG_FILE_BYTES {
                return Err(StoreError::Unavailable(
                    "file exceeds size limit".to_owned(),
                ));
            }
            let val: Value = serde_json::from_slice(&raw)
                .map_err(|e| StoreError::Unavailable(format!("invalid JSON: {e}")))?;
            val.as_object().cloned().ok_or_else(|| {
                StoreError::Unavailable("config root must be a JSON object".to_owned())
            })
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Map::new()),
        Err(err) => Err(StoreError::Io(err.to_string())),
    }
}

fn write_json_object_atomic(
    dir: &Path,
    target: &Path,
    root: &Map<String, Value>,
) -> Result<(), StoreError> {
    if let Ok(meta) = fs::symlink_metadata(target)
        && meta.file_type().is_symlink()
    {
        return Err(StoreError::Unavailable(
            "refusing to overwrite symlink config file".to_owned(),
        ));
    }
    fs::create_dir_all(dir).map_err(|e| StoreError::Io(e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let suffix = generate_csprng_hex_token().map_err(|e| StoreError::Io(e.to_string()))?;
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config.json");
    let tmp_path = dir.join(format!(".{name}.tmp.{}", &suffix[..16]));
    let mut payload = serde_json::to_vec_pretty(&Value::Object(root.clone()))
        .map_err(|e| StoreError::Io(e.to_string()))?;
    payload.push(b'\n');

    let write_res: io::Result<()> = (|| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&tmp_path)?;
            file.write_all(&payload)?;
            file.sync_all()?;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }
        #[cfg(not(unix))]
        {
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&tmp_path)?;
            file.write_all(&payload)?;
            file.sync_all()?;
        }
        fs::rename(&tmp_path, target)?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(StoreError::Io(err.to_string()));
    }
    Ok(())
}

/// Read boolean feature flag `default_mode_request_user_input` from `[features]` table
/// in `$CODEX_HOME/config.toml` without touching `auth.json` or `codex-accounts.json`.
pub fn read_codex_feature_flag(codex_home: &Path, key: &str) -> Result<bool, StoreError> {
    let path = codex_home.join("config.toml");
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(StoreError::Unavailable(
                "config.toml must not be a symlink".to_owned(),
            ));
        }
        Ok(meta) if meta.len() > 2 * 1024 * 1024 => {
            return Err(StoreError::Unavailable(
                "config.toml exceeds size limit".to_owned(),
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(StoreError::Io(e.to_string())),
    }
    let text = fs::read_to_string(&path).map_err(|e| StoreError::Io(e.to_string()))?;
    let mut in_features = false;
    for raw_line in text.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_features = line.trim_matches(|c| c == '[' || c == ']').trim() == "features";
            continue;
        }
        if in_features
            && let Some((k, v)) = line.split_once('=')
            && k.trim() == key
        {
            return Ok(v.trim() == "true");
        }
    }
    Ok(false)
}
