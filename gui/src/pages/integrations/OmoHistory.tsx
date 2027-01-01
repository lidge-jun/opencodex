import { useCallback, useEffect, useState } from "react";
import { invalidateClientResource } from "../../client-resource";
import { DataSurfaceSkeleton } from "../../components/data-surface";
import { InlineEmptyState, RetryNotice } from "../../components/shared/FeedbackBanner";
import { useDataSurface } from "../../data-surface";
import { readJsonOrThrow } from "../../fetch-json";
import { useI18n } from "../../i18n/translation-context";
import { Notice } from "../../ui";
import ConsequenceDialog from "./ConsequenceDialog";
import { HistoryList } from "./RollbackHistory";
import { JOURNAL_KIND_KEY } from "./overview-clients";
import RestoreDialog from "./RestoreDialog";
import {
  bindingFor, IntegrationApiError, previewIntegrationRestore, restoreIntegration,
  type IntegrationJournalRow, type IntegrationMutationPlan,
} from "./integration-api";

type Setting = { model: string | null; effort: string | null };
type RolePoint = {
  batch: string;
  at: string;
  deletable: boolean;
  incomplete?: boolean;
  mirrorChanged?: boolean;
  changes: { role: string; path: string; before: Setting; after: Setting }[];
};
type RoleHistory = { points: RolePoint[]; retiredAt?: string[]; omoJsonc?: { path: string } | null; historyUnavailable?: boolean };
type MirrorSetting = { model: string | null; reasoning: string | null };
type RolePlan = {
  batch: string;
  canApply: boolean;
  drift: boolean;
  fingerprint: string;
  roles: {
    role: string; path: string; status: string; current: Setting | null; target: Setting;
    omo?: { current: MirrorSetting; target: MirrorSetting };
  }[];
  omoJsonc: { path: string; status: string };
};
type Entry = IntegrationJournalRow | RolePoint;
type Selection = { at: string; route?: IntegrationJournalRow; roles?: RolePoint; later?: { file: string; at: string } };
type Warning = { message: string; undoId?: string };
type Preview = { route?: IntegrationMutationPlan; confirmDrift: boolean; roles: RolePlan };

const historyPath = "/api/codex-agent-roles/history";
const JSON_HEADERS = { "Content-Type": "application/json" } as const;

function keyedRoleChanges(changes: RolePoint["changes"]) {
  const counts = new Map<string, number>();
  return changes.map(change => {
    const base = `${change.role}:${change.path}:${change.before.model ?? ""}:${change.before.effort ?? ""}:${change.after.model ?? ""}:${change.after.effort ?? ""}`;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return { ...change, key: seen === 0 ? base : `${base}#${seen}` };
  });
}

async function fetchPointPreview(
  apiBase: string,
  endpoint: string,
  point: RolePoint,
  route: IntegrationJournalRow | undefined,
  signal: AbortSignal,
): Promise<Preview> {
  if (point.incomplete || route?.snapshot === "expired") throw new Error("expired");
  const roles = await readJsonOrThrow<RolePlan>(await fetch(endpoint + "/preview", {
    method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ batch: point.batch }), signal,
  }));
  if (roles?.batch !== point.batch || !roles.fingerprint || !Array.isArray(roles.roles)) throw new Error("invalid preview");
  let plan = route && await previewIntegrationRestore(apiBase, route.opId, false, signal);
  const confirmDrift = plan?.refusalReason === "drift_requires_confirm";
  if (route && confirmDrift) plan = await previewIntegrationRestore(apiBase, route.opId, true, signal);
  return { roles, route: plan, confirmDrift };
}

// A snapshot contains the state before its write. Use the first retained write
// at or after this instant in the other journal, never a newer substitute.
function selectPoint(entries: Entry[], entry: Entry): Selection {
  const selected: Selection = { at: entry.at };
  for (const item of entries) {
    if (Date.parse(item.at) < Date.parse(entry.at)) break;
    if ("batch" in item) selected.roles = item;
    else selected.route = item;
  }
  if ("batch" in entry) selected.roles = entry;
  else selected.route = entry;
  const oldest = entries.findLast(item => ("batch" in item) !== ("batch" in entry));
  if (oldest && Date.parse(oldest.at) > Date.parse(entry.at)) {
    selected.later = { file: "batch" in oldest ? "agents/*.toml" : "models.json", at: oldest.at };
  }
  return selected;
}

