#![forbid(unsafe_code)]

use crate::endpoint::ProxyEndpoint;
use serde::Serialize;
use std::{
    collections::{BTreeMap, VecDeque},
    fmt,
    sync::{Mutex, MutexGuard, PoisonError},
};
use tauri::Url;

mod runtime;
mod validation;

#[cfg(test)]
pub(crate) use runtime::build_delivery_script;
#[cfg(target_os = "macos")]
pub use runtime::handle_opened_urls;
pub use runtime::{
    deliver_pending_to_window, handle_single_instance_args, ingest_launch_args,
    mark_ready_and_deliver_cold_links, take_pending_for_command,
};
pub use validation::extract_first_candidate_from_args;
#[cfg(test)]
pub use validation::is_deep_link_candidate;
pub(crate) use validation::is_same_document_navigation;
use validation::{
    is_safe_route_hint_value, parse_path_segments, parse_query_params, percent_encode_component,
    redacted_scheme_label, validate_raw_bytes, validate_raw_path,
};

pub const SCHEME: &str = "ocx";
pub const MAX_URL_LEN: usize = 8192;
pub const MAX_PATH_SEGMENTS: usize = 2;
pub const MAX_SEGMENT_LEN: usize = 64;
pub const MAX_QUERY_PARAMS: usize = 16;
pub const MAX_QUERY_KEY_LEN: usize = 64;
pub const MAX_QUERY_VALUE_LEN: usize = 4096;
pub const MAX_QUEUED_LINKS: usize = 16;
pub const MAX_SAFE_HINT_LEN: usize = 128;

pub const IMPORT_DRAFT_EVENT: &str = "ocx-import-draft";
pub const HOST_DOM_EVENT: &str = "opencodex:import-draft";
pub const HOST_WINDOW_PROPERTY: &str = "__OPENCODEX_PENDING_IMPORT_DRAFT__";
pub const HANDOFF_SCHEMA: &str = "ocx.import-draft-handoff/1";

const SAFE_ROUTE_HINT_KEYS: &[&str] = &["kind", "mode", "name", "preset", "provider", "source"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeepLinkAction {
    Import,
    Hub,
}

impl DeepLinkAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Import => "import",
            Self::Hub => "hub",
        }
    }

    pub fn dashboard_route(self) -> &'static str {
        match self {
            Self::Import => "/providers",
            Self::Hub => "/remote",
        }
    }

    fn parse(host: &str) -> Result<Self, ImportLinkError> {
        if host.eq_ignore_ascii_case("import") {
            Ok(Self::Import)
        } else if host.eq_ignore_ascii_case("hub") {
            Ok(Self::Hub)
        } else {
            Err(ImportLinkError::UnsupportedAction)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportLinkError {
    Empty,
    TooLong,
    ControlCharacter,
    Whitespace,
    UnsupportedScheme,
    MissingAuthority,
    InvalidUrl,
    ForbiddenUserInfo,
    ForbiddenPort,
    UnsupportedAction,
    InvalidPath,
    ForbiddenFragment,
    TooManyQueryParams,
    InvalidQueryKey,
    QueryValueTooLong,
}

impl ImportLinkError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::TooLong => "too_long",
            Self::ControlCharacter => "control_character",
            Self::Whitespace => "whitespace",
            Self::UnsupportedScheme => "unsupported_scheme",
            Self::MissingAuthority => "missing_authority",
            Self::InvalidUrl => "invalid_url",
            Self::ForbiddenUserInfo => "forbidden_userinfo",
            Self::ForbiddenPort => "forbidden_port",
            Self::UnsupportedAction => "unsupported_action",
            Self::InvalidPath => "invalid_path",
            Self::ForbiddenFragment => "forbidden_fragment",
            Self::TooManyQueryParams => "too_many_query_params",
            Self::InvalidQueryKey => "invalid_query_key",
            Self::QueryValueTooLong => "query_value_too_long",
        }
    }
}

