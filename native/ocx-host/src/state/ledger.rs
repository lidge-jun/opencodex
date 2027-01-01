use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use super::overflow::Overflow;
use super::{MAX_USAGE_FILE_BYTES, UsageKind, UsageLogWriter, ZERO_SEND_LIMIT, needs_size_warning};

pub(super) fn acquire_usage_lock(
    mut attempt: impl FnMut() -> Result<(), fs::TryLockError>,
) -> std::io::Result<()> {
    let deadline = Instant::now() + Duration::from_millis(32);
    for delay_ms in [1, 2, 4, 8, 16] {
        match attempt() {
            Err(fs::TryLockError::WouldBlock) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                thread::sleep(Duration::from_millis(delay_ms).min(remaining));
            }
            result => return result.map_err(Into::into),
        }
    }
    attempt().map_err(Into::into)
}

#[cfg(test)]
pub(super) fn append_usage_line(
    file: &mut fs::File,
    line: &str,
    kind: UsageKind,
    zero_send_limit: u64,
    limit: u64,
) -> std::io::Result<()> {
    if !matches!(
        reserve(file, line, kind, zero_send_limit, limit)?,
        Slot::SkipMarker
    ) {
        writeln!(file, "{line}")?;
    }
    Ok(())
}

enum Slot {
    SkipMarker,
    Available,
    Last,
}

/// Keep the same locked handle from the size check through the append.
/// Finishing the preceding line never commits bytes from this request.
fn reserve(
    file: &mut fs::File,
    line: &str,
    kind: UsageKind,
    zero_send_limit: u64,
    limit: u64,
) -> std::io::Result<Slot> {
    acquire_usage_lock(|| file.try_lock())?;
    let length = file.metadata()?.len();
    let disk_limit = limit;
    let limit = match kind {
        UsageKind::Accounting => limit,
        UsageKind::Gap if needs_size_warning(length, zero_send_limit) => {
            return Ok(Slot::SkipMarker);
        }
        UsageKind::Gap | UsageKind::ZeroSend => zero_send_limit.min(limit),
    };
    let full = || match kind {
        UsageKind::ZeroSend => std::io::Error::other("usage log zero-send byte limit reached"),
        _ => std::io::Error::new(
            std::io::ErrorKind::FileTooLarge,
            "usage log byte limit reached",
        ),
    };
    if length >= limit {
        return Err(full());
    }
    crate::usage_store::terminate_unterminated_tail(file)?;
    let available = limit.saturating_sub(file.metadata()?.len());
    if line.len() as u64 >= available {
        return Err(full());
    }
    Ok(
        if limit == disk_limit && line.len() as u64 + 1 == available {
            Slot::Last
        } else {
            Slot::Available
        },
    )
}

impl UsageLogWriter {
    pub(super) fn spawn(home_dir: PathBuf) -> Self {
        Self::spawn_with_limits(home_dir, ZERO_SEND_LIMIT, MAX_USAGE_FILE_BYTES)
    }

    pub(super) fn spawn_with_limits(home_dir: PathBuf, zero_send_limit: u64, limit: u64) -> Self {
        let mut dir_created = false;
        let overflow = Arc::new(Overflow::new(home_dir.clone(), limit));
        Self::spawn_worker(Some(overflow.clone()), move |request_id, line, kind| {
            let mut prepare = || {
                if !dir_created {
                    fs::create_dir_all(&home_dir)?;
                    dir_created = true;
                }
                let mut file = crate::usage_store::open_usage_log(&home_dir.join("usage.jsonl"))?;
                let slot = reserve(&mut file, line, kind, zero_send_limit, limit)?;
                Ok::<_, std::io::Error>((file, slot))
            };
            let (mut file, slot) = prepare().map_err(|err| {
                if kind == UsageKind::Accounting && err.kind() == std::io::ErrorKind::FileTooLarge {
                    overflow.mark_full();
                }
                if kind == UsageKind::Accounting
                    && let Ok(entry) = serde_json::from_str(line)
                {
                    overflow.record(&entry);
                }
                format!("failed to prepare usage.jsonl for request_id={request_id}: {err}")
            })?;
            if matches!(slot, Slot::SkipMarker) {
                return Ok(());
            }
            writeln!(file, "{line}").map_err(|err| {
                format!("failed to write usage.jsonl for request_id={request_id}: {err}")
            })?;
            if matches!(slot, Slot::Last) {
                overflow.mark_full();
            }
            Ok(())
        })
    }
}