export default function OmoHistory({ apiBase, active, rows, loading, failed, refresh, onDelete }: {
  apiBase: string;
  active: boolean;
  rows: IntegrationJournalRow[];
  loading: boolean;
  failed: boolean;
  refresh: () => void;
  onDelete: (row: IntegrationJournalRow) => void;
}) {
  const { t, locale } = useI18n();
  const [deleting, setDeleting] = useState<RolePoint | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [notice, setNotice] = useState<Warning | null>(null);
  const undo = notice?.undoId && rows.find(row => row.opId === notice.undoId && row.undoable);
  const load = useCallback(async (signal: AbortSignal) => {
    const data = await readJsonOrThrow<RoleHistory>(await fetch(apiBase + historyPath, { signal }), t("integrations.rollback.failed"));
    if (!Array.isArray(data?.points) || data.historyUnavailable) throw new Error(t("integrations.lazycodexRoles.history.unavailable"));
    return data;
  }, [apiBase, t]);
  const roles = useDataSurface(`omo-history:${apiBase}`, [apiBase], load, { enabled: active, isEmpty: data => !data.points.length });
  const entries: Entry[] = [...rows, ...(roles.state.data?.points ?? [])];
  entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const error = failed || roles.state.error != null;
  const reload = () => {
    refresh();
    void roles.refresh();
  };
  const describe = (setting: Setting) => {
    const model = setting.model ?? t("integrations.lazycodexRoles.none");
    return setting.effort ? `${model} (${setting.effort})` : model;
  };
  const render = (entry: Entry) => {
    const at = new Date(entry.at).toLocaleString(locale);
    const isBatch = "batch" in entry;
    const count = isBatch ? new Set(entry.changes.map(change => change.role)).size : 0;
    const title = isBatch ? t("integrations.lazycodexRoles.history.changed", { count }) : t(JOURNAL_KIND_KEY[entry.kind]);
    const file = isBatch ? (count === 1 ? entry.changes[0]!.path.split(/[\\/]/).pop() : "agents/*.toml") : "models.json";
    const mirror = isBatch && entry.mirrorChanged;
    const changes = !isBatch && entry.omoChanges;
    const selection = selectPoint(entries, entry);
    const gap = !isBatch && roles.state.data?.retiredAt?.some(at =>
      Date.parse(at) >= Date.parse(entry.at) && (!selection.roles || Date.parse(at) <= Date.parse(selection.roles.at)));
    const expired = gap || selection.roles?.incomplete || selection.route?.snapshot === "expired";
    const protect = t("integrations.lazycodexRoles.history.protected");
    return (
      <li key={isBatch ? "roles:" + entry.batch : "route:" + entry.opId} className="integration-history-row omo-point">
        <details className="omo-changes">
          <summary>
            <strong>{title}</strong>
            <code>{file}{mirror && ", omo.jsonc"}</code>
          </summary>
          {isBatch ? keyedRoleChanges(entry.changes).map(({ key, path, before, after }) => (
            <p key={key}><code>{path}</code><br />{describe(before)} → {describe(after)}</p>
          )) : (
            <p>
              <code>{entry.configPath}</code><br />
              {changes ? changes.fields.map(field => (
                <span key={field}><code>providers.opencodex.{field}</code>
                  {field === "models" && ` (${changes.beforeCount} → ${changes.afterCount})`}<br />
                </span>
              )) : t("integrations.lazycodexRoles.history.unknown")}
            </p>
          )}
          {mirror && <p><code>{roles.state.data?.omoJsonc?.path ?? "omo.jsonc"}</code></p>}
        </details>
        <time className="integration-history-at" dateTime={entry.at}>{at}</time>
        <div className="omo-actions">
          <button className="btn btn-ghost btn-sm" type="button" disabled={expired || error}
            onClick={() => { setNotice(null); setSelection(selection); }}>{t("integrations.action.restorePoint")}</button>
          <button className="btn btn-ghost btn-sm" type="button" disabled={!entry.deletable}
            title={entry.deletable ? undefined : protect} onClick={() => isBatch ? setDeleting(entry) : onDelete(entry)}
            aria-label={t("integrations.rollback.deleteAria", { at })}>{t("integrations.rollback.delete")}</button>
        </div>
        {expired && <span className="badge badge-muted">{t("integrations.action.snapshotExpired")}</span>}
      </li>
    );
  };

  return (
    <>
      {notice && <Notice tone="warn">
        {notice.message}
        {undo && <button className="btn btn-ghost btn-sm" type="button"
          onClick={() => setSelection({ route: undo, at: undo.at })}>{t("integrations.action.undo")} models.json</button>}
      </Notice>}
      {error && (
        <RetryNotice
          tone="warn"
          message={failed ? t("integrations.rollback.failed") : t("integrations.lazycodexRoles.history.unavailable")}
          onRetry={reload}
        />
      )}
      {loading || roles.state.showSkeleton ? <DataSurfaceSkeleton label={t("integrations.rollback.title")} rows={2} />
        : entries.length ? <>
          <p className="page-sub">{t("integrations.lazycodexRoles.history.protected")}</p>
          <HistoryList
            current={entries.filter(entry => !entry.deletable)}
            older={entries.filter(entry => entry.deletable)}
            render={render}
          />
        </>
        : !error && <InlineEmptyState variant="legacy-sub">{t("integrations.rollback.empty")}</InlineEmptyState>}
      {deleting && (
        <ConsequenceDialog copy={{
          titleKey: "integrations.dialog.deleteEntry.title",
          changesKey: "integrations.lazycodexRoles.history.delete",
          breakageKey: "integrations.dialog.deleteEntry.breakage",
          undoKey: "integrations.dialog.deleteEntry.undo",
          confirmKey: "integrations.dialog.deleteEntry.confirm",
          vars: { time: new Date(deleting.at).toLocaleString(locale) },
        }} onClose={() => setDeleting(null)} onConfirm={async () => {
          const response = await fetch(`${apiBase}${historyPath}?batch=${encodeURIComponent(deleting.batch)}`, { method: "DELETE" });
          if (response.status !== 404) {
            const result = await readJsonOrThrow<{ ok: boolean }>(response, t("integrations.rollback.failed"));
            if (!result?.ok) throw new Error(t("integrations.rollback.failed"));
          }
          setDeleting(null);
          await roles.refresh();
        }} />
      )}
      {selection?.roles ? (
        <PointDialog apiBase={apiBase} point={selection.roles} at={selection.at} route={selection.route} later={selection.later}
          describe={describe} onClose={() => setSelection(null)} onFinish={warning => {
            setNotice(warning);
            setSelection(null);
            invalidateClientResource(`lazycodex-role-models:${apiBase}`);
            reload();
          }} />
      ) : selection?.route && (
        <RestoreDialog apiBase={apiBase} row={selection.route} onClose={() => setSelection(null)}
          onRestored={() => { setNotice(null); reload(); }} onReconcile={reload} />
      )}
    </>
  );
}