impl fmt::Display for ImportLinkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "rejected_deep_link({})", self.code())
    }
}

impl std::error::Error for ImportLinkError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiagnosticStatus {
    QueuedColdStart,
    ForwardedWarmStart,
    Delivered,
    Rejected(ImportLinkError),
}

impl fmt::Display for DiagnosticStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::QueuedColdStart => f.write_str("queued_cold_start"),
            Self::ForwardedWarmStart => f.write_str("forwarded_warm_start"),
            Self::Delivered => f.write_str("delivered"),
            Self::Rejected(err) => write!(f, "rejected({})", err.code()),
        }
    }
}

/// Strictly redacted diagnostic record. Holds only static metadata; never stores input bytes.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct RedactedLinkDiagnostic {
    scheme: &'static str,
    action: &'static str,
    status: DiagnosticStatus,
}

impl RedactedLinkDiagnostic {
    pub fn accepted(action: DeepLinkAction, status: DiagnosticStatus) -> Self {
        Self {
            scheme: SCHEME,
            action: action.as_str(),
            status,
        }
    }

    pub fn rejected(raw: &str, error: ImportLinkError) -> Self {
        Self {
            scheme: redacted_scheme_label(raw),
            action: "<redacted>",
            status: DiagnosticStatus::Rejected(error),
        }
    }

    #[cfg(test)]
    pub fn scheme(&self) -> &'static str {
        self.scheme
    }

    #[cfg(test)]
    pub fn action(&self) -> &'static str {
        self.action
    }

    #[cfg(test)]
    pub fn status(&self) -> DiagnosticStatus {
        self.status
    }
}

impl fmt::Display for RedactedLinkDiagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "ocx-deep-link scheme={} action={} status={}",
            self.scheme, self.action, self.status
        )
    }
}

impl fmt::Debug for RedactedLinkDiagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RedactedLinkDiagnostic")
            .field("scheme", &self.scheme)
            .field("action", &self.action)
            .field("status", &self.status)
            .finish()
    }
}

pub fn log_diagnostic(diagnostic: &RedactedLinkDiagnostic) {
    emit_diagnostic_with(diagnostic, |line| eprintln!("{line}"));
}

fn emit_diagnostic_with(diagnostic: &RedactedLinkDiagnostic, mut sink: impl FnMut(&str)) {
    let line = diagnostic.to_string();
    sink(&line);
}

#[derive(Clone, PartialEq, Eq)]
pub struct ValidatedImportLink {
    action: DeepLinkAction,
    subpath: Vec<String>,
    params: BTreeMap<String, String>,
}

impl ValidatedImportLink {
    pub fn parse(raw: &str) -> Result<Self, ImportLinkError> {
        validate_raw_bytes(raw)?;
        let url = Url::parse(raw).map_err(|_| ImportLinkError::InvalidUrl)?;
        if url.scheme() != SCHEME {
            return Err(ImportLinkError::UnsupportedScheme);
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(ImportLinkError::ForbiddenUserInfo);
        }
        if url.port().is_some() {
            return Err(ImportLinkError::ForbiddenPort);
        }
        if url.fragment().is_some() {
            return Err(ImportLinkError::ForbiddenFragment);
        }
        let host = url.host_str().ok_or(ImportLinkError::UnsupportedAction)?;
        let action = DeepLinkAction::parse(host)?;
        validate_raw_path(raw)?;
        let subpath = parse_path_segments(url.path())?;
        let params = parse_query_params(&url)?;
        Ok(Self {
            action,
            subpath,
            params,
        })
    }

    pub fn action(&self) -> DeepLinkAction {
        self.action
    }

    #[cfg(test)]
    pub fn subpath(&self) -> &[String] {
        &self.subpath
    }

    #[cfg(test)]
    pub fn param(&self, key: &str) -> Option<&str> {
        self.params.get(key).map(String::as_str)
    }

