//! Reading a small file that another program owns, without trusting its size or kind.

use std::fs::{File, Metadata, OpenOptions};
use std::io::{self, ErrorKind, Read};
use std::path::Path;

const MAX_TEXT_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileError {
    Missing,
    Unreadable,
    NotAFile,
    TooLarge,
    Changed,
}

/// Read a regular file of at most `limit` bytes that does not change meanwhile. Every check is
/// made on the open file, so replacing the path in between has no effect.
pub(crate) fn read_regular_file(path: &Path, limit: usize) -> Result<Vec<u8>, FileError> {
    let file = open(path).map_err(|err| match err.kind() {
        ErrorKind::NotFound => FileError::Missing,
        // Windows does not open a directory at all.
        _ if path.is_dir() => FileError::NotAFile,
        _ => FileError::Unreadable,
    })?;
    let stat = || file.metadata().map_err(|_| FileError::Unreadable);
    let before = stat()?;
    if !before.is_file() {
        return Err(FileError::NotAFile);
    }
    if before.len() > limit as u64 {
        return Err(FileError::TooLarge);
    }
    let mut bytes = Vec::new();
    // One byte over the limit tells a file that grew from one that is exactly full.
    (&file)
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| FileError::Unreadable)?;
    if bytes.len() > limit {
        return Err(FileError::TooLarge);
    }
    if fingerprint(&before) != fingerprint(&stat()?) || before.len() != bytes.len() as u64 {
        return Err(FileError::Changed);
    }
    Ok(bytes)
}

/// Like `tokio::fs::read_to_string`, for a regular file of at most [MAX_TEXT_BYTES].
pub(crate) async fn read_to_string(path: &Path) -> io::Result<String> {
    let path = path.to_path_buf();
    let bytes = tokio::task::spawn_blocking(move || read_regular_file(&path, MAX_TEXT_BYTES))
        .await?
        .map_err(|err| match err {
            FileError::Missing => ErrorKind::NotFound,
            _ => ErrorKind::InvalidData,
        })?;
    String::from_utf8(bytes).map_err(|_| ErrorKind::InvalidData.into())
}

fn open(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Opening a pipe would otherwise wait for a writer. Regular files ignore the flag.
        options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32);
    }
    options.open(path)
}

fn fingerprint(meta: &Metadata) -> impl PartialEq + use<> {
    #[cfg(unix)]
    let change = {
        use std::os::unix::fs::MetadataExt;
        (meta.ctime(), meta.ctime_nsec())
    };
    #[cfg(not(unix))]
    let change = ();
    (meta.len(), meta.modified().ok(), change)
}
