//! Optional Advisor runtime plan, settings, preflight ledger, and budget enforcement.
//!
//! Zero work when disabled: `AdvisorRuntimePlan::try_new` returns `None` immediately without
//! touching disk, creating `advisor-budget.sqlite`, or spawning any background task.

pub mod budget;
pub mod consult;
pub mod context;
pub mod evidence;
pub mod evidence_grammar;
pub mod ledger;
pub mod settings;

use std::collections::HashSet;
use std::sync::Arc;

pub use ledger::{
    ADVISOR_FAILURE_COOLDOWN_MS, ADVISOR_INFLIGHT_TTL_MS, ADVISOR_SUCCESS_TTL_MS, AdvisorClaim,
    AdvisorFailureBackoffStore, AdvisorPreflightLedger, advisor_conversation_identity,
    advisor_ledger_key, advisor_task_boundary,
};
pub use settings::{
    ADVISOR_CONTEXT_SHARING_CONSENT_VERSION, AdvisorActivity, AdvisorBlockReason,
    AdvisorConsultOutcome, AdvisorContentPart, AdvisorContextMode, AdvisorConversationIds,
    AdvisorEffort, AdvisorMessage, AdvisorParsedRequest, AdvisorPolicy, AdvisorRole,
    AdvisorSettings, AdvisorToolDef, AdvisorTrigger, MAX_ADVISOR_CONSULTATIONS_PER_REQUEST,
    advisor_context_sharing_blocked, advisor_runnable, resolve_advisor_settings,
    resolve_effective_advisor_model,
};

use self::budget::{AdvisorTaskBudget, BudgetReservation};
use self::consult::AdvisorConsultationResult;
use self::context::{
    ADVISOR_BACKOFF_NOTICE, AdvisorContextInput, AdvisorUnavailableKind,
    advisor_preflight_messages, format_advisor_advice, format_advisor_unavailable,
    has_orientation_evidence, history_has_manual_advisor_result,
};
use self::evidence::{AdvisorRepairEvidence, collect_advisor_repair_evidence};

const MAX_ACTIVITY_ENTRIES: usize = 100;
const ACTIVITY_RETENTION_MS: i64 = 86_400_000;

/// Request-scoped Advisor plan. Created only when enabled with a non-matching advisor model.
pub struct AdvisorRuntimePlan {
    settings: AdvisorSettings,
    worker_identity: String,
    worker_provider: Option<String>,
    worker_model_id: String,
    ledger: Arc<AdvisorPreflightLedger>,
    budget: Arc<dyn AdvisorTaskBudget>,
    backoff: Arc<AdvisorFailureBackoffStore>,
    anonymous_backoff: AdvisorFailureBackoffStore,
    fingerprints: HashSet<String>,
    preflight_used: bool,
    consultations: u32,
    cached_preflight_key: Option<Option<String>>,
    cached_budget_key: Option<Option<String>>,
    activities: Vec<AdvisorActivity>,
}

impl AdvisorRuntimePlan {
    /// Returns `None` when disabled, unconfigured, or same-model as the worker — performing
    /// zero filesystem I/O and spawning zero tasks.
    pub fn try_new(
        settings: AdvisorSettings,
        worker_identity: impl Into<String>,
        worker_provider: Option<String>,
        worker_model_id: impl Into<String>,
        ledger: Arc<AdvisorPreflightLedger>,
        budget: Arc<dyn AdvisorTaskBudget>,
    ) -> Option<Self> {
        Self::try_new_with_backoff(
            settings,
            worker_identity,
            worker_provider,
            worker_model_id,
            ledger,
            budget,
            Arc::new(AdvisorFailureBackoffStore::new()),
        )
    }

    /// Construct a plan sharing a process-wide `AdvisorFailureBackoffStore` across requests.
    pub fn try_new_with_backoff(
        settings: AdvisorSettings,
        worker_identity: impl Into<String>,
        worker_provider: Option<String>,
        worker_model_id: impl Into<String>,
        ledger: Arc<AdvisorPreflightLedger>,
        budget: Arc<dyn AdvisorTaskBudget>,
        backoff: Arc<AdvisorFailureBackoffStore>,
    ) -> Option<Self> {
        if !settings.enabled || settings.model.trim().is_empty() {
            return None;
        }
        let worker_model_id = worker_model_id.into();
        resolve_effective_advisor_model(&settings, worker_provider.as_deref(), &worker_model_id)?;
        Some(Self {
            settings,
            worker_identity: worker_identity.into(),
            worker_provider,
            worker_model_id,
            ledger,
            budget,
            backoff,
            anonymous_backoff: AdvisorFailureBackoffStore::new(),
            fingerprints: HashSet::new(),
            preflight_used: false,
            consultations: 0,
            cached_preflight_key: None,
            cached_budget_key: None,
            activities: Vec::new(),
        })
    }

