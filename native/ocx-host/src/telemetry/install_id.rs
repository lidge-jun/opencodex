use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use serde_json::json;
use sha2::{Digest, Sha256};

use crate::security::{generate_csprng_hex_token, generate_uuid_v4};
use crate::telemetry::{
    atomic_write_no_follow, create_private_file_exclusive, ensure_private_dir, format_iso_utc_ms,
    now_epoch_ms, parse_iso_timestamp_ms, read_regular_file_no_follow, sync_parent_dir,
};

pub const TELEMETRY_ID_FILE: &str = "telemetry-id.json";
pub const MAX_TELEMETRY_ID_BYTES: u64 = 1024;
const PUBLISHED_READ_ATTEMPTS: usize = 50;
const PUBLISHED_READ_INTERVAL: Duration = Duration::from_millis(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetryInstallIdentity {
    pub install_id: String,
    pub created_at: String,
    pub first_report_sent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsureInstallIdResult {
    pub identity: TelemetryInstallIdentity,
    pub freshly_created: bool,
}

pub fn telemetry_id_path(config_dir: &Path) -> PathBuf {
    config_dir.join(TELEMETRY_ID_FILE)
}

pub fn is_valid_uuid_v4(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if b != b'-' {
                    return false;
                }
            }
            14 => {
                if b != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(b, b'8' | b'9' | b'a' | b'b' | b'A' | b'B') {
                    return false;
                }
            }
            _ => {
                if !b.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

fn parse_telemetry_id(text: &str) -> Option<TelemetryInstallIdentity> {
    let raw: serde_json::Value = serde_json::from_str(text).ok()?;
    let obj = raw.as_object()?;
    if obj.get("version").and_then(serde_json::Value::as_u64) != Some(1) {
        return None;
    }
    let install_id = obj.get("installId").and_then(serde_json::Value::as_str)?;
    let created_at = obj.get("createdAt").and_then(serde_json::Value::as_str)?;
    if !is_valid_uuid_v4(install_id) || parse_iso_timestamp_ms(created_at).is_none() {
        return None;
    }
    let first_report_sent = obj
        .get("firstReportSent")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    Some(TelemetryInstallIdentity {
        install_id: install_id.to_ascii_lowercase(),
        created_at: created_at.to_owned(),
        first_report_sent,
    })
}

fn serialize_telemetry_id(identity: &TelemetryInstallIdentity) -> String {
    let value = json!({
        "version": 1,
        "installId": identity.install_id,
        "createdAt": identity.created_at,
        "firstReportSent": identity.first_report_sent,
    });
    format!("{value}\n")
}

pub fn read_telemetry_install_id(config_dir: &Path) -> Option<TelemetryInstallIdentity> {
    let path = telemetry_id_path(config_dir);
    let (text, _) = read_regular_file_no_follow(&path, MAX_TELEMETRY_ID_BYTES).ok()??;
    parse_telemetry_id(&text)
}

fn adopt_published_identity(
    config_dir: &Path,
    path: &Path,
) -> io::Result<TelemetryInstallIdentity> {
    for attempt in 0..PUBLISHED_READ_ATTEMPTS {
        match fs::symlink_metadata(path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                    break;
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        if let Some(identity) = read_telemetry_install_id(config_dir) {
            return Ok(identity);
        }
        if attempt + 1 < PUBLISHED_READ_ATTEMPTS {
            thread::sleep(PUBLISHED_READ_INTERVAL);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "telemetry identity file is not a valid regular file; remove it to rotate the identity",
    ))
}

fn is_hard_link_fallback_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::PermissionDenied
            | io::ErrorKind::Unsupported
            | io::ErrorKind::CrossesDevices
    )
}

pub fn ensure_telemetry_install_id(config_dir: &Path) -> io::Result<EnsureInstallIdResult> {
    ensure_telemetry_install_id_at(config_dir, now_epoch_ms())
}

pub fn ensure_telemetry_install_id_at(
    config_dir: &Path,
    now_ms: i64,
) -> io::Result<EnsureInstallIdResult> {
    if let Some(existing) = read_telemetry_install_id(config_dir) {
        return Ok(EnsureInstallIdResult {
            identity: existing,
            freshly_created: false,
        });
    }
    ensure_private_dir(config_dir)?;
    let path = telemetry_id_path(config_dir);
    let present = match fs::symlink_metadata(&path) {
        Ok(_) => true,
        Err(err) if err.kind() == io::ErrorKind::NotFound => false,
        Err(err) => return Err(err),
    };
    if present {
        return Ok(EnsureInstallIdResult {
            identity: adopt_published_identity(config_dir, &path)?,
            freshly_created: false,
        });
    }

    let identity = TelemetryInstallIdentity {
        install_id: generate_uuid_v4()?.to_ascii_lowercase(),
        created_at: format_iso_utc_ms(now_ms),
        first_report_sent: false,
    };
    let content = serialize_telemetry_id(&identity);
    let suffix = generate_csprng_hex_token()?;
    let tmp = config_dir.join(format!(
        "{TELEMETRY_ID_FILE}.{}.{}.tmp",
        std::process::id(),
        &suffix[..12]
    ));

    let mut published = false;
    let link_outcome = (|| -> io::Result<Option<EnsureInstallIdResult>> {
        create_private_file_exclusive(&tmp, &content)?;
        match fs::hard_link(&tmp, &path) {
            Ok(()) => {
                published = true;
                Ok(None)
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                Ok(Some(EnsureInstallIdResult {
                    identity: adopt_published_identity(config_dir, &path)?,
                    freshly_created: false,
                }))
            }
            Err(err) if is_hard_link_fallback_error(&err) => Ok(None),
            Err(err) => Err(err),
        }
    })();
    let _ = fs::remove_file(&tmp);
    if let Some(adopted) = link_outcome? {
        return Ok(adopted);
    }

    if !published {
        match create_private_file_exclusive(&path, &content) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                return Ok(EnsureInstallIdResult {
                    identity: adopt_published_identity(config_dir, &path)?,
                    freshly_created: false,
                });
            }
            Err(err) => return Err(err),
        }
    }
    sync_parent_dir(&path);
    Ok(EnsureInstallIdResult {
        identity,
        freshly_created: true,
    })
}

pub fn mark_telemetry_first_report_sent(config_dir: &Path) -> io::Result<bool> {
    let Some(existing) = read_telemetry_install_id(config_dir) else {
        return Ok(false);
    };
    if existing.first_report_sent {
        return Ok(false);
    }
    let updated = TelemetryInstallIdentity {
        install_id: existing.install_id,
        created_at: existing.created_at,
        first_report_sent: true,
    };
    let path = telemetry_id_path(config_dir);
    atomic_write_no_follow(config_dir, &path, &serialize_telemetry_id(&updated))?;
    Ok(true)
}

pub fn delete_telemetry_install_id(config_dir: &Path) -> bool {
    let path = telemetry_id_path(config_dir);
    match fs::symlink_metadata(&path) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.file_type().is_file() => {
            fs::remove_file(&path).is_ok()
        }
        _ => false,
    }
}

pub fn compute_install_day_hash(install_id: &str, day: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(install_id.as_bytes());
    hasher.update(b":");
    hasher.update(day.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}
