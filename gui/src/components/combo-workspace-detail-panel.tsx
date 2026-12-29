import { comboPolicyValues } from "../combo-policies";
import { ComboPolicyFields } from "./combo-workspace-policies";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type ComboItem,
  type ProviderQuotaStates,
  comboQuotaState,
  comboModelId,
  comboPublicModelId,
  draftEquals,
  comboDefaultEfforts,
  updateComboAliasDraft,
  validateComboDraft,
} from "../combo-workspace-data";
import { IconChevron, IconTrash } from "../icons";
import { useT } from "../i18n/shared";
import { Notice, Switch } from "../ui";
import type { ModelOption, ProviderOption } from "./combo-workspace-types";
import { ComboCapabilities, EffortSelect } from "./combo-workspace-controls";
import { ComboRoutingEditor } from "./combo-workspace-fallback";
import { applySavedTargetOrder, mergeComboDraft } from "./combo-workspace-merge";
import { ComboJevDecisionSection } from "./combo-workspace-jev-decision";
import { clampedNumberInput, comboDraftErrorText } from "./combo-workspace-utils";
import type { JevDecisionRow } from "../jev-decision-service";
import { JevStatsPanel } from "./jev-stats-panel";
import { ComboProtocolPlan } from "./protocols/ComboProtocolPlan";

type DetailTab = "config" | "stats" | "about";

const DETAIL_TABS: readonly DetailTab[] = ["config", "about"];
const JEV_DETAIL_TABS: readonly DetailTab[] = ["config", "stats", "about"];

/*
 * A combo id can be any string, so it cannot go in a DOM id without escaping. These
 * ids only have to be unique within one mounted DetailPanel — the workspace renders a
 * single detail at a time, keyed by combo id — so the tab name alone is enough.
 */
const detailTabDomId = (tab: DetailTab) => `cws-detail-tab-${tab}`;
const detailPanelDomId = (tab: DetailTab) => `cws-detail-panel-${tab}`;
/** Stable default so an omitted combo list does not change identity every render. */
const NO_COMBOS: readonly ComboItem[] = [];