    pub fn update_settings(&mut self, settings: AdvisorSettings) {
        if self.settings != settings {
            self.backoff.clear();
            self.anonymous_backoff.clear();
        }
        self.settings = settings;
    }

    fn backoff_scope(
        &mut self,
        parsed: &AdvisorParsedRequest,
        advisor_model: &str,
    ) -> (bool, String) {
        let task_key = self.budget_key(parsed);
        let is_shared = task_key.is_some();
        let mode = match self.settings.context_mode {
            AdvisorContextMode::Context => "context",
            AdvisorContextMode::Full => "full",
            AdvisorContextMode::QuestionOnly => "question-only",
        };
        let policy = match self.settings.policy {
            AdvisorPolicy::Manual => "manual",
            AdvisorPolicy::Preflight => "preflight",
            AdvisorPolicy::Adaptive => "adaptive",
        };
        let key = AdvisorFailureBackoffStore::scope_key(
            task_key.as_deref(),
            advisor_model,
            self.settings.effort.as_str(),
            mode,
            policy,
        );
        (is_shared, key)
    }

    fn is_backoff_paused(&self, is_shared: bool, scope: &str, now_ms: i64) -> bool {
        if is_shared {
            self.backoff.is_paused(scope, now_ms)
        } else {
            self.anonymous_backoff.is_paused(scope, now_ms)
        }
    }

    pub fn consultations_used(&self) -> u32 {
        self.consultations
    }

    pub fn activities(&self) -> &[AdvisorActivity] {
        &self.activities
    }

    pub fn cooling_down(&mut self, parsed: &AdvisorParsedRequest, now_ms: i64) -> bool {
        if let Some(advisor_model) = resolve_effective_advisor_model(
            &self.settings,
            self.worker_provider.as_deref(),
            &self.worker_model_id,
        )
        .map(str::to_owned)
        {
            let (is_shared, scope) = self.backoff_scope(parsed, &advisor_model);
            if self.is_backoff_paused(is_shared, &scope, now_ms) {
                return true;
            }
        }
        if self.settings.policy == AdvisorPolicy::Adaptive
            && let Some(key) = self.budget_key(parsed)
            && self
                .budget
                .exhausted(&key, self.settings.max_consultations_per_task, now_ms)
        {
            return true;
        }
        false
    }

    fn preflight_key(&mut self, parsed: &AdvisorParsedRequest) -> Option<String> {
        if let Some(ref cached) = self.cached_preflight_key {
            return cached.clone();
        }
        let key = advisor_ledger_key(parsed, &self.worker_model_id);
        self.cached_preflight_key = Some(key.clone());
        key
    }

    fn budget_key(&mut self, parsed: &AdvisorParsedRequest) -> Option<String> {
        if let Some(ref cached) = self.cached_budget_key {
            return cached.clone();
        }
        let key = advisor_ledger_key(parsed, "");
        self.cached_budget_key = Some(key.clone());
        key
    }

    fn record_activity(&mut self, activity: AdvisorActivity, now_ms: i64) {
        self.activities.push(activity);
        self.activities
            .retain(|a| now_ms.saturating_sub(a.started_at_ms) <= ACTIVITY_RETENTION_MS);
        if self.activities.len() > MAX_ACTIVITY_ENTRIES {
            let excess = self.activities.len() - MAX_ACTIVITY_ENTRIES;
            self.activities.drain(..excess);
        }
    }

