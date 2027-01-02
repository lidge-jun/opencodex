use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::security::generate_csprng_hex_token;
use crate::state::unix_now_ms;

use super::SupervisorError;
pub use super::identity::{
    OwnerScope, ProcessObservation, compute_owner_scope, current_boot_id, init_pid_namespace_scope,
    is_valid_child_pid, is_valid_pid, is_valid_start_id, lockless_owner_filename, observe_process,
    provable_owner_scope, root_overlay_upperdir_from_mountinfo, same_pid_space, scope_digest,
    start_identity_of,
};

pub const REGISTRY_FILENAME: &str = "owned-processes.json";
pub const MAX_REGISTRY_BYTES: usize = 2 * 1024 * 1024;
pub const REGISTRY_SCHEMA_VERSION: u32 = 1;
pub const MAX_WRITER_EPOCH: u64 = (1u64 << 48) - 1;

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "dragonfly"
))]
const O_NOFOLLOW: i32 = 0x0100;
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "aarch64",
        target_arch = "arm",
        target_arch = "powerpc",
        target_arch = "powerpc64",
        target_arch = "m68k"
    )
))]
const O_NOFOLLOW: i32 = 0x8000;
#[cfg(any(
    all(
        any(target_os = "linux", target_os = "android"),
        not(any(
            target_arch = "aarch64",
            target_arch = "arm",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "m68k"
        ))
    ),
    target_os = "solaris",
    target_os = "illumos"
))]
const O_NOFOLLOW: i32 = 0x2_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChildKind {
    Cli,
    Acp,
    Ssh,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildRecord {
    pub role: String,
    pub engine: String,
    pub pid: u32,
    pub start_id: String,
    pub boot_id: Option<String>,
    pub owner_scope: OwnerScope,
    pub kind: ChildKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub home_id: String,
    pub writer_epoch: u64,
    pub owner_pid: u32,
    pub owner_start_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine_instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_nonce: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adapter_kind: Option<String>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

impl ChildRecord {
    pub fn validate(&self) -> Result<(), SupervisorError> {
        if self.extra.contains_key("released") {
            return Err(SupervisorError::InvalidRegistry(
                "child record must not contain released field".to_owned(),
            ));
        }
        if !is_valid_child_pid(self.pid) || !is_valid_pid(self.owner_pid) {
            return Err(SupervisorError::InvalidRegistry(
                "invalid child or owner PID".to_owned(),
            ));
        }
        if self.pid == self.owner_pid {
            return Err(SupervisorError::InvalidRegistry(
                "child PID must not equal owner PID".to_owned(),
            ));
        }
        if !is_valid_writer_epoch(self.writer_epoch) {
            return Err(SupervisorError::InvalidRegistry(
                "invalid writerEpoch".to_owned(),
            ));
        }
        if self.home_id.is_empty()
            || self.start_id.is_empty()
            || self.owner_start_id.is_empty()
            || self.role != "server"
            || (self.engine != "ts" && self.engine != "rust")
        {
            return Err(SupervisorError::InvalidRegistry(
                "invalid child record metadata".to_owned(),
            ));
        }
        Ok(())
    }

    pub fn same_identity(&self, other: &Self) -> bool {
        self.pid == other.pid
            && self.start_id == other.start_id
            && self.owner_pid == other.owner_pid
            && self.owner_start_id == other.owner_start_id
            && self.writer_epoch == other.writer_epoch
            && self.home_id == other.home_id
            && self.kind == other.kind
            && self.key == other.key
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryFile {
    pub schema: u32,
    pub children: Vec<ChildRecord>,
}

pub fn is_valid_writer_epoch(epoch: u64) -> bool {
    (1..=MAX_WRITER_EPOCH).contains(&epoch)
}

pub fn parse_registry(raw: Option<&str>) -> Result<Vec<ChildRecord>, SupervisorError> {
    let Some(text) = raw else {
        return Ok(Vec::new());
    };
    let parsed: RegistryFile = serde_json::from_str(text)
        .map_err(|e| SupervisorError::InvalidRegistry(format!("malformed child registry: {e}")))?;
    if parsed.schema != REGISTRY_SCHEMA_VERSION {
        return Err(SupervisorError::InvalidRegistry(format!(
            "unsupported child registry schema {}",
            parsed.schema
        )));
    }
    for record in &parsed.children {
        record.validate()?;
    }
    Ok(parsed.children)
}

pub fn serialize_registry(children: &[ChildRecord]) -> Result<String, SupervisorError> {
    let doc = RegistryFile {
        schema: REGISTRY_SCHEMA_VERSION,
        children: children.to_vec(),
    };
    let mut bytes = serde_json::to_string(&doc)
        .map_err(|e| SupervisorError::Io(format!("serialize child registry: {e}")))?;
    bytes.push('\n');
    if bytes.len() > MAX_REGISTRY_BYTES {
        return Err(SupervisorError::RegistryFull);
    }
    Ok(bytes)
}

pub fn read_registry_raw(path: &Path) -> Result<Option<String>, SupervisorError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(SupervisorError::Io(format!("stat child registry: {err}"))),
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(SupervisorError::InvalidRegistry(
            "child registry must be a regular non-symlink file".to_owned(),
        ));
    }
    if meta.len() > MAX_REGISTRY_BYTES as u64 {
        return Err(SupervisorError::InvalidRegistry(
            "child registry exceeds 2 MiB limit".to_owned(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(SupervisorError::InvalidRegistry(
                "child registry must not be hard-linked".to_owned(),
            ));
        }
    }

    let file = open_regular_nofollow(path)?;
    let fd_meta = file
        .metadata()
        .map_err(|e| SupervisorError::Io(format!("fstat child registry: {e}")))?;
    if !fd_meta.file_type().is_file() || fd_meta.len() > MAX_REGISTRY_BYTES as u64 {
        return Err(SupervisorError::InvalidRegistry(
            "child registry changed or exceeded size limit".to_owned(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fd_meta.dev() != meta.dev() || fd_meta.ino() != meta.ino() || fd_meta.nlink() != 1 {
            return Err(SupervisorError::InvalidRegistry(
                "child registry replaced during open".to_owned(),
            ));
        }
    }

    let mut buf = Vec::new();
    file.take(MAX_REGISTRY_BYTES as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|e| SupervisorError::Io(format!("read child registry: {e}")))?;
    if buf.len() > MAX_REGISTRY_BYTES {
        return Err(SupervisorError::InvalidRegistry(
            "child registry exceeds 2 MiB limit".to_owned(),
        ));
    }
    let text = String::from_utf8(buf).map_err(|_| {
        SupervisorError::InvalidRegistry("child registry is not valid UTF-8".to_owned())
    })?;
    Ok(Some(text))
}

fn open_regular_nofollow(path: &Path) -> Result<File, SupervisorError> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(O_NOFOLLOW);
    }
    opts.open(path)
        .map_err(|e| SupervisorError::Io(format!("open child registry: {e}")))
}

pub fn write_registry_atomic(
    home: &Path,
    target: &Path,
    content: &str,
) -> Result<(), SupervisorError> {
    if content.len() > MAX_REGISTRY_BYTES {
        return Err(SupervisorError::RegistryFull);
    }
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err(SupervisorError::InvalidRegistry(
                    "refusing to replace non-regular or symlinked child registry".to_owned(),
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() != 1 {
                    return Err(SupervisorError::InvalidRegistry(
                        "refusing to replace hard-linked child registry".to_owned(),
                    ));
                }
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(SupervisorError::Io(format!("stat target registry: {err}"))),
    }

    fs::create_dir_all(home)
        .map_err(|e| SupervisorError::Io(format!("ensure registry home dir: {e}")))?;
    let suffix = generate_csprng_hex_token()
        .map_err(|e| SupervisorError::Io(format!("generate registry temp suffix: {e}")))?;
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(REGISTRY_FILENAME);
    let tmp_path = home.join(format!(".{name}.tmp.{}", &suffix[..16]));

    let write_res: io::Result<()> = (|| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .custom_flags(O_NOFOLLOW)
                .open(&tmp_path)?;
            file.write_all(content.as_bytes())?;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            file.sync_all()?;
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&tmp_path)?;
            file.write_all(content.as_bytes())?;
            file.sync_all()?;
            Ok(())
        }
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(SupervisorError::Io(format!("write temp registry: {err}")));
    }
    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(SupervisorError::Io(format!("rename child registry: {err}")));
    }
    #[cfg(unix)]
    if let Ok(dir) = File::open(home) {
        let _ = dir.sync_all();
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct RegisterParams {
    pub pid: u32,
    pub start_id: String,
    pub kind: ChildKind,
    pub key: Option<String>,
    pub adapter_kind: Option<String>,
}

pub struct ChildRegistry {
    pub(crate) home: PathBuf,
    pub(crate) path: PathBuf,
    pub(crate) home_id: String,
    pub(crate) writer_epoch: u64,
    pub(crate) engine: String,
    pub(crate) engine_instance_id: String,
    pub(crate) owner_pid: u32,
    pub(crate) owner_start_id: Option<String>,
    pub(crate) own_boot_id: Option<String>,
    pub(crate) own_scope: OwnerScope,
    pub(crate) lock_unsupported: bool,
    pub(crate) last_written_bytes: Option<String>,
    pub(crate) children: Vec<ChildRecord>,
    pub(crate) unconfirmed: Vec<(ChildRecord, bool)>,
    pub(crate) blocked: bool,
}

impl ChildRegistry {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        home: PathBuf,
        home_id: String,
        writer_epoch: u64,
        engine: String,
        engine_instance_id: String,
        lock_unsupported: bool,
    ) -> Result<Self, SupervisorError> {
        if !is_valid_writer_epoch(writer_epoch) {
            return Err(SupervisorError::InvalidConfig(
                "writer_epoch must be in 1..2^48".to_owned(),
            ));
        }
        if home_id.is_empty() {
            return Err(SupervisorError::InvalidConfig(
                "home_id must not be empty".to_owned(),
            ));
        }
        if engine != "rust" && engine != "ts" {
            return Err(SupervisorError::InvalidConfig(
                "engine must be 'rust' or 'ts'".to_owned(),
            ));
        }
        let owner_pid = std::process::id();
        let raw_scope = compute_owner_scope();
        let own_scope = provable_owner_scope(&raw_scope).unwrap_or_else(OwnerScope::unprovable);
        let owner_start_id = start_identity_of(owner_pid);
        let own_boot_id = current_boot_id();

        let path = if lock_unsupported {
            let sid = owner_start_id.as_deref().unwrap_or("unknown");
            home.join(lockless_owner_filename(
                &own_scope,
                owner_pid,
                sid,
                own_boot_id.as_deref(),
                writer_epoch,
            )?)
        } else {
            home.join(REGISTRY_FILENAME)
        };

        Ok(Self {
            home,
            path,
            home_id,
            writer_epoch,
            engine,
            engine_instance_id,
            owner_pid,
            owner_start_id,
            own_boot_id,
            own_scope,
            lock_unsupported,
            last_written_bytes: None,
            children: Vec::new(),
            unconfirmed: Vec::new(),
            blocked: false,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn is_blocked(&self) -> bool {
        self.blocked
    }

    pub fn unconfirmed_count(&self) -> usize {
        self.unconfirmed.len()
    }

    pub fn tracked_records(&self) -> &[ChildRecord] {
        &self.children
    }

    pub fn block(&mut self) {
        self.blocked = true;
    }

    pub fn may_retire(&self, row: &ChildRecord) -> bool {
        row.home_id == self.home_id
            && row.writer_epoch < self.writer_epoch
            && same_pid_space(&row.owner_scope, &self.own_scope)
    }

    pub fn verify_unchanged_on_disk(&self) -> Result<(), SupervisorError> {
        let on_disk = read_registry_raw(&self.path)?;
        if on_disk != self.last_written_bytes {
            return Err(SupervisorError::RegistryReplaced);
        }
        Ok(())
    }

    pub fn save_children(&mut self, next: Vec<ChildRecord>) -> Result<(), SupervisorError> {
        let serialized = serialize_registry(&next)?;
        self.verify_unchanged_on_disk()?;
        if self.lock_unsupported && next.is_empty() {
            match fs::remove_file(&self.path) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => {
                    return Err(SupervisorError::Io(format!(
                        "remove lockless registry: {err}"
                    )));
                }
            }
            self.last_written_bytes = None;
            self.children = next;
            return Ok(());
        }
        write_registry_atomic(&self.home, &self.path, &serialized)?;
        self.last_written_bytes = Some(serialized);
        self.children = next;
        Ok(())
    }

    pub fn admit(&mut self, key: Option<&str>) -> Result<(), SupervisorError> {
        if self.blocked {
            return Err(SupervisorError::CleanupUnconfirmed);
        }
        self.verify_unchanged_on_disk()?;
        if !self.unconfirmed.is_empty() {
            self.retire_unconfirmed()?;
        }
        if let Some(target_key) = key {
            let live_dup = self.children.iter().any(|row| {
                row.key.as_deref() == Some(target_key)
                    && observe_process(row.pid, &row.start_id, &row.owner_scope, &self.own_scope)
                        != ProcessObservation::Exited
            });
            if live_dup {
                return Err(SupervisorError::DuplicateLiveKey(target_key.to_owned()));
            }
        }
        Ok(())
    }

    fn retire_unconfirmed(&mut self) -> Result<(), SupervisorError> {
        let mut waiting = false;
        for (row, proved) in &mut self.unconfirmed {
            if *proved {
                continue;
            }
            let can_retire = row.home_id == self.home_id
                && row.writer_epoch < self.writer_epoch
                && same_pid_space(&row.owner_scope, &self.own_scope);
            if can_retire
                && observe_process(row.pid, &row.start_id, &row.owner_scope, &self.own_scope)
                    == ProcessObservation::Exited
            {
                *proved = true;
            } else {
                waiting = true;
            }
        }
        if waiting {
            return Err(SupervisorError::CleanupUnconfirmed);
        }
        let retired: Vec<ChildRecord> = self.unconfirmed.iter().map(|(r, _)| r.clone()).collect();
        let remaining: Vec<ChildRecord> = self
            .children
            .iter()
            .filter(|row| !retired.iter().any(|gone| row.same_identity(gone)))
            .cloned()
            .collect();
        self.save_children(remaining)?;
        self.unconfirmed.clear();
        Ok(())
    }

    pub fn register_child(
        &mut self,
        params: RegisterParams,
    ) -> Result<ChildRecord, SupervisorError> {
        let Some(owner_start_id) = self.owner_start_id.clone() else {
            return Err(SupervisorError::IdentityUnavailable);
        };
        if !same_pid_space(&self.own_scope, &self.own_scope) {
            return Err(SupervisorError::IdentityUnavailable);
        }
        let record = ChildRecord {
            role: "server".to_owned(),
            engine: self.engine.clone(),
            pid: params.pid,
            start_id: params.start_id,
            boot_id: self.own_boot_id.clone(),
            owner_scope: self.own_scope.clone(),
            kind: params.kind,
            key: params.key,
            home_id: self.home_id.clone(),
            writer_epoch: self.writer_epoch,
            owner_pid: self.owner_pid,
            owner_start_id,
            engine_instance_id: Some(self.engine_instance_id.clone()),
            created_at_ms: Some(u64::try_from(unix_now_ms()).unwrap_or(0)),
            boot_nonce: self.own_boot_id.clone(),
            adapter_kind: params.adapter_kind,
            extra: BTreeMap::new(),
        };
        record.validate()?;
        let mut next = self.children.clone();
        next.push(record.clone());
        self.save_children(next)?;
        Ok(record)
    }

    pub fn unregister_child(&mut self, target: &ChildRecord) -> Result<(), SupervisorError> {
        if !self.children.iter().any(|r| r.same_identity(target)) {
            return Ok(());
        }
        let next: Vec<ChildRecord> = self
            .children
            .iter()
            .filter(|r| !r.same_identity(target))
            .cloned()
            .collect();
        if let Err(err) = self.save_children(next) {
            self.block();
            return Err(err);
        }
        Ok(())
    }
}
