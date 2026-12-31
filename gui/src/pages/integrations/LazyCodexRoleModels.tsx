import { useCallback, useLayoutEffect, useReducer, useRef, useState } from "react";
import { invalidateClientResource, setClientResourceData } from "../../client-resource";
import { InlineEmptyState, RetryNotice } from "../../components/shared/FeedbackBanner";
import { buildModelSelectOptions } from "../../components/shared/model-picker-options";
import { useDataSurface } from "../../data-surface";
import { readJsonOrThrow } from "../../fetch-json";
import { useT, type TKey } from "../../i18n/translation-context";
import { Notice, Select, type SelectOption } from "../../ui";
import LazyCodexRoleAutoAssign, { type SavedRole } from "./LazyCodexRoleAutoAssign";

interface RoleRow {
  role: string;
  model: string | null;
  effort: string | null;
  omoJsoncModel: string | null;
}

type OmoFileState = "absent" | "invalid" | "unreadable" | "present";
interface RoleResult { role: string; tone: "ok" | "warn" | "err"; text: string }

interface RoleModels {
  detected: boolean;
  roles: RoleRow[];
  omoJsonc: { state: OmoFileState } | null;
  available: string[];
  efforts: string[];
  reconcileSeq?: number;
}

function mirrorNotice(status: string | undefined): TKey | undefined {
  if (!status || status === "written" || status === "unchanged") return;
  if (status === "absent") return "integrations.lazycodexRoles.omoAbsent";
  if (status === "invalid") return "integrations.lazycodexRoles.omoInvalid";
  return "integrations.lazycodexRoles.omoFailed";
}

function recordRoleResult(previous: RoleResult[], next: RoleResult | Set<string>): RoleResult[] {
  if (next instanceof Set) return previous.filter(item => !next.has(item.role));
  return [...previous.filter(item => item.role !== next.role && item.tone !== "ok"), next];
}

function useRoleEdits(apiBase: string) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [effortDrafts, setEffortDrafts] = useState<Record<string, string>>({});
  const [mirrorRetries, setMirrorRetries] = useState<Record<string, { sent: string | null | undefined }>>({});
  const [pendingReconcile, setPendingReconcile] = useState<Record<string, number>>({});
  const [results, reportResult] = useReducer(recordRoleResult, []);

  useLayoutEffect(() => {
    const eventName = `lazycodex-roles-restored:${apiBase}`;
    const restored = (event: Event) => {
      const roles = new Set((event as CustomEvent<string[]>).detail);
      const retain = <T,>(values: Record<string, T>) =>
        Object.fromEntries(Object.entries(values).filter(([role]) => !roles.has(role)));
      reportResult(roles);
      setDrafts(retain);
      setEffortDrafts(retain);
      setMirrorRetries(retain);
      setPendingReconcile(retain);
    };
    window.addEventListener(eventName, restored);
    return () => window.removeEventListener(eventName, restored);
  }, [apiBase]);

  return {
    drafts, setDrafts, effortDrafts, setEffortDrafts, mirrorRetries, setMirrorRetries,
    pendingReconcile, setPendingReconcile, results, reportResult,
  };
}

