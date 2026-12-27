use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::codex_settings::HomeCodexSettingsDocument;
use crate::persisted::{Shape, UnknownFields, put_unknown, take_unknown};
use crate::platform::{SecretBytes, SecretString, reject_symlink, write_private_atomic};
use crate::relay_auth::token_fingerprint_hex;

pub const CHILD_STATE_SCHEMA: &str = "ocx.child.state/1";
pub(crate) const CATALOG_FILENAME: &str = "opencodex-catalog.json";

#[derive(Debug, Clone)]
pub struct ChildPaths {
    pub opencodex_home: PathBuf,
    pub codex_home: PathBuf,
    pub child_dir: PathBuf,
    pub lock_file: PathBuf,
    pub state_file: PathBuf,
    pub key_file: PathBuf,
    pub routing_file: PathBuf,
    pub journal_file: PathBuf,
    pub rollback_file: PathBuf,
    pub rollback_routing_file: PathBuf,
    pub catalog_backup_file: PathBuf,
    /// Random owner id this OpenCodex home uses in a `CODEX_HOME` ownership record.
    pub owner_id_file: PathBuf,
}

impl ChildPaths {
    pub fn new(opencodex_home: PathBuf, codex_home: PathBuf) -> Self {
        let child_dir = opencodex_home.join("child");
        Self {
            lock_file: opencodex_home.join("child.lock"),
            state_file: child_dir.join("state.json"),
            key_file: child_dir.join("link-key"),
            routing_file: child_dir.join("codex-routing.json"),
            journal_file: child_dir.join("codex-journal.json"),
            rollback_file: child_dir.join("attach-rollback.json"),
            rollback_routing_file: child_dir.join("attach-rollback-routing.json"),
            catalog_backup_file: child_dir.join("last-catalog.json"),
            owner_id_file: child_dir.join("codex-home-owner-id"),
            opencodex_home,
            codex_home,
            child_dir,
        }
    }

    pub fn codex_config_path(&self) -> PathBuf {
        self.codex_home.join("config.toml")
    }

    pub fn codex_catalog_path(&self) -> PathBuf {
        self.codex_home.join(CATALOG_FILENAME)
    }

    pub fn codex_models_cache_path(&self) -> PathBuf {
        self.codex_home.join("models_cache.json")
    }

    /// Fixed lock serializing every ocx-child that writes this `CODEX_HOME`; never removed.
    pub fn codex_lock_path(&self) -> PathBuf {
        self.codex_home
            .join(crate::codex_home::CODEX_HOME_LOCK_FILE)
    }

    pub fn codex_owner_path(&self) -> PathBuf {
        self.codex_home
            .join(crate::codex_home::CODEX_HOME_OWNER_FILE)
    }
}

/// The settings document state.json keeps. The Home's answer is parsed strictly; this copy of it
/// also holds the fields a newer build saved, at any depth, and writes them back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredSettingsDocument {
    pub document: HomeCodexSettingsDocument,
    unknown: UnknownFields,
}

const STORED_SETTINGS_SHAPE: Shape = Shape(&[
    ("version", None),
    ("home", Some(&Shape(&[("name", None), ("version", None)]))),
    (
        "settings",
        Some(&Shape(&[
            ("fastMode", None),
            ("multiAgentMode", None),
            ("webSearchSidecarEnabled", None),
            (
                "subagentDefaults",
                Some(&Shape(&[("model", None), ("reasoningEffort", None)])),
            ),
        ])),
    ),
]);

impl From<HomeCodexSettingsDocument> for StoredSettingsDocument {
    fn from(document: HomeCodexSettingsDocument) -> Self {
        Self {
            document,
            unknown: UnknownFields::default(),
        }
    }
}

impl Serialize for StoredSettingsDocument {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.unknown.is_empty() {
            return self.document.serialize(serializer);
        }
        let mut value = serde_json::to_value(&self.document).map_err(serde::ser::Error::custom)?;
        put_unknown(&mut value, &self.unknown, &STORED_SETTINGS_SHAPE);
        value.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for StoredSettingsDocument {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut value = serde_json::Value::deserialize(deserializer)?;
        let unknown = take_unknown(&mut value, &STORED_SETTINGS_SHAPE);
        let document = serde_json::from_value(value).map_err(serde::de::Error::custom)?;
        Ok(Self { document, unknown })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedSettingsRecord {
    pub link_id: String,
    pub fetched_at: String,
    pub applied_at: String,
    pub applied_at_ms: u64,
    pub digest: String,
    pub document: StoredSettingsDocument,
    #[serde(flatten)]
    pub unknown: UnknownFields,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildStateV1 {
    pub schema: String,
    pub link_id: String,
    pub api_key_id: String,
    pub token_fingerprint: String,
    pub tunnel_port: u16,
    pub listen_port: u16,
    pub connected_at: String,
    pub catalog_fingerprint: String,
    pub catalog_synced_at: String,
    pub daemon_pid: Option<u32>,
    pub daemon_started_at_ms: Option<u64>,
    pub shutdown_secret: SecretString,
    pub parity_sequence: u64,
    pub pending_operation: Option<String>,
    pub applied_settings: Option<AppliedSettingsRecord>,
    /// Random nonce of the most recent daemon start. A lifecycle-started daemon serves only
    /// if this still names its generation and its parent sent the matching commit line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_generation: Option<String>,
    #[serde(flatten)]
    pub unknown: UnknownFields,
}

impl ChildStateV1 {
    /// This state replaces `previous`. When both are of the same link, what a newer build kept in
    /// the previous one stays.
    pub(crate) fn keep_unknown_of(&mut self, previous: &Self) {
        if self.link_id != previous.link_id {
            return;
        }
        self.unknown = previous.unknown.clone();
        if let (Some(now), Some(before)) = (&mut self.applied_settings, &previous.applied_settings)
        {
            now.unknown = before.unknown.clone();
            now.document.unknown = before.document.unknown.clone();
        }
    }
}

pub fn is_valid_daemon_generation(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Why state.json cannot be used. Every command that needs the state stops here and keeps the
/// file: it is the only record of what the Child is linked to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StateReadError {
    /// The file could not be read at all.
    Unreadable(String),
    /// A complete record of a version this build does not know.
    Unsupported(String),
    /// Not a child state record.
    Corrupt(String),
}

impl StateReadError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unreadable(_) => "child_state_unreadable",
            Self::Unsupported(_) => "child_state_unsupported",
            Self::Corrupt(_) => "child_state_corrupt",
        }
    }

