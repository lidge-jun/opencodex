//! The proof a bound detach leaves behind.

use std::path::{Path, PathBuf};

use crate::platform::{ensure_private_dir, write_private_atomic};

pub(crate) fn detach_receipt_path(opencodex_home: &Path, link_id: &str) -> PathBuf {
    opencodex_home
        .join("link-receipts")
        .join(format!("{link_id}.json"))
}

/// Durable, link-bound proof that `detach --expect-link` restored this Child, kept in
/// `$OPENCODEX_HOME/link-receipts/<link id>.json` after the child directory is gone, so a Home
/// whose answer was lost after the purge can still read it. It records the restore only: whether
/// the planted binary is gone is read from the binary itself. An attach of the same link removes
/// it under the lifecycle lock before it changes anything. Holds no credential.
pub(crate) fn write_detach_receipt(
    opencodex_home: &Path,
    link_id: &str,
    outcome: crate::journal::DetachOutcome,
) -> Result<(), String> {
    let path = detach_receipt_path(opencodex_home, link_id);
    if let Some(dir) = path.parent() {
        ensure_private_dir(dir)?;
    }
    let body = serde_json::json!({
        "schema": "ocx.child.detach-receipt/1",
        "linkId": link_id,
        "restored": true,
        "outcome": format!("{outcome:?}"),
    });
    write_private_atomic(&path, format!("{body}\n").as_bytes())
}
