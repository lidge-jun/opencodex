import { useState } from "react";
import { readJsonOrThrow } from "../../fetch-json";
import { useT } from "../../i18n/translation-context";
import { Notice } from "../../ui";
import { EFFORT_LABEL, TIER_LABEL, type SizingEffortIntent, type SizingTier } from "./sizing-labels";

export interface SavedRole { batch?: string }

export interface RoleProposal {
  role: string;
  model: string | null;
  effort: string | null;
  status: "proposed" | "unassigned" | "unsized";
  tier?: SizingTier;
  effortIntent?: SizingEffortIntent;
  rationale?: string;
  moveUpIf?: string;
  moveDownIf?: string;
  proposedModel?: string | null;
  proposedEffort?: string | null;
  reason?: string | null;
}

interface Proposals {
  sizingModel: string;
  sizingError: string | null;
  proposals: RoleProposal[];
}

function alreadySet(p: RoleProposal): boolean {
  return p.proposedModel === p.model && (p.proposedEffort == null || p.proposedEffort === p.effort);
}

export default function LazyCodexRoleAutoAssign({
  apiBase,
  saveCounts,
  hasWarning,
  reconciling,
  retryRefresh,
  roles,
  busy,
  apply,
}: {
  apiBase: string;
  saveCounts: Record<string, number>;
  hasWarning: (role: string) => boolean;
  reconciling: Record<string, "pending" | "failed">;
  retryRefresh: () => void;
  roles: readonly Pick<RoleProposal, "role" | "model" | "effort">[];
  busy: boolean;
  apply: (role: string, model: string, effort: string | undefined, batch?: string) => Promise<SavedRole | null>;
}) {
  const t = useT();
  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<(Proposals & { baseline: typeof saveCounts }) | null>(null);
  const [applied, setApplied] = useState<Record<string, boolean>>({});
  const [summary, setSummary] = useState<string | null>(null);

  const run = async () => {
    const baseline = { ...saveCounts };
    setRunning(true);
    setError(null);
    setSummary(null);
    try {
      const response = await fetch(`${apiBase}/api/codex-agent-roles/auto-assign`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const payload = await readJsonOrThrow<Proposals>(response, t("integrations.lazycodexRoles.auto.failed"));
      setResult(payload ? { ...payload, baseline } : null);
      setApplied({});
    } catch (caught) {
      setResult(null);
      setError(caught instanceof Error && caught.message ? caught.message : t("integrations.lazycodexRoles.auto.failed"));
    } finally {
      setRunning(false);
    }
  };

  // Sizing reads the files afresh. Only an authoritative local save since the request began can supersede that read.
  const roleReconcile = (role: string): "pending" | "failed" | undefined => {
    if (applied[role] || (saveCounts[role] ?? 0) <= (result?.baseline[role] ?? 0)) return undefined;
    return reconciling[role];
  };
  const proposals = (result?.proposals ?? []).map(proposal => {
    if (applied[proposal.role] || (saveCounts[proposal.role] ?? 0) <= (result?.baseline[proposal.role] ?? 0) || reconciling[proposal.role]) {
      return proposal;
    }
    const row = roles.find(row => row.role === proposal.role);
    return row ? { ...proposal, model: row.model, effort: row.effort } : proposal;
  });
  const anyReconciling = proposals.some(p => p.status === "proposed" && roleReconcile(p.role) !== undefined);
  const anyReconcileFailed = proposals.some(p => p.status === "proposed" && roleReconcile(p.role) === "failed");
  const applicable = proposals.filter(p =>
    p.status === "proposed" && p.proposedModel && !applied[p.role] && !roleReconcile(p.role) && !alreadySet(p));

  const applyOne = async (proposal: RoleProposal, batch?: string): Promise<SavedRole | null> => {
    const saved = await apply(proposal.role, proposal.proposedModel!, proposal.proposedEffort ?? undefined, batch);
    if (saved) setApplied(current => ({ ...current, [proposal.role]: true }));
    return saved;
  };

  const applyAll = async () => {
    setApplying(true);
    try {
      let count = 0;
      const total = applicable.length;
      // One batch, so the role history restores the whole Apply all at once: the first recorded write
      // starts it and the server names it, and every later write joins it.
      let batch: string | undefined;
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- sequential on purpose: every PUT rewrites the shared omo.jsonc mirror
      for (const proposal of applicable) {
        const saved = await applyOne(proposal, batch);
        if (!saved) continue;
        batch ??= saved.batch;
        count += 1;
      }
      setSummary(t("integrations.lazycodexRoles.auto.appliedCount", { count: String(count), total: String(total) }));
    } finally {
      setApplying(false);
    }
  };

  const locked = running || applying || busy;

  return (
    <div className="lazycodex-auto-assign">
      <div className="lazycodex-auto-assign-bar">
        <p className="page-sub">{t("integrations.lazycodexRoles.auto.hint")}</p>
        <button type="button" className="btn btn-sm" disabled={locked} onClick={() => void run()}>
          {running ? t("integrations.lazycodexRoles.auto.running") : t("integrations.lazycodexRoles.auto.button")}
        </button>
      </div>
      {error && <Notice tone="err">{error}</Notice>}
      {result && (
        <section className="lazycodex-auto-assign-panel" aria-labelledby="lazycodex-auto-assign-title">
          <div className="lazycodex-auto-assign-bar">
            <div className="lazycodex-auto-assign-title">
              <h5 id="lazycodex-auto-assign-title">{t("integrations.lazycodexRoles.auto.title")}</h5>
              <span className="integration-meta">{t("integrations.lazycodexRoles.auto.sizedWith", { model: result.sizingModel })}</span>
            </div>
            <div className="lazycodex-auto-assign-actions">
              <button type="button" className="btn btn-primary btn-sm" disabled={locked || applicable.length === 0 || anyReconciling} onClick={() => void applyAll()}>
                {t("integrations.lazycodexRoles.auto.applyAll")}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={applying} onClick={() => { setResult(null); setSummary(null); }}>
                {t("integrations.lazycodexRoles.auto.discard")}
              </button>
            </div>
          </div>
          {result.sizingError && <Notice tone="warn">{t("integrations.lazycodexRoles.auto.sizingFailed", { error: result.sizingError })}</Notice>}
          {anyReconcileFailed && (
            <Notice tone="err">
              {t("integrations.lazycodexRoles.loadFailed")}{" "}
              <button type="button" className="btn btn-ghost btn-sm" disabled={locked} onClick={retryRefresh}>
                {t("common.retry")}
              </button>
            </Notice>
          )}
          {summary && <Notice tone={proposals.some(p => hasWarning(p.role)) ? "warn" : "ok"}>{summary}</Notice>}
          <ul className="lazycodex-auto-assign-list">
            {proposals.map(proposal => (
              <li key={proposal.role} aria-label={t("integrations.lazycodexRoles.auto.proposalFor", { role: proposal.role })}>
                <div className="lazycodex-auto-assign-body">
                  <div className="lazycodex-auto-assign-head">
                    <code>{proposal.role}</code>
                    {proposal.tier && proposal.effortIntent && (
                      <span className="badge badge-muted">
                        {t("integrations.lazycodexRoles.auto.tierEffort", {
                          tier: t(TIER_LABEL[proposal.tier]),
                          effort: t(EFFORT_LABEL[proposal.effortIntent]),
                        })}
                      </span>
                    )}
                  </div>
                  {proposal.status === "unsized" ? (
                    <p className="integration-meta">{t("integrations.lazycodexRoles.auto.unsized", { reason: proposal.reason ?? "" })}</p>
                  ) : (
                    <>
                      <div className="lazycodex-auto-assign-change">
                        <span>{proposal.model ? <code>{proposal.model}</code> : t("integrations.lazycodexRoles.none")}{proposal.effort && <code>{` · ${proposal.effort}`}</code>}</span>
                        <span aria-hidden="true">→</span>
                        {proposal.proposedModel
                          ? <code>{[proposal.proposedModel, proposal.proposedEffort ?? proposal.effort].filter(Boolean).join(" · ")}</code>
                          : <span className="integration-meta">{t("integrations.lazycodexRoles.auto.unassigned", { reason: proposal.reason ?? "" })}</span>}
                      </div>
                      {proposal.rationale && <p>{proposal.rationale}</p>}
                      {proposal.moveUpIf && <p className="integration-meta">{t("integrations.lazycodexRoles.auto.moveUp", { text: proposal.moveUpIf })}</p>}
                      {proposal.moveDownIf && <p className="integration-meta">{t("integrations.lazycodexRoles.auto.moveDown", { text: proposal.moveDownIf })}</p>}
                    </>
                  )}
                </div>
                {proposal.status === "proposed" && (
                  <div className="lazycodex-auto-assign-action">
                    {applied[proposal.role]
                      ? <span className={hasWarning(proposal.role) ? "badge badge-amber" : "badge badge-green"}>{t("integrations.lazycodexRoles.auto.applied")}</span>
                      : alreadySet(proposal)
                        ? <span className="badge badge-muted">{t("integrations.lazycodexRoles.auto.alreadySet")}</span>
                        : (
                          <button type="button" className="btn btn-sm" disabled={locked || roleReconcile(proposal.role) !== undefined} onClick={() => void applyOne(proposal)}>
                            {t("integrations.lazycodexRoles.auto.apply")}
                          </button>
                        )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
