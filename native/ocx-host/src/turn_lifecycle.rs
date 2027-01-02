//! Turn admission control, Phase 14 §3 lifecycle typestate machine, and linear
//! `UnsealedTurn` replay proof token.

use std::collections::HashMap;
use std::fmt;
use std::marker::PhantomData;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use hyper::header::{CONTENT_TYPE, HeaderValue, RETRY_AFTER};
use hyper::{Response, StatusCode};
use ocx_protocol::SealReason;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

use crate::management::{RespBody, full_bytes_body};
use crate::turn_guard::HEADER_REQUEST_ID;

pub const MAX_ACTIVE_TURNS: usize = 256;
pub const MAX_ACTIVE_SESSION_LANES: usize = 64;
pub const OVERFLOW_RETRY_AFTER_SECS: u64 = 1;
pub const SESSION_LANE_HASH_HEX_LEN: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdmissionConfig {
    pub max_active_turns: usize,
    pub max_active_lanes: usize,
    pub retry_after_secs: u64,
}

impl Default for AdmissionConfig {
    fn default() -> Self {
        Self {
            max_active_turns: MAX_ACTIVE_TURNS,
            max_active_lanes: MAX_ACTIVE_SESSION_LANES,
            retry_after_secs: OVERFLOW_RETRY_AFTER_SECS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdmissionRefusal {
    ServerDraining { retry_after_secs: u64 },
    TurnCapExceeded { retry_after_secs: u64 },
    LaneCapExceeded { retry_after_secs: u64 },
}

impl AdmissionRefusal {
    pub fn status_code(&self) -> StatusCode {
        StatusCode::SERVICE_UNAVAILABLE
    }

    pub fn retry_after_secs(&self) -> u64 {
        match *self {
            Self::ServerDraining { retry_after_secs }
            | Self::TurnCapExceeded { retry_after_secs }
            | Self::LaneCapExceeded { retry_after_secs } => retry_after_secs,
        }
    }

    pub fn error_code(&self) -> &'static str {
        match self {
            Self::ServerDraining { .. } => "server_draining",
            Self::TurnCapExceeded { .. } => "turn_capacity_exceeded",
            Self::LaneCapExceeded { .. } => "session_lane_capacity_exceeded",
        }
    }

    pub fn message(&self) -> &'static str {
        match self {
            Self::ServerDraining { .. } => "Server is draining and not admitting new turns",
            Self::TurnCapExceeded { .. } => "Server active turn capacity exceeded",
            Self::LaneCapExceeded { .. } => "Server active session lane capacity exceeded",
        }
    }

    pub fn into_http_response(self, request_id: &str) -> Response<RespBody> {
        let body = Bytes::from(
            json!({
                "error": {
                    "type": "server_busy",
                    "code": self.error_code(),
                    "message": self.message()
                }
            })
            .to_string(),
        );
        let mut resp = Response::builder()
            .status(self.status_code())
            .header(CONTENT_TYPE, "application/json")
            .body(full_bytes_body(body))
            .expect("valid refusal response");
        if let Ok(val) = HeaderValue::from_str(&self.retry_after_secs().to_string()) {
            resp.headers_mut().insert(RETRY_AFTER, val);
        }
        if let Ok(val) = HeaderValue::from_str(request_id) {
            resp.headers_mut().insert(HEADER_REQUEST_ID, val);
        }
        resp
    }
}

impl fmt::Display for AdmissionRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} (503, Retry-After: {})",
            self.error_code(),
            self.retry_after_secs()
        )
    }
}

impl std::error::Error for AdmissionRefusal {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct AdmissionMetrics {
    pub active_turns: usize,
    pub peak_turns: usize,
    pub admitted_turns: u64,
    pub rejected_turns: u64,
    pub active_lanes: usize,
    pub peak_lanes: usize,
    pub admitted_lanes: u64,
    pub rejected_lanes: u64,
    pub total_releases: u64,
}

#[derive(Default)]
struct AdmissionTable {
    draining: bool,
    active_turns: usize,
    peak_turns: usize,
    admitted_turns: u64,
    rejected_turns: u64,
    lanes: HashMap<[u8; 16], usize>,
    peak_lanes: usize,
    admitted_lanes: u64,
    rejected_lanes: u64,
    total_releases: u64,
}

struct AdmissionInner {
    config: AdmissionConfig,
    table: Mutex<AdmissionTable>,
    drained_notify: Notify,
}

#[derive(Clone)]
pub struct TurnAdmissionGate {
    inner: Arc<AdmissionInner>,
}

impl Default for TurnAdmissionGate {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnAdmissionGate {
    pub fn new() -> Self {
        Self::with_config(AdmissionConfig::default())
    }