    /// Deterministic safe hash route for UI draft review. Never includes tokens, keys, or payloads.
    pub fn handoff_hash(&self) -> String {
        let mut query = vec![
            ("import_draft".to_owned(), "1".to_owned()),
            ("action".to_owned(), self.action.as_str().to_owned()),
        ];
        if !self.subpath.is_empty() {
            query.push(("target".to_owned(), self.subpath.join("/")));
        }
        for key in SAFE_ROUTE_HINT_KEYS {
            if let Some(value) = self.params.get(*key) {
                if is_safe_route_hint_value(value) {
                    query.push(((*key).to_owned(), value.clone()));
                }
            }
        }
        let encoded = query
            .into_iter()
            .map(|(k, v)| format!("{k}={}", percent_encode_component(&v)))
            .collect::<Vec<_>>()
            .join("&");
        format!("#{}?{encoded}", self.action.dashboard_route())
    }

    /// Deterministic safe loopback dashboard URL targeting the review route.
    pub fn handoff_url(&self, endpoint: ProxyEndpoint, desktop_session: &str) -> String {
        let session = percent_encode_component(desktop_session);
        let path = format!("/?desktop_session={session}{}", self.handoff_hash());
        endpoint.url(&path)
    }

    /// Build the review-only handoff event payload. Never auto-applies or mutates configs.
    pub fn to_handoff(&self) -> ImportDraftHandoff {
        ImportDraftHandoff {
            schema: HANDOFF_SCHEMA,
            scheme: SCHEME,
            action: self.action,
            subpath: self.subpath.clone(),
            handoff_hash: self.handoff_hash(),
            requires_review: true,
            auto_apply: false,
            params: self.params.clone(),
        }
    }
}

impl fmt::Debug for ValidatedImportLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ValidatedImportLink")
            .field("scheme", &SCHEME)
            .field("action", &self.action)
            .field("subpath_segments", &self.subpath.len())
            .field("param_count", &self.params.len())
            .finish()
    }
}

impl fmt::Display for ValidatedImportLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "ocx://{} (segments={}, params={})",
            self.action.as_str(),
            self.subpath.len(),
            self.params.len()
        )
    }
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportDraftHandoff {
    pub schema: &'static str,
    pub scheme: &'static str,
    pub action: DeepLinkAction,
    pub subpath: Vec<String>,
    pub handoff_hash: String,
    pub requires_review: bool,
    pub auto_apply: bool,
    pub params: BTreeMap<String, String>,
}

impl fmt::Debug for ImportDraftHandoff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ImportDraftHandoff")
            .field("schema", &self.schema)
            .field("scheme", &self.scheme)
            .field("action", &self.action)
            .field("subpath_segments", &self.subpath.len())
            .field("param_count", &self.params.len())
            .field("requires_review", &self.requires_review)
            .field("auto_apply", &self.auto_apply)
            .finish()
    }
}

impl fmt::Display for ImportDraftHandoff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "ocx-import-draft action={} params={} requires_review={} auto_apply={}",
            self.action.as_str(),
            self.params.len(),
            self.requires_review,
            self.auto_apply
        )
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum DeliveryDecision {
    QueuedColdStart {
        diagnostic: RedactedLinkDiagnostic,
    },
    DeliverNow {
        endpoint: ProxyEndpoint,
        seq: u64,
        link: ValidatedImportLink,
        diagnostic: RedactedLinkDiagnostic,
    },
}

impl fmt::Debug for DeliveryDecision {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::QueuedColdStart { diagnostic } => f
                .debug_struct("QueuedColdStart")
                .field("diagnostic", diagnostic)
                .finish(),
            Self::DeliverNow {
                endpoint,
                seq,
                link,
                diagnostic,
            } => f
                .debug_struct("DeliverNow")
                .field("endpoint", endpoint)
                .field("seq", seq)
                .field("link", link)
                .field("diagnostic", diagnostic)
                .finish(),
        }
    }
}