    /// Execute one consultation (manual, preflight, or repair_failure).
    /// Non-fatal on budget/limit/consent/provider failure: always returns a structured outcome
    /// so the worker's main turn continues normally.
    pub fn run_consultation<F>(
        &mut self,
        parsed: &AdvisorParsedRequest,
        reason: AdvisorTrigger,
        question: Option<&str>,
        evidence: Option<&AdvisorRepairEvidence>,
        now_ms: i64,
        dispatch: F,
    ) -> AdvisorConsultOutcome
    where
        F: FnOnce(&AdvisorContextInput<'_>, AdvisorEffort) -> AdvisorConsultationResult,
    {
        let kind = if reason == AdvisorTrigger::Manual {
            AdvisorUnavailableKind::Manual
        } else {
            AdvisorUnavailableKind::Preflight
        };

        let advisor_model = if self.settings.enabled {
            resolve_effective_advisor_model(
                &self.settings,
                self.worker_provider.as_deref(),
                &self.worker_model_id,
            )
            .map(str::to_owned)
        } else {
            None
        };
        let Some(advisor_model) = advisor_model else {
            let msg = if self.settings.enabled && !self.settings.model.trim().is_empty() {
                "advisor model is the worker model; no consultation sent"
            } else {
                "advisor is not configured"
            };
            return blocked_outcome(
                AdvisorBlockReason::Settings,
                format_advisor_unavailable(kind, msg, false),
            );
        };

        if self.settings.context_sharing_consent.as_deref()
            != Some(ADVISOR_CONTEXT_SHARING_CONSENT_VERSION)
        {
            return blocked_outcome(
                AdvisorBlockReason::Consent,
                format_advisor_unavailable(
                    AdvisorUnavailableKind::Consent,
                    "advisor_context_sharing_consent_required",
                    false,
                ),
            );
        }

        if self.settings.context_mode == AdvisorContextMode::QuestionOnly {
            if reason != AdvisorTrigger::Manual {
                return blocked_outcome(AdvisorBlockReason::Settings, String::new());
            }
            if question.is_none_or(|q| q.trim().is_empty()) {
                return AdvisorConsultOutcome {
                    ok: false,
                    is_error: true,
                    cancelled: false,
                    blocked: None,
                    content: format_advisor_unavailable(
                        AdvisorUnavailableKind::Manual,
                        "Question-only mode requires a self-contained question. Include the necessary background in question; no consultation sent.",
                        false,
                    ),
                    usage: None,
                };
            }
        }

        let (backoff_shared, backoff_scope) = self.backoff_scope(parsed, &advisor_model);
        if self.is_backoff_paused(backoff_shared, &backoff_scope, now_ms) {
            return blocked_outcome(
                AdvisorBlockReason::Cooldown,
                ADVISOR_BACKOFF_NOTICE.to_owned(),
            );
        }

        let fp = serde_json::to_string(&(
            &advisor_model,
            self.settings.effort.as_str(),
            reason.as_str(),
            question,
            evidence.map(|e| e.id.as_str()),
        ))
        .unwrap_or_default();
        if self.fingerprints.contains(&fp) {
            return AdvisorConsultOutcome {
                ok: false,
                is_error: true,
                cancelled: false,
                blocked: None,
                content: format_advisor_unavailable(
                    kind,
                    "duplicate consultation request (already consulted with this focus in this request)",
                    false,
                ),
                usage: None,
            };
        }

        let budget_key = self.budget_key(parsed);
        let request_capped = self.consultations >= MAX_ADVISOR_CONSULTATIONS_PER_REQUEST;
        let reservation = if !request_capped && self.settings.policy == AdvisorPolicy::Adaptive {
            budget_key.as_deref().map(|key| {
                self.budget
                    .reserve(key, self.settings.max_consultations_per_task, now_ms)
            })
        } else {
            None
        };

        if request_capped || reservation.is_some_and(|r| !r.is_ok()) {
            let (blocked, unavail_kind, msg) = if request_capped {
                (
                    AdvisorBlockReason::Limit,
                    AdvisorUnavailableKind::Limit,
                    "per-request consultation limit reached; no consultation sent",
                )
            } else {
                (
                    AdvisorBlockReason::Budget,
                    AdvisorUnavailableKind::Budget,
                    "task budget exhausted or unavailable; no consultation sent",
                )
            };
            self.record_activity(
                AdvisorActivity {
                    trigger: reason,
                    worker_model: self.worker_model_id.clone(),
                    advisor_model,
                    requested_effort: self.settings.effort,
                    status: "blocked",
                    duration_ms: 0,
                    block_reason: Some(blocked),
                    started_at_ms: now_ms,
                },
                now_ms,
            );
            return blocked_outcome(
                blocked,
                format_advisor_unavailable(unavail_kind, msg, false),
            );
        }

        self.consultations += 1;
        self.fingerprints.insert(fp.clone());
        let ctx = AdvisorContextInput {
            parsed,
            worker_identity: &self.worker_identity,
            advisor_model: &advisor_model,
            reason,
            evidence,
            question,
            context_mode: self.settings.context_mode,
        };
        let result = dispatch(&ctx, self.settings.effort);
        let status = if result.ok {
            "ok"
        } else if result.cancelled {
            "cancelled"
        } else {
            "failed"
        };
        self.record_activity(
            AdvisorActivity {
                trigger: reason,
                worker_model: self.worker_model_id.clone(),
                advisor_model: advisor_model.clone(),
                requested_effort: self.settings.effort,
                status,
                duration_ms: result.duration_ms,
                block_reason: None,
                started_at_ms: now_ms,
            },
            now_ms,
        );

        if let Some(backoff_ms) = result.backoff_ms
            && !result.cancelled
        {
            if backoff_shared {
                self.backoff.pause(&backoff_scope, now_ms, backoff_ms);
            } else {
                self.anonymous_backoff
                    .pause(&backoff_scope, now_ms, backoff_ms);
            }
            self.fingerprints.remove(&fp);
            let content = if reason == AdvisorTrigger::Manual {
                format_advisor_unavailable(
                    AdvisorUnavailableKind::Manual,
                    result.error.as_deref().unwrap_or("unavailable"),
                    true,
                )
            } else {
                ADVISOR_BACKOFF_NOTICE.to_owned()
            };
            return AdvisorConsultOutcome {
                ok: false,
                is_error: true,
                cancelled: false,
                blocked: Some(AdvisorBlockReason::Cooldown),
                content,
                usage: result.usage,
            };
        }

        if result.ok {
            if reason == AdvisorTrigger::Manual
                && let Some(key) = self.preflight_key(parsed)
            {
                self.ledger.mark_advised(&key, now_ms);
            }
            return AdvisorConsultOutcome {
                ok: true,
                is_error: false,
                cancelled: false,
                blocked: None,
                content: format_advisor_advice(
                    &result.advisor_model,
                    reason,
                    &result.advice,
                    if reason == AdvisorTrigger::Manual {
                        "manual"
                    } else {
                        "preflight"
                    },
                    None,
                ),
                usage: result.usage,
            };
        }

        AdvisorConsultOutcome {
            ok: false,
            is_error: true,
            cancelled: result.cancelled,
            blocked: None,
            content: if result.cancelled {
                String::new()
            } else {
                format_advisor_unavailable(
                    kind,
                    result.error.as_deref().unwrap_or("unavailable"),
                    false,
                )
            },
            usage: result.usage,
        }
    }

    /// Run automatic preflight or adaptive repair-failure injection.
    pub fn preflight_inject<F>(
        &mut self,
        parsed: &mut AdvisorParsedRequest,
        now_ms: i64,
        dispatch: F,
    ) -> bool
    where
        F: FnOnce(&AdvisorContextInput<'_>, AdvisorEffort) -> AdvisorConsultationResult,
    {
        if !advisor_runnable(&self.settings)
            || resolve_effective_advisor_model(
                &self.settings,
                self.worker_provider.as_deref(),
                &self.worker_model_id,
            )
            .is_none()
        {
            return false;
        }
        if self.cooling_down(parsed, now_ms)
            || self.settings.context_mode == AdvisorContextMode::QuestionOnly
            || self.settings.policy == AdvisorPolicy::Manual
            || self.preflight_used
        {
            return false;
        }
        if self.settings.policy == AdvisorPolicy::Adaptive && self.budget_key(parsed).is_none() {
            return false;
        }

        let evidence = if self.settings.policy == AdvisorPolicy::Adaptive {
            collect_advisor_repair_evidence(parsed)
        } else {
            None
        };
        let reason = if evidence.is_some() {
            AdvisorTrigger::RepairFailure
        } else {
            AdvisorTrigger::Preflight
        };
        if evidence.is_none()
            && (history_has_manual_advisor_result(parsed) || !has_orientation_evidence(parsed))
        {
            return false;
        }

        let base_key = self.preflight_key(parsed);
        let claim_key = match (&base_key, &evidence) {
            (Some(base), Some(ev)) => Some(format!("{base}:repair:{}", ev.id)),
            (Some(base), None) => Some(base.clone()),
            (None, _) => None,
        };
        let claim_token = if let Some(ref key) = claim_key {
            match self.ledger.claim(key, now_ms) {
                AdvisorClaim::Claimed { token } => Some(token),
                _ => return false,
            }
        } else {
            None
        };

        self.preflight_used = true;
        let outcome =
            self.run_consultation(parsed, reason, None, evidence.as_ref(), now_ms, dispatch);

        if outcome.blocked.is_some() || outcome.cancelled {
            if let (Some(key), Some(token)) = (&claim_key, &claim_token) {
                self.ledger.release(key, token, now_ms);
            }
            return false;
        }
        if let (Some(key), Some(token)) = (&claim_key, &claim_token) {
            if outcome.ok {
                self.ledger.complete(key, token, now_ms);
            } else {
                self.ledger.fail(key, token, now_ms);
            }
        }

        let [dev_msg, user_msg] = advisor_preflight_messages(&outcome.content, now_ms);
        parsed.messages.push(dev_msg);
        parsed.messages.push(user_msg);
        outcome.ok
    }
}

fn blocked_outcome(reason: AdvisorBlockReason, content: String) -> AdvisorConsultOutcome {
    AdvisorConsultOutcome {
        ok: false,
        is_error: true,
        cancelled: false,
        blocked: Some(reason),
        content,
        usage: None,
    }
}

pub fn reservation_counts_toward_budget(reservation: BudgetReservation) -> bool {
    reservation.is_ok()
}
