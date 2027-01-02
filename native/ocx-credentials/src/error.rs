use crate::wal::WalBlockReason;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CredentialError {
    #[error(
        "credential engine is read-only (expected {expected_engine}@{expected_generation}, found {actual_engine:?}@{actual_generation:?}): {reason}"
    )]
    ReadOnly {
        expected_engine: String,
        expected_generation: u64,
        actual_engine: Option<String>,
        actual_generation: Option<u64>,
        reason: String,
    },

    #[error("credential bundle lock timed out after {waited_ms}ms for grant {grant}")]
    LockTimeout { grant: String, waited_ms: u64 },

    #[error("retryable credential error ({code}): {message}")]
    Retryable { code: &'static str, message: String },

    #[error("credential WAL record for grant {grant} is blocked ({reason:?})")]
    WalBlocked {
        grant: String,
        reason: WalBlockReason,
    },

    #[error("credential WAL could not be persisted durably: {message}")]
    WalNotDurable { message: String },

    #[error("a credential WAL record already exists for grant {grant}")]
    RecordAlreadyExists { grant: String },

    #[error("credential grant {grant} is retired and must never be re-sent")]
    GrantRetired { grant: String },

    #[error("uncertain credential refresh outcome for grant {grant}: {message}")]
    UncertainOutcome { grant: String, message: String },

    #[error("terminal OAuth refusal for grant {grant} ({oauth_error:?}): {message}")]
    TerminalRefusal {
        grant: String,
        oauth_error: Option<String>,
        message: String,
    },

    #[error("credential account not found ({store}:{provider}/{account})")]
    AccountNotFound {
        store: String,
        provider: String,
        account: String,
    },

    #[error("credential generation CAS mismatch ({store}:{provider}/{account})")]
    GenerationMismatch {
        store: String,
        provider: String,
        account: String,
    },

    #[error("credential store unreadable ({path}): {message}")]
    StoreUnreadable { path: String, message: String },

    #[error("invalid credential input: {0}")]
    InvalidInput(String),

    #[error("credential I/O error: {0}")]
    Io(String),

    #[error("credential SQLite error: {0}")]
    Sqlite(String),
}

impl CredentialError {
    pub fn is_read_only(&self) -> bool {
        matches!(self, Self::ReadOnly { .. })
    }

    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::ReadOnly { .. }
                | Self::LockTimeout { .. }
                | Self::Retryable { .. }
                | Self::WalBlocked { .. }
                | Self::WalNotDurable { .. }
                | Self::StoreUnreadable { .. }
        )
    }

    pub fn requires_relogin(&self) -> bool {
        matches!(
            self,
            Self::TerminalRefusal { .. }
                | Self::UncertainOutcome { .. }
                | Self::GrantRetired { .. }
        )
    }

    pub fn http_status(&self) -> Option<u16> {
        match self {
            Self::ReadOnly { .. } | Self::LockTimeout { .. } | Self::Retryable { .. } => Some(503),
            Self::WalBlocked { .. } | Self::WalNotDurable { .. } | Self::StoreUnreadable { .. } => {
                Some(503)
            }
            Self::TerminalRefusal { .. }
            | Self::UncertainOutcome { .. }
            | Self::GrantRetired { .. } => Some(401),
            Self::AccountNotFound { .. } => Some(404),
            Self::GenerationMismatch { .. } | Self::RecordAlreadyExists { .. } => Some(409),
            Self::InvalidInput(_) => Some(400),
            Self::Io(_) | Self::Sqlite(_) => Some(500),
        }
    }
}