    pub fn with_config(config: AdmissionConfig) -> Self {
        Self {
            inner: Arc::new(AdmissionInner {
                config,
                table: Mutex::new(AdmissionTable::default()),
                drained_notify: Notify::new(),
            }),
        }
    }

    pub fn config(&self) -> AdmissionConfig {
        self.inner.config
    }

    /// Atomically admit one turn and optional session lane, enforcing both caps
    /// and the drain fence under a single lock.
    pub fn try_admit(&self, session_lane_id: Option<&str>) -> Result<TurnPermit, AdmissionRefusal> {
        let lane_key = session_lane_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(hash_session_lane_id);

        let mut tbl = self
            .inner
            .table
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let retry_after = self.inner.config.retry_after_secs;

        if tbl.draining {
            tbl.rejected_turns = tbl.rejected_turns.saturating_add(1);
            return Err(AdmissionRefusal::ServerDraining {
                retry_after_secs: retry_after,
            });
        }

        if let Some(key) = lane_key {
            let lane_count = tbl.lanes.get(&key).copied().unwrap_or(0);
            if lane_count == 0 && tbl.lanes.len() >= self.inner.config.max_active_lanes {
                tbl.rejected_lanes = tbl.rejected_lanes.saturating_add(1);
                tbl.rejected_turns = tbl.rejected_turns.saturating_add(1);
                return Err(AdmissionRefusal::LaneCapExceeded {
                    retry_after_secs: retry_after,
                });
            }
        }

        if tbl.active_turns >= self.inner.config.max_active_turns {
            tbl.rejected_turns = tbl.rejected_turns.saturating_add(1);
            return Err(AdmissionRefusal::TurnCapExceeded {
                retry_after_secs: retry_after,
            });
        }

        tbl.active_turns += 1;
        tbl.admitted_turns = tbl.admitted_turns.saturating_add(1);
        tbl.peak_turns = tbl.peak_turns.max(tbl.active_turns);

        if let Some(key) = lane_key {
            let entry = tbl.lanes.entry(key).or_insert(0);
            let is_new = *entry == 0;
            *entry += 1;
            if is_new {
                tbl.admitted_lanes = tbl.admitted_lanes.saturating_add(1);
            }
            let len = tbl.lanes.len();
            tbl.peak_lanes = tbl.peak_lanes.max(len);
        }

        Ok(TurnPermit {
            inner: Arc::clone(&self.inner),
            lane_key,
            released: false,
        })
    }

    pub fn start_draining(&self) {
        let notify = {
            let mut tbl = self
                .inner
                .table
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            tbl.draining = true;
            tbl.active_turns == 0
        };
        if notify {
            self.inner.drained_notify.notify_waiters();
        }
    }

    pub fn is_draining(&self) -> bool {
        self.inner
            .table
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .draining
    }

    pub fn active_turns(&self) -> usize {
        self.inner
            .table
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .active_turns
    }

    pub fn active_lanes(&self) -> usize {
        self.inner
            .table
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .lanes
            .len()
    }

    pub fn metrics(&self) -> AdmissionMetrics {
        let tbl = self
            .inner
            .table
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        AdmissionMetrics {
            active_turns: tbl.active_turns,
            peak_turns: tbl.peak_turns,
            admitted_turns: tbl.admitted_turns,
            rejected_turns: tbl.rejected_turns,
            active_lanes: tbl.lanes.len(),
            peak_lanes: tbl.peak_lanes,
            admitted_lanes: tbl.admitted_lanes,
            rejected_lanes: tbl.rejected_lanes,
            total_releases: tbl.total_releases,
        }
    }

