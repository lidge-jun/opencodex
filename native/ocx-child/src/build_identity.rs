//! The running build's own identity: the release it was built for and the SHA-256 of the image
//! this process runs. \`OCX_PROTOCOL_COMPAT_VERSION\` stays the wire/CLI protocol answer; these
//! fields tell two builds of the same protocol apart (status --json, /healthz, replant).

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::platform::hex_encode;

/// The release this binary was built for. The release workflow sets OCX_CHILD_BUILD_VERSION at
/// compile time; a source build reports the crate version with a "+source" suffix.
pub const BUILD_VERSION: &str = match option_env!("OCX_CHILD_BUILD_VERSION") {
    Some(v) => v,
    None => concat!(env!("CARGO_PKG_VERSION"), "+source"),
};

/// Features a relay of this build advertises in /healthz.
pub const RELAY_FEATURES: &[&str] = &["shutdown-if-idle", "running-identity"];

const MAX_IMAGE_BYTES: u64 = 64 * 1024 * 1024;

/// Which file the running image came from, captured once at startup.
#[derive(Debug, Clone)]
pub struct RunningIdentity {
    /// SHA-256 of the running image, read from one open descriptor. None when unreadable.
    pub sha256: Option<String>,
    /// The path the process was launched from (Linux: without the " (deleted)" suffix).
    pub path: Option<PathBuf>,
    stamp: Option<FileStamp>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(not(unix))]
    len: u64,
    #[cfg(not(unix))]
    modified: Option<std::time::SystemTime>,
}

fn stamp_of(meta: &std::fs::Metadata) -> FileStamp {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        FileStamp {
            dev: meta.dev(),
            ino: meta.ino(),
        }
    }
    #[cfg(not(unix))]
    {
        FileStamp {
            len: meta.len(),
            modified: meta.modified().ok(),
        }
    }
}

/// Hash a file from an open descriptor, bounded; returns the digest and the descriptor's stamp.
fn hash_open(mut file: File) -> Option<(String, FileStamp)> {
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let stamp = stamp_of(&meta);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > MAX_IMAGE_BYTES {
            return None;
        }
        hasher.update(&buf[..n]);
    }
    Some((hex_encode(&hasher.finalize()), stamp))
}

/// SHA-256 of a regular file (never a symlink), bounded to the image size limit.
pub fn file_sha256(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    hash_open(File::open(path).ok()?).map(|(sha, _)| sha)
}

/// The launch path, with Linux's " (deleted)" marker removed.
fn launch_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    match exe.to_str().and_then(|p| p.strip_suffix(" (deleted)")) {
        Some(stripped) => Some(PathBuf::from(stripped)),
        None => Some(exe),
    }
}

impl RunningIdentity {
    /// Capture the running image. On Linux /proc/self/exe opens the mapped inode itself, so the
    /// digest is of the bytes running even if the path was already replaced; elsewhere the launch
    /// path is opened once and the digest and stamp come from that one descriptor.
    pub fn capture() -> Self {
        let path = launch_path();
        #[cfg(target_os = "linux")]
        let opened = File::open("/proc/self/exe").ok();
        #[cfg(not(target_os = "linux"))]
        let opened = path.as_deref().and_then(|p| File::open(p).ok());
        match opened.and_then(hash_open) {
            Some((sha, stamp)) => Self {
                sha256: Some(sha),
                path,
                stamp: Some(stamp),
            },
            None => Self {
                sha256: None,
                path,
                stamp: None,
            },
        }
    }

    /// True when the file at the launch path is no longer the image this process runs: removed,
    /// renamed over, or (where file identity is unavailable) changed in size or time.
    pub fn exe_replaced(&self) -> bool {
        let (Some(path), Some(stamp)) = (&self.path, &self.stamp) else {
            return false;
        };
        match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_file() => stamp_of(&meta) != *stamp,
            _ => true,
        }
    }

    /// The fields this build adds to /healthz, status --json and version --json.
    pub fn json_fields(&self) -> serde_json::Map<String, serde_json::Value> {
        let mut map = serde_json::Map::new();
        map.insert("buildVersion".into(), BUILD_VERSION.into());
        map.insert(
            "binarySha256".into(),
            self.sha256
                .clone()
                .map_or(serde_json::Value::Null, Into::into),
        );
        map
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_version_is_never_empty_and_source_builds_are_marked() {
        assert!(!BUILD_VERSION.is_empty());
        if option_env!("OCX_CHILD_BUILD_VERSION").is_none() {
            assert!(BUILD_VERSION.ends_with("+source"), "{BUILD_VERSION}");
        }
    }

    #[test]
    fn capture_hashes_the_test_binary_and_sees_no_replacement() {
        let id = RunningIdentity::capture();
        let sha = id.sha256.clone().expect("running image readable");
        assert_eq!(sha.len(), 64);
        let path = id.path.clone().unwrap();
        assert_eq!(file_sha256(&path).as_deref(), Some(sha.as_str()));
        assert!(!id.exe_replaced());
    }

    #[test]
    fn a_missing_launch_path_reads_as_replaced() {
        let mut id = RunningIdentity::capture();
        id.path = Some(std::env::temp_dir().join("ocx-child-identity-missing-file"));
        assert!(id.exe_replaced());
    }
}