function PointDialog({ apiBase, point, at, route, later, describe, onClose, onFinish }: {
  later?: Selection["later"];
  apiBase: string;
  point: RolePoint;
  at: string;
  route?: IntegrationJournalRow;
  describe: (setting: Setting) => string;
  onClose: () => void;
  onFinish: (warning: Warning | null) => void;
}) {
  const { t, locale } = useI18n();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [stale, setStale] = useState(false);
  const endpoint = apiBase + historyPath + "/restore";
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetchPointPreview(apiBase, endpoint, point, route, signal)
      .then(next => { if (!signal.aborted) setPreview(next); })
      .catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [apiBase, endpoint, point, route]);

  const apply = async (plan?: IntegrationMutationPlan) => {
    if (!preview?.roles.canApply || (route && !plan?.canApply)) return;
    let undoId: string | undefined;
    const warn = (message: string) => onFinish({
      message: route ? t("integrations.lazycodexRoles.history.partial") + " " + message : message,
      undoId,
    });
    if (route && plan) {
      try {
        const result = await restoreIntegration(apiBase, {
          opId: route.opId, confirmDrift: preview.confirmDrift, binding: bindingFor(plan),
        });
        if (!result.ok) throw new Error(t("integrations.error.unsafe"));
        undoId = result.opId;
      } catch (error) {
        if (!(error instanceof IntegrationApiError) || !error.stalePlan) throw error;
        const drift = error.stalePlan.refusalReason === "drift_requires_confirm";
        const fresh = drift ? await previewIntegrationRestore(apiBase, route.opId, true) : error.stalePlan;
        setPreview({ ...preview, route: fresh, confirmDrift: drift || preview.confirmDrift });
        setStale(true);
        return;
      }
    }
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ batch: point.batch, planFingerprint: preview.roles.fingerprint }),
      });
      if (!response.ok) {
        const conflict = await response.json() as { plan?: RolePlan; rolledBack?: boolean };
        if (response.status === 409 && !route && conflict.plan?.batch === point.batch && conflict.plan.fingerprint) {
          setPreview({ ...preview, roles: conflict.plan });
          setStale(true);
          return;
        }
        if (conflict.rolledBack === false) return warn(t("integrations.lazycodexRoles.history.rollbackFailed"));
        if (response.status < 500 || conflict.rolledBack) return warn(t("integrations.lazycodexRoles.history.refused"));
        return warn(t("integrations.lazycodexRoles.history.failed"));
      }
      const result = await readJsonOrThrow<{ ok: boolean; restores: string }>(response);
      if (!result?.ok || result.restores !== point.batch) throw new Error("unconfirmed");
    } catch {
      return warn(t("integrations.lazycodexRoles.history.failed"));
    }
    window.dispatchEvent(new window.CustomEvent(`lazycodex-roles-restored:${apiBase}`, {
      detail: preview.roles.roles.filter(row => row.status === "change").map(row => row.role),
    }));
    onFinish(null);
  };

  const roles = preview?.roles;
  const drift = roles?.drift || preview?.confirmDrift;
  const mirrorValue = (value: MirrorSetting) => describe({ model: value.model, effort: value.reasoning });
  const status = (value: string) => {
    if (value === "unchanged") return t("integrations.lazycodexRoles.history.unchanged");
    if (value === "missing" || value === "absent") return t("integrations.cursor.notFound");
    if (value === "blocked") return t("integrations.error.unsafe");
    if (value === "invalid") return t("integrations.lazycodexRoles.omoInvalidState");
    return t("integrations.lazycodexRoles.history.skipped");
  };
  return (
    <ConsequenceDialog
      copy={{
        titleKey: drift ? "integrations.restore.driftTitle" : "integrations.restore.title",
        changesKey: "integrations.lazycodexRoles.history.hint",
        breakageKey: route ? "integrations.restore.body" : "integrations.lazycodexRoles.history.scope",
        undoKey: "integrations.lazycodexRoles.history.undo",
        confirmKey: "integrations.restore.confirm",
        vars: { time: new Date(at).toLocaleString(locale) },
      }}
      plan={preview?.route}
      planLoading={!failed && !preview}
      planFailure={failed ? t("integrations.preview.failed") : roles && !roles.canApply ? t("integrations.error.unsafe") : null}
      planStale={stale}
      onClose={onClose}
      onConfirm={apply}
    >
      {roles && (
        <div className="omo-plan">
          {later && <Notice tone="warn">{t("integrations.lazycodexRoles.history.later", {
            file: later.file, time: new Date(later.at).toLocaleString(locale),
          })}</Notice>}
          {route && <p><code>{route.configPath}</code></p>}
          {roles.roles.map(row => (
            <p key={row.role}>
              <code>{row.path}</code><br />
              {row.status === "change" && row.current && (row.current.model !== row.target.model || row.current.effort !== row.target.effort)
                ? <><code>{describe(row.current)}</code> → <code>{describe(row.target)}</code></>
                : status(row.status === "change" ? "unchanged" : row.status)}
              {row.omo && <>
                <br /><code>{roles.omoJsonc.path} ({row.role})</code><br />
                <code>{mirrorValue(row.omo.current)}</code> → <code>{mirrorValue(row.omo.target)}</code>
              </>}
            </p>
          ))}
          {roles.omoJsonc.status !== "change" && <p><code>{roles.omoJsonc.path}</code><br />{status(roles.omoJsonc.status)}</p>}
        </div>
      )}
    </ConsequenceDialog>
  );
}
