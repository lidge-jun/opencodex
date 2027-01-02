//! Layer-2 order-preserving OpenCodex configuration reader and atomic writer.
#![forbid(unsafe_code)]

pub mod classify;
pub mod degrade;
pub mod document;
pub mod lock;
pub mod merge;
pub mod provenance;
pub mod salvage;
pub mod sanitize;
pub mod view;
pub mod write;

pub use classify::{
    ClassifyError, ConfigFieldEntry, ConfigFieldsLedger, DocumentClassification, FieldScope,
    FieldStatus,
};
pub use document::{
    CONFIG_FILENAME, ConfigDocument, ConfigReadError, DEFAULT_APP_OWNED_MEMORY_BUDGET_MB,
    DEFAULT_MANAGEMENT_USAGE_MAX_READ_BYTES, DEFAULT_PORT, MAX_APP_OWNED_MEMORY_BUDGET_MB,
    MIN_APP_OWNED_MEMORY_BUDGET_MB, NewerConfigVersion, OPENAI_PROVIDER_TIER_VERSION,
    check_newer_version, default_config_doc, merge_config_defaults, parse_config_bytes,
    read_config_file, sha256_hex,
};
pub use lock::{
    CONFIG_MUTATION_COMMIT_WAIT_MS, CONFIG_MUTATION_DB_FILENAME, ConfigLockError,
    ConfigMutationLock, GenerationObservation, observe_generation, with_config_mutation_lock,
};
pub use merge::{MergeError, MergeSummary, apply_merge_patch, apply_merge_patch_str};
pub use provenance::{CONFIG_REBASE_PROVENANCE_KEY, ConfigProvenance};
pub use salvage::{SalvageResult, salvage_config_doc, validate_required_structure};
pub use view::{
    ConfigView, EnvRef, LoadReport, LoadSource, ProviderView, classify_env_ref,
    diagnose_config_from_path, load_config_from_bytes, load_config_from_path, load_config_from_str,
};
pub use write::{
    WriteError, WriteOptions, WriteOutcome, atomic_write_if_changed, mutate_config_file,
    mutate_config_file_str, serialize_config_doc,
};