    /// One line for a command that stops because of this: the code, the cause and the way out.
    pub fn refusal(&self, command: &str, path: &Path) -> String {
        let next = match self {
            Self::Unreadable(_) => "make it readable for this user, then try again",
            Self::Unsupported(_) => "use the ocx-child build that wrote it",
            Self::Corrupt(_) => {
                "restore it from a backup, or move it aside and attach this Child again"
            }
        };
        format!(
            "ocx-child-conflict:{}: {command} refused: {self}; {} was kept: {next}.",
            self.code(),
            path.display()
        )
    }
}

impl std::fmt::Display for StateReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unreadable(why) | Self::Corrupt(why) => f.write_str(why),
            Self::Unsupported(schema) => write!(f, "unsupported schema: {schema}"),
        }
    }
}

#[derive(Debug)]
pub enum StateReadOutcome {
    Absent,
    Valid(Box<ChildStateV1>),
    Invalid(StateReadError),
}

/// The one field every version of the state has, read before the rest so a record of another
/// version is reported as that and never as corrupt.
#[derive(Deserialize)]
struct StateSchema {
    schema: String,
}

pub fn read_child_state(path: &Path) -> StateReadOutcome {
    use StateReadError::{Corrupt, Unreadable, Unsupported};
    let parse = |bytes: &[u8]| -> Result<ChildStateV1, StateReadError> {
        let malformed = |e: serde_json::Error| Corrupt(format!("malformed state.json: {e}"));
        let StateSchema { schema } = serde_json::from_slice(bytes).map_err(malformed)?;
        if schema != CHILD_STATE_SCHEMA {
            return Err(Unsupported(schema));
        }
        let state: ChildStateV1 = serde_json::from_slice(bytes).map_err(malformed)?;
        let secret = state.shutdown_secret.as_str();
        if secret.len() != 48
            || !secret
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(Corrupt("invalid child shutdown secret".to_owned()));
        }
        Ok(state)
    };
    if let Err(e) = reject_symlink(path) {
        return StateReadOutcome::Invalid(Unreadable(e));
    }
    let bytes = match fs::read(path) {
        Ok(b) => SecretBytes::new(b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return StateReadOutcome::Absent,
        Err(e) => {
            return StateReadOutcome::Invalid(Unreadable(format!("unreadable state.json: {e}")));
        }
    };
    match parse(bytes.as_slice()) {
        Ok(state) => StateReadOutcome::Valid(Box::new(state)),
        Err(e) => StateReadOutcome::Invalid(e),
    }
}

fn encode_state(state: &ChildStateV1) -> Result<SecretBytes, String> {
    let mut bytes = serde_json::to_vec_pretty(state)
        .map_err(|e| format!("failed to serialize state.json: {e}"))?;
    bytes.push(b'\n');
    Ok(SecretBytes::new(bytes))
}

pub fn write_child_state(path: &Path, state: &ChildStateV1) -> Result<(), String> {
    write_private_atomic(path, encode_state(state)?.as_slice())
}

// A daemon start can publish both a generation and a PID before attach commits.
pub(crate) fn write_lifecycle_state(
    paths: &ChildPaths,
    state: &ChildStateV1,
) -> Result<(), String> {
    use crate::attach_plan::{Plan, Target};
    let bytes = encode_state(state)?;
    Plan::record(paths, [(Target::State, Some(bytes.as_slice()))])?;
    write_private_atomic(&paths.state_file, bytes.as_slice())
}

pub fn is_valid_link_token_format(raw_token: &str) -> bool {
    raw_token.len() == 49
        && raw_token.starts_with("ocx_data_")
        && raw_token[9..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn write_link_key(path: &Path, raw_token: &str) -> Result<String, String> {
    if !is_valid_link_token_format(raw_token) {
        return Err("invalid link credential format".to_owned());
    }
    let fp = token_fingerprint_hex(raw_token);
    write_private_atomic(path, raw_token.as_bytes())?;
    Ok(fp)
}

pub fn read_verified_link_key(
    path: &Path,
    expected_fingerprint: &str,
) -> Result<SecretBytes, String> {
    reject_symlink(path)?;
    let raw = fs::read(path).map_err(|e| format!("link key unavailable: {e}"))?;
    let secret = SecretBytes::new(raw);
    let text = std::str::from_utf8(secret.as_slice())
        .map_err(|_| "link key invalid utf8".to_owned())?
        .trim();
    if !is_valid_link_token_format(text) {
        return Err("link key malformed".to_owned());
    }
    let actual_fp = token_fingerprint_hex(text);
    if actual_fp != expected_fingerprint {
        return Err("link key fingerprint mismatch".to_owned());
    }
    Ok(SecretBytes::new(text.as_bytes().to_vec()))
}
