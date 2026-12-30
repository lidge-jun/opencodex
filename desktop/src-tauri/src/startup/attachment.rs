use super::{ownership, report, resolve, AppHandle, Instant, Mode, Phase, ResumeOutcome};

pub(super) async fn resume_service(
    app: &AppHandle,
    started: Instant,
    config_home: &str,
    deadline: Instant,
) -> ResumeOutcome {
    match crate::service_resume::resume_if_requested(app, config_home, deadline).await {
        None => ResumeOutcome::NotRequested,
        Some(Ok(())) => {
            report(
                app,
                started,
                Phase::Starting,
                Some("starting the background service this app stopped for its update".to_owned()),
            );
            ResumeOutcome::Started
        }
        Some(Err(reason)) => ResumeOutcome::Failed(format!(
            "the background service this app stopped for its update did not start ({reason}); run 'ocx service start' or 'ocx service uninstall', then choose Retry"
        )),
    }
}

pub(super) enum AttachPlan {
    Guest(String),
    Ask,
    Refuse(String),
}

pub(super) fn attach_plan(
    consent: ownership::Consent,
    answer: &resolve::Resolved,
    mode: Mode,
) -> AttachPlan {
    match (
        guest_or_ask(consent, answer, mode),
        answer.version_refusal(),
    ) {
        (AttachPlan::Guest(_), Some(warning)) => {
            AttachPlan::Refuse(refusal_detail(answer, warning))
        }
        (plan, _) => plan,
    }
}

pub(crate) fn declined_plan(answer: &resolve::Resolved) -> Result<String, String> {
    match answer.version_refusal() {
        Some(warning) => Err(refusal_detail(answer, warning)),
        None => Ok(format!(
            "a runtime was already listening and taking it over was declined, so this app is a guest on it{}",
            answer
                .skew_warning()
                .map(|warning| format!(" ({warning})"))
                .unwrap_or_default()
        )),
    }
}

fn refusal_detail(answer: &resolve::Resolved, warning: &str) -> String {
    format!(
        "a runtime was already listening, but it runs OpenCodex {} and this app bundles {}, so this app did not attach to it. {warning}",
        answer
            .liveness
            .version
            .as_deref()
            .unwrap_or("an unknown version"),
        answer.cli_version,
    )
}

fn guest_or_ask(consent: ownership::Consent, answer: &resolve::Resolved, mode: Mode) -> AttachPlan {
    let skew_note = || {
        answer
            .skew_warning()
            .map(|warning| format!(" ({warning})"))
            .unwrap_or_default()
    };
    match consent {
        ownership::Consent::Held => AttachPlan::Guest(format!(
            "a runtime was already listening and this installation already owns it{}",
            skew_note()
        )),
        ownership::Consent::Refuse => AttachPlan::Guest(format!(
            "a runtime was already listening; its recorded owner could not be read, so this app is a guest on it and asked nothing{}",
            skew_note()
        )),
        ownership::Consent::AskFirstTime | ownership::Consent::AskAgain => match &answer.takeover {
            resolve::Takeover::Blocked { reason, detail } => AttachPlan::Guest(format!(
                "a runtime was already listening, but taking it over is not available ({reason}: {detail}), so this app is a guest on it{}",
                skew_note()
            )),
            // Never offer a takeover that would downgrade a newer listening runtime.
            resolve::Takeover::Supported { .. }
                if answer.runtime_relation() == resolve::VersionRelation::ProxyNewer =>
            {
                AttachPlan::Guest(format!(
                    "a runtime was already listening and runs a newer OpenCodex than this app bundles ({}, this app {}), so taking it over would downgrade it; this app is a guest on it and asked nothing{}",
                    answer
                        .liveness
                        .version
                        .as_deref()
                        .unwrap_or("an unknown version"),
                    answer.cli_version,
                    skew_note()
                ))
            }
            resolve::Takeover::Supported { .. } if mode == Mode::Recover => AttachPlan::Guest(
                format!(
                    "a runtime was already listening when this app came back for its own, so the recovery attached as a guest and asked nothing{}",
                    skew_note()
                ),
            ),
            resolve::Takeover::Supported { .. } => AttachPlan::Ask,
        },
    }
}