    pub async fn wait_until_drained(&self) {
        loop {
            let notified = self.inner.drained_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.active_turns() == 0 {
                return;
            }
            notified.await;
        }
    }
}

/// First 16 bytes (32 hex chars) of SHA-256, matching `SESSION_LANE_ID_BYTES = 32` hex in TS.
pub fn hash_session_lane_id(raw: &str) -> [u8; 16] {
    let digest = Sha256::digest(raw.as_bytes());
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

/// Non-`Clone`, non-`Copy` RAII admission permit.
/// Held across reading, planning, dispatching, holding, streaming, draining, and
/// settlement; released exactly once on drop or explicit `release()`.
pub struct TurnPermit {
    inner: Arc<AdmissionInner>,
    lane_key: Option<[u8; 16]>,
    released: bool,
}

impl fmt::Debug for TurnPermit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TurnPermit")
            .field("has_lane", &self.lane_key.is_some())
            .field("released", &self.released)
            .finish()
    }
}

impl TurnPermit {
    pub fn lane_key(&self) -> Option<[u8; 16]> {
        self.lane_key
    }

    pub fn release(mut self) {
        self.release_inner();
    }

    fn release_inner(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        let notify = {
            let mut tbl = self
                .inner
                .table
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            tbl.active_turns = tbl.active_turns.saturating_sub(1);
            tbl.total_releases = tbl.total_releases.saturating_add(1);
            if let Some(key) = self.lane_key
                && let Some(count) = tbl.lanes.get_mut(&key)
            {
                if *count <= 1 {
                    tbl.lanes.remove(&key);
                } else {
                    *count -= 1;
                }
            }
            tbl.active_turns == 0
        };
        if notify {
            self.inner.drained_notify.notify_waiters();
        }
    }
}

impl Drop for TurnPermit {
    fn drop(&mut self) {
        self.release_inner();
    }
}

/// Linear, non-`Clone`, non-`Copy` capability proving a turn has not been sealed.
/// Any failover or retry authorization requires this proof; `seal(self, reason)`
/// consumes it irreversibly into a [`SealedTurn`].
#[derive(Debug)]
pub struct UnsealedTurn {
    _private: (),
}

impl UnsealedTurn {
    pub(crate) fn new() -> Self {
        Self { _private: () }
    }

    /// Irreversibly consume this proof token, preventing any subsequent failover or retry.
    pub fn seal(self, reason: SealReason) -> SealedTurn {
        SealedTurn { reason }
    }
}

/// Irreversible proof that a turn is sealed and may never retry or fail over again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SealedTurn {
    reason: SealReason,
}

impl SealedTurn {
    pub fn reason(&self) -> SealReason {
        self.reason
    }
}

#[derive(Debug)]
enum ReplayProofInner {
    Unsealed(UnsealedTurn),
    Sealed(SealedTurn),
}

/// Opaque holder for the linear [`UnsealedTurn`] proof across dispatch loops.
/// Transitions monotonically `Unsealed -> Sealed(first_reason)` and never reverts;
/// internal variants are private so callers cannot forge or extract the token.
#[derive(Debug)]
pub struct ReplayProof {
    inner: ReplayProofInner,
}

impl Default for ReplayProof {
    fn default() -> Self {
        Self::new()
    }
}

impl ReplayProof {
    pub fn new() -> Self {
        Self {
            inner: ReplayProofInner::Unsealed(UnsealedTurn::new()),
        }
    }

    pub fn is_unsealed(&self) -> bool {
        matches!(self.inner, ReplayProofInner::Unsealed(_))
    }

    pub fn seal_reason(&self) -> Option<SealReason> {
        match &self.inner {
            ReplayProofInner::Unsealed(_) => None,
            ReplayProofInner::Sealed(s) => Some(s.reason()),
        }
    }

    pub fn as_unsealed_mut(&mut self) -> Result<&mut UnsealedTurn, SealReason> {
        match &mut self.inner {
            ReplayProofInner::Unsealed(token) => Ok(token),
            ReplayProofInner::Sealed(sealed) => Err(sealed.reason()),
        }
    }

    /// Consume the inner `UnsealedTurn` if unsealed; preserves the first seal reason.
    pub fn seal(&mut self, reason: SealReason) -> SealReason {
        let placeholder = ReplayProofInner::Sealed(SealedTurn { reason });
        let prev = std::mem::replace(&mut self.inner, placeholder);
        match prev {
            ReplayProofInner::Unsealed(token) => {
                let sealed = token.seal(reason);
                self.inner = ReplayProofInner::Sealed(sealed);
                sealed.reason()
            }
            ReplayProofInner::Sealed(existing) => {
                self.inner = ReplayProofInner::Sealed(existing);
                existing.reason()
            }
        }
    }