export default function LazyCodexRoleModels({ apiBase, active }: { apiBase: string; active: boolean }) {
  const t = useT();
  const {
    drafts, setDrafts, effortDrafts, setEffortDrafts, mirrorRetries, setMirrorRetries,
    pendingReconcile, setPendingReconcile, results, reportResult,
  } = useRoleEdits(apiBase);
  const [pending, setPending] = useState<string | null>(null);
  const saveSeqRef = useRef(0);
  const [saveCounts, setSaveCounts] = useState<Record<string, number>>({});

  const load = useCallback(async (signal: AbortSignal): Promise<RoleModels> => {
    const reconcileSeq = saveSeqRef.current;
    const roles = await readJsonOrThrow<{ lazycodex?: { detected?: boolean }; roles?: RoleRow[]; omoJsonc?: { state: OmoFileState } | null }>(
      await fetch(`${apiBase}/api/codex-agent-roles`, { signal }),
      t("integrations.lazycodexRoles.loadFailed"),
    );
    if (roles?.lazycodex?.detected !== true) return { detected: false, roles: [], omoJsonc: null, available: [], efforts: [], reconcileSeq };
    // The effort list is the one the Subagents page offers for its delegation model. It only adds
    // choices, so a failed lookup leaves each row with its pinned effort instead of failing the table.
    const [models, delegation] = await Promise.all([
      fetch(`${apiBase}/api/subagent-models`, { signal })
        .then(response => readJsonOrThrow<{ available?: string[] }>(response, t("integrations.lazycodexRoles.loadFailed"))),
      fetch(`${apiBase}/api/injection-model`, { signal })
        .then(response => readJsonOrThrow<{ efforts?: string[] }>(response, t("integrations.lazycodexRoles.loadFailed")))
        .catch(() => null),
    ]);
    return {
      detected: true,
      roles: roles.roles ?? [],
      omoJsonc: roles.omoJsonc ?? null,
      available: models?.available ?? [],
      efforts: delegation?.efforts ?? [],
      reconcileSeq,
    };
  }, [apiBase, t]);

  const resourceKey = `lazycodex-role-models:${apiBase}`;
  const resource = useDataSurface<RoleModels>(resourceKey, [apiBase], load, {
    isEmpty: data => data.roles.length === 0,
    enabled: active,
  });
  const data = resource.state.data;
  const latestData = useRef(data);
  useLayoutEffect(() => { latestData.current = data; }, [data]);

  // An undefined model saves the effort alone and leaves the role's model pin, or its inheritance,
  // as it is. Auto-assign and model picks always pass a model. A save resolves to the batch the
  // server recorded it in (absent when nothing was written or recorded), or null when it failed.
  const save = async (
    role: string,
    model: string | undefined,
    effort: string | null | undefined = undefined,
    displayedEffort?: string,
    batch?: string,
  ): Promise<SavedRole | null> => {
    if (pending !== null) return null;
    // An omitted effort still carries a pending omo.jsonc retry's effort, so a later save from any
    // path (the row or auto-assign) cannot drop it. An explicit effort replaces the retry.
    const sent = effort === undefined ? mirrorRetries[role]?.sent : effort;
    if (model === undefined && sent === undefined) return null;
    setPending(role);
    try {
      const response = await fetch(`${apiBase}/api/codex-agent-roles/${encodeURIComponent(role)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(model !== undefined ? { model } : {}),
          ...(sent !== undefined ? { effort: sent } : {}),
          ...(batch !== undefined ? { batch } : {}),
        }),
      });
      const payload = await readJsonOrThrow<{ omoJsonc?: { status?: string }; batch?: string }>(
        response,
        t("integrations.lazycodexRoles.saveFailed", { role }),
      );
      const omoStatus = payload?.omoJsonc?.status;
      const confirmed = latestData.current;
      const confirmedRow = confirmed?.roles.find(row => row.role === role);
      const confirmedEffort = sent === undefined
        ? confirmedRow ? confirmedRow.effort ?? null : displayedEffort || null
        : sent;
      const shownEffort = confirmedEffort ?? "";
      const confirmedModel = model ?? confirmedRow?.model ?? null;
      const saveSeq = saveSeqRef.current + 1;
      saveSeqRef.current = saveSeq;
      const partialSave = model === undefined || sent === undefined;
      setSaveCounts(previous => ({ ...previous, [role]: saveSeq }));
      setPendingReconcile(previous => {
        if (partialSave) return { ...previous, [role]: saveSeq };
        if (!(role in previous)) return previous;
        const { [role]: _cleared, ...rest } = previous;
        return rest;
      });
      if (confirmed) {
        const next = {
          ...confirmed,
          roles: confirmed.roles.map(row => row.role === role ? {
            ...row,
            model: model ?? row.model,
            effort: confirmedEffort,
            omoJsoncModel: model !== undefined && (omoStatus === "written" || omoStatus === "unchanged") ? model : row.omoJsoncModel,
          } : row),
        };
        latestData.current = next;
        setClientResourceData(resourceKey, next);
      }
      const notice = mirrorNotice(omoStatus);
      const shownModel = confirmedModel ?? t("integrations.lazycodexRoles.none");
      const picked = shownEffort ? `${shownModel} · ${shownEffort}` : shownModel;
      reportResult(notice
        ? { role, tone: "warn", text: t(notice, { role, model: picked }) }
        : { role, tone: "ok", text: t("integrations.lazycodexRoles.saved", { role, model: picked }) });
      const mirrorFailed = omoStatus === "write_failed" || omoStatus === "invalid";
      const keepOnFailure = <T,>(current: Record<string, T>, value: T): Record<string, T> => {
        const { [role]: _previous, ...rest } = current;
        return mirrorFailed ? { ...rest, [role]: value } : rest;
      };
      setDrafts(current => keepOnFailure(current, model ?? ""));
      setEffortDrafts(current => keepOnFailure(current, shownEffort));
      setMirrorRetries(current => keepOnFailure(current, { sent }));
      invalidateClientResource(`omo-history:${apiBase}`);
      resource.refresh();
      return { batch: payload?.batch };
    } catch {
      reportResult({ role, tone: "err", text: t("integrations.lazycodexRoles.saveFailed", { role }) });
      return null;
    } finally {
      setPending(null);
    }
  };

  const optionsFor = (row: RoleRow, draft: string): SelectOption[] => buildModelSelectOptions(data?.available, {
    unsetLabel: draft === "" ? t("integrations.lazycodexRoles.choose") : undefined,
    current: row.model ?? undefined,
    formatLabel: value => value,
    formatStale: value => value,
    stalePlacement: "prepend",
  });

  if (resource.state.kind === "failed-cold") {
    return (
      <RetryNotice
        message={t("integrations.lazycodexRoles.loadFailed")}
        onRetry={() => void resource.refresh()}
      />
    );
  }
  if (!data?.detected) return null;

  const settledSeq = data.reconcileSeq ?? 0;
  const reconciling: Record<string, "pending" | "failed"> = {};
  for (const [role, targetSeq] of Object.entries(pendingReconcile)) {
    if (settledSeq < targetSeq) reconciling[role] = resource.refreshing ? "pending" : "failed";
  }

  return (
    <section id="lazycodex-role-models" className="lazycodex-role-models" aria-labelledby="lazycodex-role-models-title">
      <h4 id="lazycodex-role-models-title">{t("integrations.lazycodexRoles.title")}</h4>
      {data.omoJsonc?.state === "invalid" && <Notice tone="warn">{t("integrations.lazycodexRoles.omoInvalidState")}</Notice>}
      {pending === null && results.map(item => <Notice key={item.role} tone={item.tone}>{item.text}</Notice>)}
      {data.roles.length === 0 ? (
        <InlineEmptyState variant="legacy-sub">{t("integrations.lazycodexRoles.empty")}</InlineEmptyState>
      ) : (
        <>
        <LazyCodexRoleAutoAssign
          apiBase={apiBase}
          saveCounts={saveCounts}
          hasWarning={role => results.some(item => item.role === role && item.tone !== "ok")}
          reconciling={reconciling}
          retryRefresh={() => resource.refresh()}
          roles={data.roles}
          busy={pending !== null}
          apply={(role, model, effort, batch) => save(role, model, effort, undefined, batch)}
        />
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>{t("integrations.lazycodexRoles.role")}</th>
                <th>{t("integrations.lazycodexRoles.current")}</th>
                <th>{t("integrations.lazycodexRoles.model")} · {t("integrations.lazycodexRoles.effort")}</th>
              </tr>
            </thead>
            <tbody>
              {data.roles.map(row => {
                const draft = drafts[row.role] ?? row.model ?? "";
                const effortDraft = effortDrafts[row.role] ?? row.effort ?? "";
                const effortChanged = effortDraft !== (row.effort ?? "");
                // A role that inherits its model has an empty model draft; its effort still saves alone.
                const changed = (draft !== "" && draft !== row.model) || effortChanged;
                const pendingMirror = mirrorRetries[row.role];
                // Without a model draft, a retry needs the effort it resends, including a null clear.
                const retryMirror = pendingMirror !== undefined && (draft !== "" || pendingMirror.sent !== undefined);
                return (
                  <tr key={row.role}>
                    <td><code>{row.role}</code></td>
                    <td>
                      {row.model
                        ? <code>{row.effort ? `${row.model} · ${row.effort}` : row.model}</code>
                        : <>
                          <span className="integration-meta">{t("integrations.lazycodexRoles.none")}</span>
                          {row.effort && <> · <code>{row.effort}</code></>}
                        </>}
                    </td>
                    <td>
                      <div className="lazycodex-role-models-edit">
                        <Select
                          value={draft}
                          options={optionsFor(row, draft)}
                          label={t("integrations.lazycodexRoles.modelFor", { role: row.role })}
                          title={draft || undefined}
                          disabled={pending !== null}
                          onChange={value => setDrafts(current => ({ ...current, [row.role]: value }))}
                        />
                        <Select
                          value={effortDraft}
                          options={[
                            { value: "", label: t("integrations.lazycodexRoles.effortDefault") },
                            ...[...new Set([...(row.effort ? [row.effort] : []), ...data.efforts])].map(value => ({ value, label: value })),
                          ]}
                          label={t("integrations.lazycodexRoles.effortFor", { role: row.role })}
                          disabled={pending !== null}
                          onChange={value => setEffortDrafts(current => ({ ...current, [row.role]: value }))}
                        />
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={!(changed || retryMirror) || pending !== null}
                          onClick={() => void save(row.role, draft || undefined, effortChanged ? effortDraft || null : undefined, row.effort ?? "")}
                        >
                          {pending === row.role
                            ? t("common.saving")
                            : retryMirror && !changed ? t("integrations.lazycodexRoles.retryMirror") : t("common.save")}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      )}
    </section>
  );
}