struct QueueInner {
    ready_endpoint: Option<ProxyEndpoint>,
    next_seq: u64,
    last_delivery_seq: u64,
    pending: VecDeque<(u64, ValidatedImportLink)>,
    pending_page_delivery: Option<(u64, ImportDraftHandoff)>,
}

pub struct ImportLinkQueue {
    inner: Mutex<QueueInner>,
}

impl ImportLinkQueue {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(QueueInner {
                ready_endpoint: None,
                next_seq: 0,
                last_delivery_seq: 0,
                pending: VecDeque::new(),
                pending_page_delivery: None,
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, QueueInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn submit(&self, link: ValidatedImportLink) -> DeliveryDecision {
        let mut inner = self.lock();
        inner.next_seq += 1;
        let seq = inner.next_seq;
        if let Some(endpoint) = inner.ready_endpoint {
            let diagnostic = RedactedLinkDiagnostic::accepted(
                link.action(),
                DiagnosticStatus::ForwardedWarmStart,
            );
            DeliveryDecision::DeliverNow {
                endpoint,
                seq,
                link,
                diagnostic,
            }
        } else {
            if inner.pending.len() >= MAX_QUEUED_LINKS {
                let _ = inner.pending.pop_front();
            }
            let diagnostic =
                RedactedLinkDiagnostic::accepted(link.action(), DiagnosticStatus::QueuedColdStart);
            inner.pending.push_back((seq, link));
            DeliveryDecision::QueuedColdStart { diagnostic }
        }
    }

    pub fn enqueue_prelogged(
        &self,
        link: ValidatedImportLink,
    ) -> Option<(ProxyEndpoint, u64, ValidatedImportLink)> {
        let mut inner = self.lock();
        inner.next_seq += 1;
        let seq = inner.next_seq;
        if let Some(endpoint) = inner.ready_endpoint {
            return Some((endpoint, seq, link));
        }
        if inner.pending.len() >= MAX_QUEUED_LINKS {
            let _ = inner.pending.pop_front();
        }
        inner.pending.push_back((seq, link));
        None
    }

    pub fn mark_ready_and_drain(&self, endpoint: ProxyEndpoint) -> Vec<(u64, ValidatedImportLink)> {
        let mut inner = self.lock();
        inner.ready_endpoint = Some(endpoint);
        inner.pending.drain(..).collect()
    }

    pub fn mark_not_ready(&self) {
        self.lock().ready_endpoint = None;
    }

    #[cfg(test)]
    pub fn ready_endpoint(&self) -> Option<ProxyEndpoint> {
        self.lock().ready_endpoint
    }

    #[cfg(test)]
    pub fn pending_len(&self) -> usize {
        self.lock().pending.len()
    }

    pub fn store_page_delivery(&self, seq: u64, handoff: ImportDraftHandoff) -> bool {
        let mut inner = self.lock();
        if seq < inner.last_delivery_seq {
            return false;
        }
        inner.last_delivery_seq = seq;
        inner.pending_page_delivery = Some((seq, handoff));
        true
    }

    pub fn clear_page_delivery_up_to(&self, seq: u64) -> bool {
        let mut inner = self.lock();
        if seq < inner.last_delivery_seq {
            return false;
        }
        inner.last_delivery_seq = seq;
        if inner
            .pending_page_delivery
            .as_ref()
            .is_some_and(|(pending_seq, _)| *pending_seq <= seq)
        {
            inner.pending_page_delivery = None;
        }
        true
    }

    pub fn take_page_delivery(&self) -> Option<ImportDraftHandoff> {
        self.lock()
            .pending_page_delivery
            .take()
            .map(|(_, handoff)| handoff)
    }
}

impl Default for ImportLinkQueue {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
#[path = "import_link_tests.rs"]
mod tests;
