/** What the account offers and what runs on it: plan, hardware, runtimes and jobs. */
import { useState } from "react";
import type { ApiTargetCapture } from "../../api";
import { formatUptime } from "../../formatUptime";
import { useI18n, useT, type TFn, type TKey } from "../../i18n/shared";
import { colabRequest, hardwareName, planName, problemText, type ColabHardware, type ColabJob, type ColabRuntime, type ColabStatus } from "./colab-api";
import type { ColabNotify } from "./use-colab-sign-in-status";

const PHASE_KEYS = {
  starting_runtime: "colab.jobs.starting", running: "colab.jobs.running",
  reattaching: "colab.jobs.reattaching", waiting_for_session: "colab.jobs.waiting",
} as const satisfies Record<NonNullable<ColabJob["phase"]>, TKey>;

function namesOf(specs: readonly ColabHardware[]): string[] {
  return [...new Set(specs.map(hardwareName))];
}

export function ColabPlan({ status }: { status: ColabStatus }) {
  const t = useT();
  const specs = status.runtimeSpecs ?? [];
  const eligible = specs.filter(spec => spec.eligible);
  const names = namesOf(eligible);
  const highMemory = namesOf(eligible.filter(spec => spec.highMemory));
  const available = new Set(names);
  const missing = namesOf(specs).filter(name => !available.has(name));
  if (status.plan === null && names.length === 0) return null;
  return (
    <section className="pws-section colab-block" aria-labelledby="colab-plan-title">
      <h3 id="colab-plan-title" className="pws-section-title">{t("colab.plan.title")}</h3>
      <div className="colab-chips">
        {status.plan && <span className="badge badge-primary">{planName(status.plan, t)}</span>}
        {names.map(name => <span key={name} className="badge badge-muted">{name}</span>)}
      </div>
      {highMemory.length > 0 && <p className="colab-note">{t("colab.plan.highMemory", { list: highMemory.join(", ") })}</p>}
      {missing.length > 0 && <p className="colab-note">{t("colab.plan.missing", { list: missing.join(", ") })}</p>}
    </section>
  );
}

function runtimeState(runtime: ColabRuntime, t: TFn, locale: string): string {
  if (runtime.state === "starting") return t("colab.runtimes.starting");
  if (runtime.state === "stopping") return t("colab.runtimes.stopping");
  if (runtime.state === "unknown") return t("colab.runtimes.elsewhere");
  if (runtime.runningJobs > 0) return t("colab.runtimes.busy", { count: runtime.runningJobs });
  if (runtime.idleReleaseAt === null) return t("colab.runtimes.idle");
  const time = new Date(runtime.idleReleaseAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  return t("colab.runtimes.idleUntil", { time });
}

export function ColabRuntimes({ capture, status, notify, onChanged }: {
  capture: ApiTargetCapture;
  status: ColabStatus;
  notify: ColabNotify;
  onChanged: () => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [stopping, setStopping] = useState<readonly string[]>([]);
  // An ID is never used again, so a stopped one can stay hidden until the next read lacks it.
  const [stopped, setStopped] = useState<readonly string[]>([]);
  const isThere = (runtime: ColabRuntime) => !stopped.includes(runtime.id);
  const runtimes = status.runtimes.filter(isThere);
  const elsewhere = status.savedAccountRuntimes?.filter(isThere) ?? [];
  const retired = status.retiredRuntimes?.filter(isThere) ?? [];
  const jobs = status.jobs.filter(job => job.status === "in_progress");
  const title = (hardware: ColabHardware) => hardware.highMemory ? `${hardwareName(hardware)} · ${t("colab.runtimes.highMemory")}` : hardwareName(hardware);

  const stop = async (runtime: ColabRuntime) => {
    setStopping(current => [...current, runtime.id]);
    const answer = await colabRequest<{ stopped: boolean; cleanupIncomplete?: boolean }>(capture, `/api/colab/runtimes/${encodeURIComponent(runtime.id)}`, "DELETE");
    setStopping(current => current.filter(id => id !== runtime.id));
    // A missing credential also yields runtime_not_found, without a stop attempt.
    if (answer.ok && answer.data?.stopped === true) {
      setStopped(current => [...current, runtime.id]);
      notify(t(answer.data.cleanupIncomplete === true ? "colab.runtimes.localCleanup" : "colab.runtimes.stopped"), true);
    } else {
      notify(answer.ok || answer.code === "runtime_not_found" ? t("colab.runtimes.unconfirmed") : problemText(t, answer), false);
    }
    onChanged();
  };

  const row = (runtime: ColabRuntime, account?: string, unconfirmed = false) => {
    // A failed request can leave the owned runtime in "stopping" until a retry.
    const ending = stopping.includes(runtime.id);
    return (
      <li key={runtime.id} className="colab-row colab-row--card">
        <span className={`pwi-auth-dot ${runtime.runningJobs > 0 ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`} aria-hidden="true" />
        <span className="pwi-auth-row-copy colab-row-copy">
          <span className="pwi-auth-row-label">{title(runtime)}</span>
          <span className="pwi-auth-row-secondary">{account !== undefined && `${account} · `}<code>{runtime.id}</code>{!unconfirmed && ` · ${runtimeState(runtime, t, locale)}`}</span>
        </span>
        <span className="colab-row-actions">
          <button type="button" className="btn btn-ghost btn-sm" disabled={ending} aria-label={`${t("colab.runtimes.stop")} — ${runtime.id}`}
            onClick={() => { void stop(runtime); }}>
            {ending ? t("colab.runtimes.stopping") : t("colab.runtimes.stop")}
          </button>
        </span>
      </li>
    );
  };

  return (
    <section className="pws-section colab-block" aria-labelledby="colab-runtimes-title">
      <h3 id="colab-runtimes-title" className="pws-section-title">{t("colab.runtimes.title")}</h3>
      {runtimes.length === 0 && elsewhere.length === 0 && retired.length === 0 && <p className="colab-note">{t("colab.runtimes.none")}</p>}
      {runtimes.length > 0 && <ul className="pwi-auth-list">{runtimes.map(runtime => row(runtime))}</ul>}
      {retired.length > 0 && (
        <>
          <h4 className="colab-subtitle">{t("colab.runtimes.retired")}</h4>
          <ul className="pwi-auth-list">{retired.map(runtime => row(runtime, runtime.account, true))}</ul>
        </>
      )}
      {(status.otherRuntimes ?? 0) > 0 && <p className="colab-note">{t("colab.runtimes.others", { count: status.otherRuntimes ?? 0 })}</p>}
      {jobs.length > 0 && (
        <>
          <h4 className="colab-subtitle">{t("colab.jobs.title")}</h4>
          <ul className="pwi-auth-list">
            {jobs.map(job => (
              <li key={job.jobId} className="colab-row colab-row--card">
                <span className="pwi-spin-inline" aria-hidden="true" />
                <span className="pwi-auth-row-copy colab-row-copy">
                  <span className="pwi-auth-row-label">{t(PHASE_KEYS[job.phase ?? "running"] ?? PHASE_KEYS.running)}</span>
                  {job.runtime && <span className="pwi-auth-row-secondary">{title(job.runtime)} · <code>{job.runtime.id}</code></span>}
                </span>
                <span className="colab-row-actions muted text-label">{formatUptime(job.elapsedMs / 1000, locale)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {elsewhere.length > 0 && (
        <>
          <h4 className="colab-subtitle">{t("colab.runtimes.saved")}</h4>
          <ul className="pwi-auth-list">{elsewhere.map(runtime => row(runtime, runtime.account))}</ul>
        </>
      )}
    </section>
  );
}
