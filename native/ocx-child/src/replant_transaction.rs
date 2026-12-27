//! The durable record of one replant's swap, beside the plant: written before the old plant is kept
//! aside, removed once the transaction proved the new build or restored the old one. Only one can
//! exist (the transaction lock serialises replants), and the next replant recovers it first.

use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use crate::build_identity::file_sha256;
use crate::platform::random_hex;
use crate::replant::OLD_PREFIX;

pub const TRANSACTION_RECORD: &str = ".ocx-child.replant-transaction";
const MAX_RECORD_BYTES: u64 = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Transaction {
    pub(crate) old: String,
    pub(crate) from: String,
    pub(crate) to: String,
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse(text: &str) -> Option<Transaction> {
    let field = |key: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(key))
            .map(str::to_owned)
    };
    let txn = Transaction {
        old: field("old=")?,
        from: field("from=")?,
        to: field("to=")?,
    };
    let old_ok = txn.old.strip_prefix(OLD_PREFIX).is_some_and(|id| {
        !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric())
    });
    (old_ok && is_hex64(&txn.from) && is_hex64(&txn.to)).then_some(txn)
}

/// The recorded swap, or None when there is no record. A record that cannot be read is an error,
/// never "nothing pending": it may be the only thing that names the build to go back to.
pub(crate) fn read_transaction(dir: &Path) -> Result<Option<Transaction>, String> {
    let path = dir.join(TRANSACTION_RECORD);
    let unreadable = |why: &str| format!("the replant record {} {why}", path.display());
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(unreadable(&format!("cannot be read: {e}"))),
        Ok(m) if !m.file_type().is_file() || m.len() >= MAX_RECORD_BYTES => {
            return Err(unreadable("is not a replant record"));
        }
        Ok(_) => {}
    }
    let text =
        fs::read_to_string(&path).map_err(|e| unreadable(&format!("cannot be read: {e}")))?;
    parse(&text)
        .map(Some)
        .ok_or_else(|| unreadable("is damaged"))
}

/// The last proven build kept aside, and the record that names it.
#[derive(Debug, Clone)]
pub(crate) struct Kept {
    pub(crate) old: PathBuf,
    pub(crate) txn: Transaction,
}

impl Kept {
    /// The copy is still the build the record names. Nothing else may go back into the plant.
    pub(crate) fn intact(&self) -> bool {
        file_sha256(&self.old).as_deref() == Some(self.txn.from.as_str())
    }
}

/// What an interrupted replant left: None when nothing (or nothing still worth keeping) is pending;
/// else the last proven build, still recorded until this run settles the swap. A record that cannot
/// be read, or whose old build is missing or damaged while the plant's build is not proven, is an
/// error and everything is kept. `proven` asks the running relay about the plant's build.
pub(crate) fn pending_swap(
    dir: &Path,
    current: &str,
    proven: impl FnOnce() -> bool,
) -> Result<Option<Kept>, String> {
    let Some(txn) = read_transaction(dir)? else {
        return Ok(None);
    };
    let kept = Kept {
        old: dir.join(&txn.old),
        txn,
    };
    // Either the swap never happened or was undone, or it is proven after all.
    let over = current == kept.txn.from;
    if !over && kept.intact() {
        return Ok(Some(kept));
    }
    let over = over || (current == kept.txn.to && proven());
    if !over {
        return Err(format!(
            "the recorded old build {} is missing or damaged",
            kept.old.display()
        ));
    }
    settle(dir, &kept)?;
    Ok(None)
}

/// The swap is over: forget it, then the old build. The copy goes only once the record is durably
/// gone, so an interruption leaves an unused file, never a record of a build that is gone.
pub(crate) fn settle(dir: &Path, kept: &Kept) -> Result<(), String> {
    clear_transaction(dir)?;
    let _ = fs::remove_file(&kept.old);
    Ok(())
}

/// Record a swap and keep the build it replaces, both on disk before the caller changes the plant.
/// After an interrupted swap the plant is not proven, so the build kept then stays the way back.
pub(crate) fn record_swap(
    dir: &Path,
    plant: &Path,
    from: &str,
    to: &str,
    pending: Option<&Kept>,
) -> Result<Kept, String> {
    let to = to.to_owned();
    if let Some(kept) = pending {
        let txn = Transaction {
            to,
            ..kept.txn.clone()
        };
        write_transaction(dir, &txn)?;
        return Ok(Kept {
            old: kept.old.clone(),
            txn,
        });
    }
    let name = format!("{OLD_PREFIX}{}", random_hex(8)?);
    let kept = Kept {
        old: dir.join(&name),
        txn: Transaction {
            old: name,
            from: from.to_owned(),
            to,
        },
    };
    let recorded = write_transaction(dir, &kept.txn).and_then(|()| {
        keep(plant, &kept.old)
            .and_then(|()| sync_dir(dir))
            .map_err(|e| format!("cannot keep the old plant: {e}"))?;
        if kept.intact() {
            Ok(())
        } else {
            Err("the kept copy of the old plant is damaged".to_owned())
        }
    });
    if let Err(e) = recorded {
        // The plant is still the old build.
        let _ = settle(dir, &kept);
        return Err(e);
    }
    Ok(kept)
}

/// A hard link, or a synced copy where links are unsupported.
fn keep(plant: &Path, old: &Path) -> io::Result<()> {
    fs::hard_link(plant, old).or_else(|_| {
        fs::copy(plant, old)?;
        fs::File::open(old)?.sync_all()
    })
}

pub(crate) fn write_transaction(dir: &Path, txn: &Transaction) -> Result<(), String> {
    let temp = dir.join(format!("{TRANSACTION_RECORD}.{}.tmp", random_hex(6)?));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| format!("cannot record the replant: {e}"))?;
    let body = format!("old={}\nfrom={}\nto={}\n", txn.old, txn.from, txn.to);
    let written = file
        .write_all(body.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if let Err(e) = written.and_then(|()| fs::rename(&temp, dir.join(TRANSACTION_RECORD))) {
        let _ = fs::remove_file(&temp);
        return Err(format!("cannot record the replant: {e}"));
    }
    sync_dir(dir).map_err(|e| format!("cannot record the replant: {e}"))
}

/// Remove the record. Succeeds only when that is on disk.
pub(crate) fn clear_transaction(dir: &Path) -> Result<(), String> {
    #[cfg(debug_assertions)]
    if crate::config::var("OCX_CHILD_TEST_REPLANT_KEEP_RECORD").as_deref() == Ok("1") {
        return Err("test hook: the replant record cannot be removed".to_owned());
    }
    match fs::remove_file(dir.join(TRANSACTION_RECORD)) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
        _ => sync_dir(dir),
    }
    .map_err(|e| format!("cannot remove the replant record: {e}"))
}

pub(crate) fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    return fs::File::open(dir)?.sync_all();
    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}
