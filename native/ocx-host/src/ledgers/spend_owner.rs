use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use crate::ledgers::fs_io::{SidecarLock, SidecarLockError, ensure_private_dir};

pub const SPEND_LEDGER_OWNER_LOCK_FILENAME: &str = "spend-ledger-owner.lock";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpendLedgerOwnerErrorCode {
    Busy,
    Unavailable,
    HomeConflict,
    NotHeld,
}

impl SpendLedgerOwnerErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Busy => "SPEND_LEDGER_OWNER_BUSY",
            Self::Unavailable => "SPEND_LEDGER_OWNER_UNAVAILABLE",
            Self::HomeConflict => "SPEND_LEDGER_OWNER_HOME_CONFLICT",
            Self::NotHeld => "SPEND_LEDGER_OWNER_NOT_HELD",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpendLedgerOwnerError {
    pub code: SpendLedgerOwnerErrorCode,
    pub message: String,
}

impl SpendLedgerOwnerError {
    pub fn new(code: SpendLedgerOwnerErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for SpendLedgerOwnerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for SpendLedgerOwnerError {}

struct ActiveOwner {
    home_key: String,
    home_dir: PathBuf,
    _lock: SidecarLock,
    references: usize,
    generation: u64,
}

#[derive(Default)]
struct RegistryInner {
    active: Option<ActiveOwner>,
    bound_home_key: Option<String>,
    generation_counter: u64,
}

/// Coordinates single-engine ownership of one `OPENCODEX_HOME` spend ledger.
/// Holds an OS-backed exclusive file lock (`File::try_lock()`) for the lifetime of active leases
/// and fences minted storage tokens with a monotonically increasing owner generation.
#[derive(Clone, Default)]
pub struct SpendLedgerOwnerRegistry {
    inner: Arc<Mutex<RegistryInner>>,
}

pub struct SpendLedgerOwnerLease {
    registry: SpendLedgerOwnerRegistry,
    generation: u64,
    released: bool,
}

#[derive(Clone)]
pub struct SpendLedgerStorage {
    registry: SpendLedgerOwnerRegistry,
    home_key: String,
    path: PathBuf,
    generation: u64,
}

fn canonical_home_identity(home_dir: &Path) -> Result<(String, PathBuf), SpendLedgerOwnerError> {
    ensure_private_dir(home_dir).map_err(|_| {
        SpendLedgerOwnerError::new(
            SpendLedgerOwnerErrorCode::Unavailable,
            "Spend-ledger ownership could not be established safely.",
        )
    })?;
    let canonical = fs::canonicalize(home_dir).map_err(|_| {
        SpendLedgerOwnerError::new(
            SpendLedgerOwnerErrorCode::Unavailable,
            "Spend-ledger ownership could not resolve state directory.",
        )
    })?;
    let key = canonical.to_string_lossy().into_owned();
    #[cfg(windows)]
    let key = key.to_lowercase();
    Ok((key, canonical))
}

fn lock_owner_file(home_dir: &Path) -> Result<SidecarLock, SpendLedgerOwnerError> {
    let lock_path = home_dir.join(SPEND_LEDGER_OWNER_LOCK_FILENAME);
    match SidecarLock::try_acquire(&lock_path) {
        Ok(lock) => Ok(lock),
        Err(SidecarLockError::Busy) => Err(SpendLedgerOwnerError::new(
            SpendLedgerOwnerErrorCode::Busy,
            "Another OpenCodex process already owns this spend ledger. Use a separate OPENCODEX_HOME for an independent instance.",
        )),
        Err(SidecarLockError::Io(_)) => Err(SpendLedgerOwnerError::new(
            SpendLedgerOwnerErrorCode::Unavailable,
            "Spend-ledger ownership could not be established safely.",
        )),
    }
}

impl SpendLedgerOwnerRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn global() -> &'static Self {
        static GLOBAL: OnceLock<SpendLedgerOwnerRegistry> = OnceLock::new();
        GLOBAL.get_or_init(SpendLedgerOwnerRegistry::new)
    }

