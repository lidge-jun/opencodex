use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub use crate::cli_command_fs::{atomic, check, private_dir, rc_acl_check, read_bytes, Result};
use crate::cli_command_fs::{
    io, lock, private_bytes, private_check, sync_dir, LockGuard, JOURNAL_LIMIT,
};

pub const RECORD_LIMIT: usize = 64 * 1024;

pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn absolute_for(s: &str, host: &str) -> bool {
    if s.chars().count() > 4096 || s.contains(['\0', '\n', '\r']) {
        return false;
    }
    let absolute = if host == "win32" {
        let b = s.as_bytes();
        (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'/' | b'\\'))
            || s.starts_with("\\\\")
            || s.starts_with("//")
    } else {
        s.starts_with('/')
    };
    absolute
        && !s
            .split(if host == "win32" {
                &['/', '\\'][..]
            } else {
                &['/'][..]
            })
            .any(|part| matches!(part, "." | ".."))
}

fn absolute(s: &str) -> bool {
    absolute_for(s, platform())
}

fn bundle_valid(b: &Bundle, host: &str) -> bool {
    b.platform == host
        && absolute_for(&b.app_executable, host)
        && absolute_for(&b.cli_executable, host)
        && !b.version.is_empty()
        && matches!(
            (host, b.kind.as_str()),
            ("darwin", "macos-app") | ("win32", "windows-install") | ("linux", "linux-deb")
        )
}