export function DetailPanel({
  apiBase,
  routingRevision,
  baseline,
  combos = NO_COMBOS,
  isCreate = false,
  otherIds,
  otherAliases,
  providerMap,
  providerQuotaStates,
  providers,
  models,
  capabilityModels = models,
  visionEnabled,
  onBack,
  onSaved,
  onRequestRemove,
  onSave,
  onDirtyChange,
  storedRemoved = false,
  mutationBlocked = false,
}: {
  /** Management API target; without it the candidate path preview is not offered and JEV stats use same-origin paths. */
  apiBase?: string;
  routingRevision?: string;
  baseline: ComboItem;
  /** All OTHER combos; a JEV decision model may not name this combo or any JEV combo. */
  combos?: readonly ComboItem[];
  isCreate?: boolean;
  /** Ids of all OTHER combos — rename collisions validate against these. */
  otherIds: string[];
  /** Aliases of all OTHER combos — alias uniqueness validates against these. */
  otherAliases: string[];
  providerMap: Readonly<Record<string, JevDecisionRow>>;
  providerQuotaStates: ProviderQuotaStates;
  providers: ProviderOption[];
  models: ModelOption[];
  capabilityModels?: ModelOption[];
  /** Vision Sidecar enabled state; undefined = unknown, renders no warning. */
  visionEnabled?: boolean;
  onBack?: () => void;
  onSaved: (item: ComboItem) => void;
  onRequestRemove?: () => void;
  /** `isCreate` saves create-only: the server refuses an id that is already taken. */
  onSave: (item: ComboItem, isCreate: boolean, renameFrom?: string, stored?: ComboItem | null) => Promise<{ ok: boolean; error?: string; item?: ComboItem; warning?: string }>;
  onDirtyChange: (dirty: boolean) => void;
  /** The server no longer has this combo while the draft is kept; Recreate creates it from the draft only if the id is still free. */
  storedRemoved?: boolean;
  mutationBlocked?: boolean;
}) {
  const t = useT();
  const [tab, setTab] = useState<DetailTab>("config");
  const detailTabs = !isCreate && baseline.strategy === "jev" ? JEV_DETAIL_TABS : DETAIL_TABS;

  /*
   * Arrow/Home/End traversal, matching ProviderDetails. Without it the tablist is two
   * ordinary tab stops, which is not what a `tablist` role promises.
   */
  const onDetailTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % detailTabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + detailTabs.length) % detailTabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = detailTabs.length - 1;
    else return;
    event.preventDefault();
    setTab(detailTabs[next]!);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]
      ?.focus();
  }, [detailTabs]);
  const [draft, setDraft] = useState<ComboItem>(baseline);
  const draftRef = useRef(draft);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const dirty = !draftEquals(draft, baseline);
  const allTargetsExhausted = comboQuotaState(draft.targets, providerQuotaStates, providerMap) === "exhausted";
  const baselineSyncKey = JSON.stringify([baseline.revision, comboPolicyValues(baseline), baseline.id, baseline.description, baseline.alias, baseline.nativeAlias, baseline.displayName, baseline.strategy, baseline.stickyLimit, baseline.defaultEffort, baseline.imageInput, baseline.reasoningEffortMode, baseline.defaultEffortMode, baseline.cooldownMs, baseline.waitForCooldownMs, baseline.decisionProvider, baseline.decisionModel, baseline.decisionTimeoutMs, baseline.sessionPin === undefined, baseline.sessionPin, Boolean(baseline.allowMeteredTargets), Boolean(baseline.quotaOnlyFallback), Boolean(baseline.preserveFallbackModel), baseline.targets.map(t => [t.provider, t.model, t.weight, t.reasoningEfforts, t.speedTiers, t.modelProfile, Boolean(t.metered), Boolean(t.lastResort), t.costTier])]);
  const effortMap = useMemo(() => {
    const map = new Map<string, string[] | undefined>();
    for (const model of capabilityModels) {
      map.set(`${model.provider}/${model.id}`, model.reasoningEfforts);
    }
    return map;
  }, [capabilityModels]);
  const allowedEfforts = comboDefaultEfforts(draft, effortMap);
  const unionEffort = draft.capabilityPolicy === "union" && draft.reasoningEffortMode === "adaptive";

  const updateDraft = useCallback((updater: (prev: ComboItem) => ComboItem) => {
    const next = updater(draft);
    draftRef.current = next;
    setDraft(next);
    onDirtyChange(!draftEquals(next, baseline));
  }, [draft, baseline, onDirtyChange]);

  // The draft starts from the baseline, so only a later baseline change resets it. Resetting on
  // mount ran after the first paint and could undo an edit made in that window.
  const syncedBaselineKey = useRef(baselineSyncKey);
  // A save compares against the baseline this draft was synced from, which a poll can outrun.
  const draftBaseline = useRef(baseline);
  useEffect(() => {
    if (syncedBaselineKey.current === baselineSyncKey) return;
    const timer = window.setTimeout(() => {
      const result = mergeComboDraft(draftBaseline.current, draftRef.current, baseline);
      syncedBaselineKey.current = baselineSyncKey;
      draftBaseline.current = baseline;
      draftRef.current = result.merged;
      setDraft(result.merged);
      setConflicts(current => [...new Set([...current, ...result.conflicts])]);
      setMsg(current => current?.text === t("pws.draftConflict") ? current : null);
      onDirtyChange(!draftEquals(result.merged, baseline));
    }, 0);
    return () => window.clearTimeout(timer);
    // oxlint-disable-next-line react/react-compiler -- existing exhaustive-deps exception is intentional
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: key captures baseline payload
  }, [baselineSyncKey]);

  // A removed combo has no revision to check against: say so, and offer Recreate instead of Save.
  useEffect(() => {
    if (storedRemoved) setMsg({ ok: false, text: t("cws.removedOnServer") });
  }, [storedRemoved, t]);

  const copyModel = async () => {
    try {
      await navigator.clipboard.writeText(baseline.model);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      /* ignore */
    }
  };

  const save = async () => {
    if (conflicts.length) return;
    let workingDraft = draft;
    if (syncedBaselineKey.current !== baselineSyncKey) {
      const result = mergeComboDraft(draftBaseline.current, draftRef.current, baseline);
      syncedBaselineKey.current = baselineSyncKey;
      draftBaseline.current = baseline;
      draftRef.current = result.merged;
      workingDraft = result.merged;
      setDraft(result.merged);
      onDirtyChange(!draftEquals(result.merged, baseline));
      if (result.conflicts.length) {
        setConflicts(result.conflicts);
        return;
      }
    }
    const code = validateComboDraft(workingDraft, {
      existingIds: otherIds,
      existingAliases: otherAliases,
      combos,
      isCreate,
      providers: providerMap,
    });
    if (code) {
      setMsg({ ok: false, text: comboDraftErrorText(t, code, workingDraft, providerMap) });
      return;
    }
    setBusy(true);
    const trimmedId = workingDraft.id.trim();
    const alias = workingDraft.alias?.trim() || null;
    const displayName = workingDraft.displayName?.trim() || null;
    const item = {
      ...workingDraft,
      id: trimmedId,
      alias,
      displayName,
      model: comboPublicModelId(trimmedId, alias),
      // The server keeps these only for JEV, so the saved baseline must not carry stale ones.
      ...(workingDraft.strategy === "jev" ? {} : {
        decisionProvider: null, decisionModel: null, decisionTimeoutMs: null, sessionPin: undefined,
        decisionQuotaSignals: undefined, decisionQuotaTiers: undefined,
        jevSubscriptionFallback: undefined, jevEffortMode: undefined,
      }),
    };
    const recreate = !isCreate && storedRemoved;
    const renameFrom = !isCreate && !recreate && trimmedId !== baseline.id ? baseline.id : undefined;
    try {
      const res = await onSave(item, isCreate || recreate, renameFrom, isCreate || recreate ? null : draftBaseline.current);
      if (!res.ok) {
        setMsg({ ok: false, text: res.error || t("cws.saveFailed") });
        return;
      }
      setMsg({
        ok: !res.warning,
        text: res.warning ?? (isCreate ? t("cws.created", { model: item.model }) : t("cws.saved")),
      });
      const saved = res.item ?? item;
      draftBaseline.current = saved;
      draftRef.current = saved;
      setDraft(saved);
      setConflicts([]);
      onSaved(saved);
    } finally {
      setBusy(false);
    }
  };

  const headerModel = isCreate
    ? (draft.id.trim() ? comboPublicModelId(draft.id, draft.alias) : t("cws.addTitle"))
    : baseline.model;

  return (
    <div className="combos-workspace-detail">
      <div className="combos-workspace-detail-head">
        {onBack && (
          <button type="button" className="btn btn-ghost btn-sm pwi-back-overview" onClick={onBack} aria-label={t("cws.backToAll")}>
            <IconChevron style={{ width: 14, height: 14, transform: "rotate(180deg)" }} aria-hidden="true" />
            {t("cws.allCombos")}
          </button>
        )}
        <h2 tabIndex={-1} className={`combos-workspace-detail-title${isCreate && !draft.id.trim() ? " combos-workspace-detail-title--label" : ""}`}>{headerModel}</h2>
        {!isCreate && (
          <>
            <button type="button" className="chip cwi-copy-chip" onClick={() => { void copyModel(); }} title={t("cws.copyModel")}>
              {copied ? t("cws.copied") : t("cws.copyModel")}
            </button>
            <span className="sr-only" role="status" aria-live="polite">
              {copied ? t("cws.copied") : ""}
            </span>
          </>
        )}
        <div className="combos-workspace-detail-actions">
          {!isCreate && onRequestRemove && (
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy || mutationBlocked} onClick={onRequestRemove}>
              <IconTrash width={14} height={14} /> {t("common.remove")}
            </button>
          )}
          <button id={isCreate ? "cwi-edit-create" : "cwi-edit-save"} type="button" className="btn btn-primary btn-sm" disabled={mutationBlocked || (!isCreate && !dirty) || busy || allTargetsExhausted || conflicts.length > 0} onClick={() => { void save(); }}>
            {busy ? t("common.saving") : t(isCreate ? "cws.create" : storedRemoved ? "cws.recreate" : "common.save")}
          </button>
        </div>
      </div>

      {msg && <Notice tone={msg.ok ? "ok" : "err"}>{msg.text}</Notice>}
      {conflicts.length > 0 && <Notice tone="err">
        {t("pws.draftConflictFields")} {conflicts.map(key => key === "targets order" ? t("cws.targets.order") : key).join(", ")} {t("pws.draftConflictResolveFirst")}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
          updateDraft(current => {
            const next = { ...current };
            for (const conflict of conflicts) {
              if (conflict === "targets order") continue;
              Object.assign(next, { [conflict]: draftBaseline.current[conflict as keyof ComboItem] });
            }
            // An order conflict takes the saved order alone; membership and target fields stay merged.
            if (conflicts.includes("targets order") && !conflicts.includes("targets")) {
              next.targets = applySavedTargetOrder(next.targets, draftBaseline.current.targets);
            }
            return next;
          });
          setConflicts([]);
        }}>{t("pws.draftConflictUseSaved")}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConflicts([])}>{t("pws.draftConflictKeepDraft")}</button>
      </Notice>}
      {allTargetsExhausted && (
        <div className="cwi-quota-banner" role="status" aria-live="polite">
          {t("cws.quota.allExhausted")}
        </div>
      )}

      {/*
        Pills, not an underline row. Combos is a tab of the Models page now, so an
        underline strip here would sit directly under the page strip — two rows of the
        same visual language stacked, which reads as two navigation levels rather than
        one page's facets.

        The roles stay `tablist`/`tab`/`aria-selected`: these control a real tabpanel
        below, so this is a tab set wearing pill styling, not a filter. The
        `radiogroup` shape used by `.models-segmented` would misdescribe the widget.
      */}
      <div className="segmented combos-workspace-segmented" role="tablist" aria-label={t("cws.tabsLabel")}>
        {detailTabs.map((candidate, index) => (
          <button
            key={candidate}
            type="button"
            role="tab"
            id={detailTabDomId(candidate)}
            aria-selected={tab === candidate}
            aria-controls={detailPanelDomId(candidate)}
            // Roving tabindex: the tablist is one tab stop, and arrows move within it.
            tabIndex={tab === candidate ? 0 : -1}
            className={`btn btn-sm ${tab === candidate ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setTab(candidate)}
            onKeyDown={event => onDetailTabKeyDown(event, index)}
          >
            {t(candidate === "config"
              ? "cws.tab.config"
              : candidate === "stats"
                ? "cws.jev.stats.tab"
                : "cws.tab.about")}
          </button>
        ))}
      </div>

      {/*
        All panels stay in the tree, the inactive ones `hidden`. A single panel whose id
        followed the active tab left the OTHER tab's `aria-controls` pointing at an
        element that did not exist — a broken IDREF on whichever tab was not selected.
      */}
      <div
        className="combos-workspace-tab-content"
        role="tabpanel"
        id={detailPanelDomId("config")}
        aria-labelledby={detailTabDomId("config")}
        hidden={tab !== "config"}
      >
        {(
          <div className="cwi-form-grid">
            <ComboRoutingEditor
              apiBase={apiBase}
              routingRevision={routingRevision}
              draft={draft}
              providers={providers}
              models={models}
              capabilityModels={capabilityModels}
              providerQuotaStates={providerQuotaStates}
              disabled={busy}
              onChange={(patch) => updateDraft((d) => ({ ...d, ...patch }))}
            />
            <div className="cwi-field">
              <label htmlFor="cwi-edit-id">{t("cws.field.id")}</label>
              <input
                id="cwi-edit-id"
                className="input mono"
                value={draft.id}
                disabled={busy}
                onChange={(e) => updateDraft((d) => ({
                  ...d,
                  id: e.target.value,
                  model: comboPublicModelId(e.target.value, d.alias),
                }))}
              />
              <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
                {isCreate
                  ? t("cws.field.idInternalHint")
                  : t("cws.field.idHintEdit", { model: comboPublicModelId(draft.id, draft.alias) })}
              </p>
            </div>
            <div className="cwi-field">
              <label htmlFor="cwi-edit-alias">{t("cws.field.alias")}</label>
              <input
                id="cwi-edit-alias"
                className="input mono"
                value={draft.alias ?? ""}
                placeholder={comboModelId(draft.id.trim() || "…")}
                disabled={busy}
                onChange={(e) => updateDraft((d) => updateComboAliasDraft(d, e.target.value))}
              />
              <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
                {t("cws.field.aliasHint")}
              </p>
            </div>
            <div className="cwi-field">
              <Switch on={draft.nativeAlias} disabled={busy} label={t("cws.field.nativeAlias")} showLabel onClick={() => updateDraft((d) => ({ ...d, nativeAlias: !d.nativeAlias }))} />
              <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
                {t("cws.field.nativeAliasHint")}
              </p>
            </div>
            <div className="cwi-field">
              <label htmlFor="cwi-edit-display-name">{t("cws.field.displayName")}</label>
              <input
                id="cwi-edit-display-name"
                className="input"
                value={draft.displayName ?? ""}
                maxLength={128}
                disabled={busy}
                onChange={(e) => updateDraft((d) => ({ ...d, displayName: e.target.value || null }))}
              />
              <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
                {t("cws.field.displayNameHint")}
              </p>
            </div>
            {draft.strategy === "jev" && (
              <ComboJevDecisionSection
                idPrefix="cwi-edit"
                apiBase={apiBase}
                combo={draft}
                combos={combos}
                providers={providers}
                models={models}
                decisionProvider={draft.decisionProvider ?? null}
                decisionModel={draft.decisionModel ?? null}
                decisionTimeoutMs={draft.decisionTimeoutMs ?? null}
                sessionPin={draft.sessionPin}
                disabled={busy}
                onChange={(patch) => updateDraft((d) => ({ ...d, ...patch }))}
              />
            )}
            <div className="cwi-field">
              <label htmlFor="cwi-effort">{t("cws.field.defaultEffort")}</label>
              <EffortSelect
                id="cwi-effort"
                value={draft.defaultEffort}
                disabled={busy}
                allowedEfforts={allowedEfforts}
                unionEffort={unionEffort}
                onChange={(defaultEffort) => updateDraft((d) => ({ ...d, defaultEffort }))}
              />
              <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
                {t(unionEffort ? "cws.policy.unionEfforts" : "cws.field.defaultEffortHint")}
              </p>
            </div>
            {draft.strategy === "round-robin" && (
              <div className="cwi-field">
                <label htmlFor="cwi-sticky">{t("cws.field.stickyLimit")}</label>
                <input
                  id="cwi-sticky"
                  className="input mono"
                  type="number"
                  min={1}
                  max={100}
                  value={draft.stickyLimit}
                  disabled={busy}
                  onChange={(e) => {
                    const stickyLimit = clampedNumberInput(e.target.value, 1, 100);
                    if (stickyLimit === undefined) return;
                    updateDraft((d) => ({ ...d, stickyLimit }));
                  }}
                />
              </div>
            )}
            <ComboCapabilities
              targets={draft.targets}
              models={capabilityModels}
              capabilityPolicy={draft.capabilityPolicy}
              imageInput={draft.imageInput ?? "auto"}
              reasoningEffortMode={draft.reasoningEffortMode ?? "strict"}
              visionEnabled={visionEnabled}
              disabled={busy}
              onChange={(patch) => updateDraft((d) => ({ ...d, ...patch }))}
            />
            <ComboPolicyFields draft={draft} disabled={busy}
              onChange={(patch) => updateDraft((d) => ({ ...d, ...patch }))} />
          </div>
        )}
        {!isCreate && apiBase !== undefined && <ComboProtocolPlan apiBase={apiBase} model={baseline.model} dirty={dirty} />}
      </div>

      {!isCreate && baseline.strategy === "jev" && (
        <div
          className="combos-workspace-tab-content"
          role="tabpanel"
          id={detailPanelDomId("stats")}
          aria-labelledby={detailTabDomId("stats")}
          hidden={tab !== "stats"}
        >
          <JevStatsPanel apiBase={apiBase ?? ""} comboId={baseline.id} active={tab === "stats"} />
        </div>
      )}

      {/*
        `tabIndex={0}` because this panel holds no focusable descendants: without it,
        Tab out of the tablist would skip the content the tab just revealed.
      */}
      <div
        className="combos-workspace-tab-content"
        role="tabpanel"
        id={detailPanelDomId("about")}
        aria-labelledby={detailTabDomId("about")}
        hidden={tab !== "about"}
        tabIndex={0}
      >
        <section className="pwi-section">
          <h3 className="pwi-section-title">{t("cws.aboutTitle")}</h3>
          <p className="muted" style={{ margin: 0, maxWidth: "70ch", overflowWrap: "anywhere" }}>{t("cws.aboutBody")}</p>
        </section>
      </div>
    </div>
  );
}