    pub fn acquire(&self, home_dir: &Path) -> Result<SpendLedgerOwnerLease, SpendLedgerOwnerError> {
        let (home_key, canonical_dir) = canonical_home_identity(home_dir)?;
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(bound) = guard.bound_home_key.as_deref()
            && bound != home_key
        {
            return Err(SpendLedgerOwnerError::new(
                SpendLedgerOwnerErrorCode::HomeConflict,
                "This process already owns the spend ledger for a different state directory.",
            ));
        }
        if let Some(active) = guard.active.as_mut() {
            if active.home_key != home_key {
                return Err(SpendLedgerOwnerError::new(
                    SpendLedgerOwnerErrorCode::HomeConflict,
                    "This process already owns the spend ledger for a different state directory.",
                ));
            }
            active.references += 1;
            return Ok(SpendLedgerOwnerLease {
                registry: self.clone(),
                generation: active.generation,
                released: false,
            });
        }
        let lock = lock_owner_file(&canonical_dir)?;
        guard.generation_counter += 1;
        let generation = guard.generation_counter;
        guard.bound_home_key = Some(home_key.clone());
        guard.active = Some(ActiveOwner {
            home_key,
            home_dir: canonical_dir,
            _lock: lock,
            references: 1,
            generation,
        });
        Ok(SpendLedgerOwnerLease {
            registry: self.clone(),
            generation,
            released: false,
        })
    }

    pub fn current_generation(&self) -> u64 {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation_counter
    }

    pub fn is_held(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .is_some()
    }

    pub fn mint_storage(
        &self,
        file_name: &str,
    ) -> Result<SpendLedgerStorage, SpendLedgerOwnerError> {
        if file_name.is_empty()
            || file_name.contains('/')
            || file_name.contains('\\')
            || file_name == "."
            || file_name == ".."
        {
            return Err(SpendLedgerOwnerError::new(
                SpendLedgerOwnerErrorCode::Unavailable,
                "Spend-ledger storage could not be established safely.",
            ));
        }
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(active) = guard.active.as_ref() else {
            return Err(SpendLedgerOwnerError::new(
                SpendLedgerOwnerErrorCode::NotHeld,
                "Spend-ledger ownership is required before the shared ledger can be used.",
            ));
        };
        Ok(SpendLedgerStorage {
            registry: self.clone(),
            home_key: active.home_key.clone(),
            path: active.home_dir.join(file_name),
            generation: active.generation,
        })
    }

    fn assert_generation_held(
        &self,
        expected_home_key: &str,
        expected_generation: u64,
    ) -> Result<(), SpendLedgerOwnerError> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(active) = guard.active.as_ref() else {
            return Err(SpendLedgerOwnerError::new(
                SpendLedgerOwnerErrorCode::NotHeld,
                "Spend-ledger ownership is required before the shared ledger can be used.",
            ));
        };
        if active.home_key != expected_home_key || active.generation != expected_generation {
            return Err(SpendLedgerOwnerError::new(
                SpendLedgerOwnerErrorCode::NotHeld,
                "Spend-ledger ownership generation is stale.",
            ));
        }
        Ok(())
    }

    fn release_generation(&self, generation: u64) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let should_drop = match guard.active.as_mut() {
            Some(active) if active.generation == generation => {
                active.references = active.references.saturating_sub(1);
                active.references == 0
            }
            _ => false,
        };
        if should_drop {
            let _ = guard.active.take();
            guard.bound_home_key = None;
        }
    }
}

impl SpendLedgerOwnerLease {
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn release(mut self) {
        if !self.released {
            self.released = true;
            self.registry.release_generation(self.generation);
        }
    }
}

impl Drop for SpendLedgerOwnerLease {
    fn drop(&mut self) {
        if !self.released {
            self.released = true;
            self.registry.release_generation(self.generation);
        }
    }
}

impl SpendLedgerStorage {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn assert_owned(&self) -> Result<(), SpendLedgerOwnerError> {
        self.registry
            .assert_generation_held(&self.home_key, self.generation)
    }
}
