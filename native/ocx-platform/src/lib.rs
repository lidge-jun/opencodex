//! Layer-1 cross-platform filesystem, path, permission, and durability primitives.
#![forbid(unsafe_code)]

pub mod fs;
pub mod paths;
pub mod time;

pub use fs::{
    atomic_write_private, ensure_no_symlink_components, ensure_not_symlink, ensure_private_dir,
    file_size, set_private_file_permissions, sha256_bytes, sha256_file, sha256_lf_normalized,
    sync_dir,
};
pub use paths::{
    OCX_DB_FILENAME, PlatformPathError, journal_path, ocx_db_backup_dir, ocx_db_conflicts_dir,
    ocx_db_path, shm_path, sqlite_file_uri, wal_path,
};
pub use time::{backup_timestamp_slug, now_unix_ms};