fn fingerprint(bytes: Option<&[u8]>) -> String {
    bytes.map(hash).unwrap_or_else(|| "absent".into())
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bundle {
    pub platform: String,
    pub app_executable: String,
    pub cli_executable: String,
    pub version: String,
    pub kind: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnedFile {
    pub kind: String,
    pub path: String,
    pub sha256: String,
    pub created: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RcFile {
    pub shell: String,
    pub path: String,
    pub block_sha256: String,
    pub created: bool,
    pub backup_path: Option<String>,
    pub result: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Posix {
    pub bin_directory: String,
    pub files: Vec<OwnedFile>,
    pub rc_files: Vec<RcFile>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Windows {
    pub key: String,
    pub value: String,
    pub entry: String,
    pub value_type: String,
    pub action: String,
    pub previous_before: Option<String>,
    pub previous_after: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    pub kind: String,
    pub path: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
    pub mode: u32,
    pub backup_path: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PendingChange {
    pub kind: String,
    pub path: String,
    pub mode: u32,
    pub backup_path: Option<String>,
    pub journal_file: String,
    pub before_sha256: String,
    pub after_sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Journal {
    pub operation: String,
    pub changes: Vec<PendingChange>,
    pub next: Box<Record>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JournalFile {
    version: u32,
    kind: String,
    path: String,
    mode: Option<u32>,
    before: Option<String>,
    after: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Record {
    pub version: u32,
    pub owner_id: String,
    pub install_id: String,
    pub generation: u64,
    pub enabled: bool,
    pub bundle: Option<Bundle>,
    pub posix: Option<Posix>,
    pub windows: Option<Windows>,
    #[serde(default)]
    pub notify_pending: bool,
    pub pending: Option<Journal>,
}

impl Record {
    pub fn fresh(bundle: Bundle) -> Self {
        let install_id = Uuid::new_v4().to_string();
        Self {
            version: 1,
            owner_id: Uuid::new_v4().to_string(),
            install_id,
            generation: 1,
            enabled: true,
            bundle: Some(bundle),
            posix: None,
            windows: None,
            notify_pending: false,
            pending: None,
        }
    }
}

// Desired targets authorize new writes; persisted rc ownership survives environment changes.
pub struct Store {
    pub root: PathBuf,
    pub rc_allowed: Vec<PathBuf>,
    _lock: LockGuard,
}

impl Store {
    #[cfg(all(test, unix))]
    pub(crate) fn lock_file_for_test(&self) -> &fs::File {
        &self._lock.file
    }

    #[cfg(test)]
    pub(crate) fn release_lock_for_test(&self) -> i32 {
        self._lock.release_for_test()
    }

    pub fn open(root: PathBuf, rc_allowed: Vec<PathBuf>) -> Result<Self> {
        // Inspect every existing private path before creating even the lock file.
        if fs::symlink_metadata(&root).is_ok() {
            private_check(&root, true, 0o700, true)?;
            for (name, directory, mode) in [
                ("bin", true, 0o700),
                ("journal", true, 0o700),
                ("backups", true, 0o700),
                ("cli.json", false, 0o600),
                ("cli.lock", false, 0o600),
                ("bin/ocx", false, 0o700),
                ("path.sh", false, 0o600),
            ] {
                let path = root.join(name);
                match fs::symlink_metadata(&path) {
                    Ok(_) => private_check(&path, directory, mode, false)?,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => return Err("private-acl-unsafe".into()),
                }
                if matches!(name, "journal" | "backups") {
                    for entry in io(fs::read_dir(&path))? {
                        private_check(&io(entry)?.path(), false, 0o600, false)?;
                    }
                }
            }
        }
        private_dir(&root)?;
        let guard = lock(&root)?;
        for name in ["bin", "backups", "journal"] {
            let path = root.join(name);
            if fs::symlink_metadata(&path).is_ok() {
                private_check(&path, true, 0o700, false)?;
            } else {
                private_dir(&path)?;
            }
        }
        let store = Self {
            root,
            rc_allowed,
            _lock: guard,
        };
        let record = store.read()?;
        store.clean_unreferenced(record.as_ref())?;
        Ok(store)
    }

    fn owned_path(&self, s: &str, r: &Record, next: &Record) -> bool {
        let p = Path::new(s);
        absolute(s)
            && (p == self.root.join("bin/ocx")
                || p == self.root.join("path.sh")
                || self.rc_allowed.iter().any(|r| r == p)
                || [r, next].iter().any(|r| {
                    r.posix
                        .as_ref()
                        .is_some_and(|v| v.rc_files.iter().any(|f| f.path == s))
                }))
    }

    fn backup_path(&self, s: &str) -> bool {
        absolute(s) && Path::new(s).parent() == Some(self.root.join("backups").as_path())
    }

    fn journal_path(&self, s: &str) -> bool {
        let p = Path::new(s);
        if !absolute(s)
            || p.parent() != Some(self.root.join("journal").as_path())
            || p.extension().and_then(|s| s.to_str()) != Some("json")
        {
            return false;
        }
        p.file_stem().and_then(|s| s.to_str()).is_some_and(|s| {
            let parts: Vec<_> = s.split('-').collect();
            let (g, i) = match parts.as_slice() {
                [g, i] => (*g, *i),
                [g, tx, i]
                    if tx.len() == 32
                        && tx
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
                {
                    (*g, *i)
                }
                _ => return false,
            };
            g.parse::<u64>()
                .is_ok_and(|n| n > 0 && n <= 9_007_199_254_740_991)
                && i.parse::<usize>().is_ok_and(|n| n < 32)
        })
    }

    fn clean_unreferenced(&self, record: Option<&Record>) -> Result<()> {
        let referenced: std::collections::HashSet<_> = record
            .and_then(|r| r.pending.as_ref())
            .map(|j| {
                j.changes
                    .iter()
                    .map(|c| Path::new(&c.journal_file))
                    .collect()
            })
            .unwrap_or_default();
        for entry in io(fs::read_dir(self.root.join("journal")))? {
            let entry = io(entry)?;
            let path = entry.path();
            if io(entry.file_type())?.is_file()
                && self.journal_path(&path.to_string_lossy())
                && !referenced.contains(path.as_path())
            {
                io(fs::remove_file(path))?;
            }
        }
        sync_dir(&self.root.join("journal"))
    }

    pub fn validate(&self, r: &Record, nested: bool) -> Result<()> {
        self.validate_for(r, nested, platform())
    }

    fn validate_for(&self, r: &Record, nested: bool, host: &str) -> Result<()> {
        let invalid = || "record-invalid".to_owned();
        if r.version != 1
            || Uuid::parse_str(&r.owner_id).is_err()
            || r.install_id.is_empty()
            || r.install_id.len() > 256
            || r.generation == 0
            || r.generation > 9_007_199_254_740_991
        {
            return Err(invalid());
        }
        if let Some(b) = &r.bundle {
            if !bundle_valid(b, host)
                || (b.platform == "win32" && r.posix.is_some())
                || (b.platform != "win32" && r.windows.is_some())
            {
                return Err(invalid());
            }
        } else if r.enabled || r.posix.is_some() || r.windows.is_some() {
            return Err(invalid());
        }
        if let Some(p) = &r.posix {
            self.validate_posix(p)?;
        }
        if let Some(w) = &r.windows {
            validate_windows(w)?;
        }
        if let Some(j) = &r.pending {
            self.validate_pending(r, j, nested, host)?;
        }
        Ok(())
    }

    fn validate_posix(&self, p: &Posix) -> Result<()> {
        let invalid = || "record-invalid".to_owned();
        if p.bin_directory != self.root.join("bin").to_string_lossy()
            || p.files.len() > 2
            || p.rc_files.len() > 16
        {
            return Err(invalid());
        }
        let mut paths = std::collections::HashSet::new();
        for f in &p.files {
            let expected = match f.kind.as_str() {
                "shim" => self.root.join("bin/ocx"),
                "path-helper" => self.root.join("path.sh"),
                _ => return Err(invalid()),
            };
            if Path::new(&f.path) != expected || !digest(&f.sha256) || !paths.insert(&f.path) {
                return Err(invalid());
            }
        }
        for f in &p.rc_files {
            if !matches!(f.shell.as_str(), "zsh" | "bash" | "fish")
                || !absolute(&f.path)
                || !paths.insert(&f.path)
                || !digest(&f.block_sha256)
                || f.result != "installed"
                || f.backup_path
                    .as_deref()
                    .is_some_and(|s| !self.backup_path(s))
            {
                return Err(invalid());
            }
        }
        Ok(())
    }

    fn validate_pending(&self, r: &Record, j: &Journal, nested: bool, host: &str) -> Result<()> {
        let invalid = || "record-invalid".to_owned();
        if nested
            || !matches!(j.operation.as_str(), "install" | "remove")
            || j.changes.len() > 32
            || j.next.pending.is_some()
            || r.owner_id != j.next.owner_id
            || r.install_id != j.next.install_id
            || r.enabled != j.next.enabled
            || j.next.generation != r.generation + 1
        {
            return Err(invalid());
        }
        self.validate_for(&j.next, true, host)?;
        let mut paths = std::collections::HashSet::new();
        let mut journals = std::collections::HashSet::new();
        for c in &j.changes {
            if !paths.insert(&c.path)
                || !journals.insert(&c.journal_file)
                || !self.journal_path(&c.journal_file)
                || ![&c.before_sha256, &c.after_sha256]
                    .iter()
                    .all(|s| *s == "absent" || digest(s))
                || c.backup_path
                    .as_deref()
                    .is_some_and(|s| !self.backup_path(s))
            {
                return Err(invalid());
            }
            match c.kind.as_str() {
                "file" if self.owned_path(&c.path, r, &j.next) && c.mode <= 0o777 => {}
                "registry-sz" | "registry-expand"
                    if host == "win32"
                        && c.path == "HKCU\\Environment\\Path"
                        && c.mode == 0
                        && c.backup_path.is_none() => {}
                _ => return Err(invalid()),
            }
        }
        Ok(())
    }

    pub fn read(&self) -> Result<Option<Record>> {
        let Some(b) = private_bytes(
            &self.root.join("cli.json"),
            RECORD_LIMIT,
            "record-too-large",
        )?
        else {
            return Ok(None);
        };
        let r: Record = serde_json::from_slice(&b).map_err(|_| "record-invalid")?;
        self.validate(&r, false)?;
        Ok(Some(r))
    }

    fn encoded(&self, r: &Record) -> Result<Vec<u8>> {
        self.validate(r, false)?;
        let b = serde_json::to_vec(r).map_err(|_| "record-invalid")?;
        if b.len() > RECORD_LIMIT {
            return Err("record-too-large".into());
        }
        Ok(b)
    }

    pub fn save(&self, r: &Record) -> Result<()> {
        let b = self.encoded(r)?;
        let p = self.root.join("cli.json");
        let old = private_bytes(&p, RECORD_LIMIT, "record-too-large")?;
        if old.as_deref() == Some(b.as_slice()) {
            return Ok(());
        }
        atomic(&p, old.as_deref(), &b, 0o600)
    }

    fn prepare(
        &self,
        current: &Record,
        mut next: Record,
        changes: &[Change],
        op: &str,
    ) -> Result<Record> {
        next.generation = current.generation + 1;
        next.pending = None;
        let registry_changed = changes.iter().any(|c| c.kind.starts_with("registry-"));
        next.notify_pending |= registry_changed || current.notify_pending;
        let txid = Uuid::new_v4().simple().to_string();
        let mut refs = Vec::new();
        let mut payloads = Vec::new();
        for (i, c) in changes.iter().enumerate() {
            let journal_file = self
                .root
                .join("journal")
                .join(format!("{}-{txid}-{i}.json", next.generation));
            let payload = JournalFile {
                version: 1,
                kind: c.kind.clone(),
                path: c.path.clone(),
                mode: (c.kind == "file").then_some(c.mode),
                before: c.before.as_ref().map(|b| STANDARD.encode(b)),
                after: c.after.as_ref().map(|b| STANDARD.encode(b)),
            };
            let bytes = serde_json::to_vec(&payload).map_err(|_| "journal-invalid")?;
            if bytes.len() > JOURNAL_LIMIT {
                return Err("rc-too-large".into());
            }
            refs.push(PendingChange {
                kind: c.kind.clone(),
                path: c.path.clone(),
                mode: c.mode,
                backup_path: c.backup_path.clone(),
                journal_file: journal_file.to_string_lossy().into_owned(),
                before_sha256: fingerprint(c.before.as_deref()),
                after_sha256: fingerprint(c.after.as_deref()),
            });
            payloads.push((journal_file, bytes));
        }
        let mut pending = current.clone();
        pending.notify_pending |= registry_changed;
        pending.pending = Some(Journal {
            operation: op.into(),
            changes: refs,
            next: Box::new(next),
        });
        // Validate all paths and the 64 KiB bound before creating any journal file.
        self.encoded(&pending)?;
        for (path, bytes) in payloads {
            let old = private_bytes(&path, JOURNAL_LIMIT, "journal-too-large")?;
            if old.as_deref().is_some_and(|old| old != bytes) {
                return Err("journal-conflict".into());
            }
            if old.is_none() {
                atomic(&path, None, &bytes, 0o600)?;
            }
        }
        sync_dir(&self.root.join("journal"))?;
        Ok(pending)
    }

    pub fn transact(
        &self,
        current: &mut Record,
        next: Record,
        changes: Vec<Change>,
        op: &str,
    ) -> Result<()> {
        if changes.is_empty() && *current == next {
            return Ok(());
        }
        let pending = self.prepare(current, next, &changes, op)?;
        self.save(&pending)?;
        *current = pending;
        self.recover(current)
    }

    fn load_change(&self, c: &PendingChange) -> Result<Change> {
        let bytes = private_bytes(
            Path::new(&c.journal_file),
            JOURNAL_LIMIT,
            "journal-too-large",
        )?
        .ok_or("journal-missing")?;
        let j: JournalFile = serde_json::from_slice(&bytes).map_err(|_| "journal-invalid")?;
        let decode = |s: Option<String>| {
            s.map(|s| STANDARD.decode(s).map_err(|_| "journal-invalid".to_owned()))
                .transpose()
        };
        let before = decode(j.before)?;
        let after = decode(j.after)?;
        if j.version != 1
            || j.kind != c.kind
            || j.path != c.path
            || j.mode != (c.kind == "file").then_some(c.mode)
            || fingerprint(before.as_deref()) != c.before_sha256
            || fingerprint(after.as_deref()) != c.after_sha256
        {
            return Err("journal-digest-mismatch".into());
        }
        Ok(Change {
            kind: c.kind.clone(),
            path: c.path.clone(),
            before,
            after,
            mode: c.mode,
            backup_path: c.backup_path.clone(),
        })
    }

    pub fn recover(&self, current: &mut Record) -> Result<()> {
        self.recover_with(
            current,
            crate::cli_command_windows::read_change,
            crate::cli_command_windows::apply_change,
        )
    }

    fn recover_with(
        &self,
        current: &mut Record,
        mut read_registry: impl FnMut(&Change) -> Result<Option<Vec<u8>>>,
        mut write_registry: impl FnMut(&Change) -> Result<()>,
    ) -> Result<()> {
        self.validate(current, false)?;
        let Some(j) = current.pending.clone() else {
            return Ok(());
        };
        let wanted = (j.operation == "install") == current.enabled;
        if j.changes.iter().any(|c| c.kind.starts_with("registry-")) && !current.notify_pending {
            current.notify_pending = true;
            self.save(current)?;
        }
        // Replay wanted changes (before -> after) or roll back cancelled changes in reverse (after -> before).
        // Any third state or unverifiable journal halts while preserving pending state and backups.
        let mut changes = j
            .changes
            .iter()
            .map(|c| self.load_change(c))
            .collect::<Result<Vec<_>>>()?;
        if !wanted {
            changes.reverse();
        }
        for c in changes {
            if c.kind == "file" && !Path::new(&c.path).starts_with(&self.root) {
                rc_acl_check(Path::new(&c.path))?;
            }
            let (before, after) = if wanted {
                (&c.before, &c.after)
            } else {
                (&c.after, &c.before)
            };
            let found = if c.kind == "file" {
                read_bytes(Path::new(&c.path))?
            } else {
                read_registry(&c)?
            };
            if found == *after {
                continue;
            }
            if found != *before {
                return Err("journal-conflict".into());
            }
            if wanted {
                if let (Some(name), Some(bytes)) = (&c.backup_path, &c.before) {
                    let p = Path::new(name);
                    if let Some(old) = private_bytes(p, JOURNAL_LIMIT, "backup-too-large")? {
                        if old != *bytes {
                            return Err("backup-conflict".into());
                        }
                    } else {
                        atomic(p, None, bytes, 0o600)?;
                    }
                }
            }
            if c.kind == "file" {
                let p = Path::new(&c.path);
                if !p.starts_with(&self.root) {
                    rc_acl_check(p)?;
                }
                if let Some(b) = after {
                    atomic(p, before.as_deref(), b, c.mode)?;
                } else {
                    if read_bytes(p)? != *before {
                        return Err("concurrent-edit".into());
                    }
                    io(fs::remove_file(p))?;
                    sync_dir(p.parent().ok_or("unsafe-file")?)?;
                }
            } else {
                // Ensure legacy pending records acquire broadcast debt before replay/rollback writes.
                if !current.notify_pending {
                    current.notify_pending = true;
                    self.save(current)?;
                }
                let mut step = c.clone();
                step.before = before.clone();
                step.after = after.clone();
                write_registry(&step)?;
            }
        }
        let mut settled = if wanted { *j.next } else { current.clone() };
        settled.pending = None;
        settled.notify_pending |= current.notify_pending;
        settled.generation = current.generation + 1;
        self.save(&settled)?;
        *current = settled;
        for c in j.changes {
            io(fs::remove_file(c.journal_file))?;
        }
        sync_dir(&self.root.join("journal"))
    }

    pub fn notify_with(
        &self,
        current: &mut Record,
        broadcast: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        if current.notify_pending {
            broadcast()?;
            let mut settled = current.clone();
            settled.notify_pending = false;
            self.save(&settled)?;
            *current = settled;
        }
        Ok(())
    }

    pub fn journal_issues(&self, r: &Record) -> Vec<String> {
        let referenced: std::collections::HashSet<_> = r
            .pending
            .as_ref()
            .map(|j| j.changes.iter().map(|c| c.journal_file.as_str()).collect())
            .unwrap_or_default();
        let orphan = fs::read_dir(self.root.join("journal"))
            .map(|v| {
                v.filter_map(|e| e.ok())
                    .any(|e| !referenced.contains(e.path().to_string_lossy().as_ref()))
            })
            .unwrap_or(true);
        if orphan {
            vec!["orphan-journal".into()]
        } else {
            Vec::new()
        }
    }
}

fn validate_windows(w: &Windows) -> Result<()> {
    if w.key != "HKCU\\Environment"
        || w.value != "Path"
        || !absolute_for(&w.entry, "win32")
        || w.entry.contains(';')
        || !matches!(w.value_type.as_str(), "REG_SZ" | "REG_EXPAND_SZ")
        || !matches!(w.action.as_str(), "inserted" | "moved-existing")
        || [&w.previous_before, &w.previous_after].iter().any(|s| {
            s.as_ref()
                .is_some_and(|s| s.contains([';', '\0', '\r', '\n']))
        })
    {
        return Err("record-invalid".into());
    }
    Ok(())
}

#[cfg(test)]
#[path = "cli_command_record_tests.rs"]
pub(crate) mod tests;