    pub fn into_sealed(self, fallback_reason: SealReason) -> SealedTurn {
        match self.inner {
            ReplayProofInner::Unsealed(token) => token.seal(fallback_reason),
            ReplayProofInner::Sealed(sealed) => sealed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnStage {
    Accepted,
    Admitted,
    Reading,
    Planned,
    Dispatching,
    Holding,
    Streaming,
    Draining,
    Settling,
    Released,
    Refused,
}

#[derive(Debug)]
pub struct Accepted;
#[derive(Debug)]
pub struct Admitted;
#[derive(Debug)]
pub struct Reading;
#[derive(Debug)]
pub struct Planned;
#[derive(Debug)]
pub struct Dispatching;
#[derive(Debug)]
pub struct Holding;
#[derive(Debug)]
pub struct Streaming;
#[derive(Debug)]
pub struct Draining;
#[derive(Debug)]
pub struct Settling;
#[derive(Debug)]
pub struct Released;
#[derive(Debug)]
pub struct Refused;

/// Typestate lifecycle container implementing Phase 14 §3:
/// `Accepted -> Admitted -> Reading -> Planned -> Dispatching -> Holding -> Streaming -> Draining -> Settling -> Released | Refused`.
///
/// The RAII [`TurnPermit`] moves linearly through every active stage and is released
/// only when transitioning out of [`Settling`] into [`Released`] (or into [`Refused`]).
#[derive(Debug)]
pub struct Turn<S> {
    request_id: String,
    permit: Option<TurnPermit>,
    proof: Option<ReplayProof>,
    history: Vec<TurnStage>,
    _state: PhantomData<S>,
}

impl<S> Turn<S> {
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    pub fn history(&self) -> &[TurnStage] {
        &self.history
    }

    pub fn current_stage(&self) -> TurnStage {
        *self.history.last().expect("turn always has initial stage")
    }

    pub fn holds_permit(&self) -> bool {
        self.permit.is_some()
    }

    fn transition<Next>(mut self, next_stage: TurnStage) -> Turn<Next> {
        self.history.push(next_stage);
        Turn {
            request_id: self.request_id,
            permit: self.permit,
            proof: self.proof,
            history: self.history,
            _state: PhantomData,
        }
    }

    fn refuse_inner(mut self) -> Turn<Refused> {
        if let Some(permit) = self.permit.take() {
            permit.release();
        }
        self.history.push(TurnStage::Refused);
        Turn {
            request_id: self.request_id,
            permit: None,
            proof: self.proof,
            history: self.history,
            _state: PhantomData,
        }
    }
}

impl Turn<Accepted> {
    pub fn accept(request_id: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            permit: None,
            proof: None,
            history: vec![TurnStage::Accepted],
            _state: PhantomData,
        }
    }

    pub fn admit(
        mut self,
        gate: &TurnAdmissionGate,
        session_lane_id: Option<&str>,
    ) -> Result<Turn<Admitted>, (Turn<Refused>, AdmissionRefusal)> {
        match gate.try_admit(session_lane_id) {
            Ok(permit) => {
                self.permit = Some(permit);
                Ok(self.transition(TurnStage::Admitted))
            }
            Err(refusal) => Err((self.refuse_inner(), refusal)),
        }
    }

    pub fn refuse(self) -> Turn<Refused> {
        self.refuse_inner()
    }
}

impl Turn<Admitted> {
    pub fn begin_reading(self) -> Turn<Reading> {
        self.transition(TurnStage::Reading)
    }

    pub fn refuse(self) -> Turn<Refused> {
        self.refuse_inner()
    }
}

impl Turn<Reading> {
    pub fn plan(self) -> Turn<Planned> {
        self.transition(TurnStage::Planned)
    }

    pub fn refuse(self) -> Turn<Refused> {
        self.refuse_inner()
    }
}

impl Turn<Planned> {
    pub fn begin_dispatching(mut self) -> Turn<Dispatching> {
        self.proof = Some(ReplayProof::new());
        self.transition(TurnStage::Dispatching)
    }

    pub fn refuse(self) -> Turn<Refused> {
        self.refuse_inner()
    }
}

impl Turn<Dispatching> {
    pub fn replay_proof(&self) -> &ReplayProof {
        self.proof.as_ref().expect("proof initialized in Planned")
    }

    pub fn unsealed_mut(&mut self) -> Result<&mut UnsealedTurn, SealReason> {
        self.proof
            .as_mut()
            .expect("proof initialized in Planned")
            .as_unsealed_mut()
    }

    pub fn seal(&mut self, reason: SealReason) -> SealReason {
        self.proof
            .as_mut()
            .expect("proof initialized in Planned")
            .seal(reason)
    }

    /// Authorize a retry/failover step ONLY while the linear `UnsealedTurn` token is held.
    pub fn authorize_failover<T, F>(&mut self, f: F) -> Result<T, SealReason>
    where
        F: FnOnce(&mut UnsealedTurn) -> T,
    {
        let token = self.unsealed_mut()?;
        Ok(f(token))
    }

    pub fn begin_holding(self) -> Turn<Holding> {
        self.transition(TurnStage::Holding)
    }

    pub fn begin_streaming(mut self, seal_reason: SealReason) -> Turn<Streaming> {
        let _ = self.seal(seal_reason);
        self.transition(TurnStage::Streaming)
    }

    pub fn begin_settling(self) -> Turn<Settling> {
        self.transition(TurnStage::Settling)
    }

    pub fn refuse(self) -> Turn<Refused> {
        self.refuse_inner()
    }
}

impl Turn<Holding> {
    pub fn replay_proof(&self) -> &ReplayProof {
        self.proof.as_ref().expect("proof initialized in Planned")
    }

    pub fn seal(&mut self, reason: SealReason) -> SealReason {
        self.proof
            .as_mut()
            .expect("proof initialized in Planned")
            .seal(reason)
    }

    /// Return to `Dispatching` for failover/retry ONLY while the turn remains unsealed.
    pub fn retry_dispatch(self) -> Result<Turn<Dispatching>, (Self, SealReason)> {
        if let Some(reason) = self.replay_proof().seal_reason() {
            return Err((self, reason));
        }
        Ok(self.transition(TurnStage::Dispatching))
    }

    /// Commit output and enter `Streaming`, irreversibly sealing with `CommittedOutput`.
    pub fn commit_streaming(mut self) -> Turn<Streaming> {
        let _ = self.seal(SealReason::CommittedOutput);
        self.transition(TurnStage::Streaming)
    }

    pub fn begin_draining(mut self) -> Turn<Draining> {
        let _ = self.seal(SealReason::NonReplayable);
        self.transition(TurnStage::Draining)
    }

    pub fn begin_settling(self) -> Turn<Settling> {
        self.transition(TurnStage::Settling)
    }
}

impl Turn<Streaming> {
    pub fn seal_reason(&self) -> SealReason {
        self.proof
            .as_ref()
            .and_then(ReplayProof::seal_reason)
            .unwrap_or(SealReason::CommittedOutput)
    }

    /// Extract the held `TurnPermit` ONLY to hand ownership to the live relay task
    /// (which will move through Draining -> Settling -> Released).
    pub fn into_parts(mut self) -> (String, TurnPermit, Vec<TurnStage>) {
        let permit = self.permit.take().expect("streaming turn holds permit");
        (self.request_id, permit, self.history)
    }

    pub fn begin_draining(self) -> Turn<Draining> {
        self.transition(TurnStage::Draining)
    }

    pub fn begin_settling(self) -> Turn<Settling> {
        self.transition(TurnStage::Settling)
    }
}

impl Turn<Draining> {
    pub fn begin_settling(self) -> Turn<Settling> {
        self.transition(TurnStage::Settling)
    }
}

impl Turn<Settling> {
    /// Execute settlement logic while still holding the `TurnPermit`, then release
    /// the permit and transition to `Released`.
    pub fn settle_and_release<R, F>(mut self, settle: F) -> (Turn<Released>, R)
    where
        F: FnOnce() -> R,
    {
        let result = settle();
        if let Some(permit) = self.permit.take() {
            permit.release();
        }
        (self.transition(TurnStage::Released), result)
    }
}

impl Turn<Released> {
    pub fn is_released(&self) -> bool {
        self.permit.is_none()
    }
}

impl Turn<Refused> {
    pub fn is_refused(&self) -> bool {
        self.permit.is_none()
    }
}
