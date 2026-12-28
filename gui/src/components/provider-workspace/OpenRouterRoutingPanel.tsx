/**
 * OpenRouterRoutingPanel — choose which inference providers OpenRouter uses for one model, or for
 * every model without its own rule, from OpenRouter's live endpoint list and its prices.
 *
 * Shown in a canonical OpenRouter provider's Settings tab. One rule is one save through the same
 * PATCH callback as the settings form (onUpdateProvider), outside the form draft. Routing only
 * travels on the Chat Completions wire, so a legacy openai-responses row moves to openai-chat in the
 * same PATCH, and the editor says so next to the button that does it.
 *
 * Interaction model:
 * - The editor opens where its rule lives (in place of the rule row, or at the end of the list for a
 *   new rule) and collapses back along the same path. Focus follows: into the editor on open, back
 *   to the control that opened it (or to the new rule) on close. Escape cancels.
 * - Motion is a critically damped spring that starts from the on-screen value, so a second click
 *   mid-animation redirects it. Reduced motion swaps height and position changes for a short fade.
 * - Selected providers reorder by direct manipulation: the row follows the pointer from where it was
 *   grabbed, neighbours make room on a spring, the list edges resist, and release hands the pointer
 *   velocity to the settle spring. The grip also moves a row with the arrow keys.
 * - A whole table row is the hit target. Selection and emphasis stay in grayscale; colour is kept for
 *   status (saved) and warning (no tool calls).
 * - Removing a rule is immediate and can be undone.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  AnimatePresence,
  LazyMotion,
  m,
  MotionConfig,
  useDragControls,
  useMotionValue,
  useReducedMotion,
  type Transition,
} from "motion/react";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { formatTokens } from "../../format-tokens";
import { useI18n, useT, type TKey } from "../../i18n/shared";
import { IconArrowUp, IconCheck, IconGrip, IconPencil, IconPlus, IconTrash, IconX } from "../../icons";
import {
  cheapestPrices,
  draftToRouting,
  formatPerMillion,
  isPanelRouting,
  moveTag,
  routedModelIds,
  routingAsText,
  routingToDraft,
  shouldReorder,
  sortEndpoints,
  toggleTag,
  type OpenRouterEndpointSort,
  type OpenRouterEndpointSummary,
  type OpenRouterProviderRouting,
  type OpenRouterRoutingMode,
} from "../../provider-workspace/openrouter-routing";
import { loadChunk } from "../../lib/chunk-recovery";
import { Notice } from "../../ui";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import { OPENROUTER_ENDPOINTS_PATH } from "../../../../src/providers/openrouter-routing-contract";
import type { ProviderUpdateCallback, ProviderUpdatePatch, WorkspaceItem } from "./types";

/** The same lazily loaded feature bundle the segmented controls use (drag + layout projection). */
const loadMotionFeatures = () => loadChunk(() => import("../ui-v2/segment-thumb-features"), { part: "segment-thumb-features" }).then(mod => mod.default);

/** Critically damped (no overshoot), ~0.35 s response: the default for anything the UI moves. */
const SETTLE: Transition = { type: "spring", bounce: 0, duration: 0.35 };
const FADE: Transition = { duration: 0.15, ease: "easeOut" };
/** Release after a drag carries momentum, so it may overshoot slightly (damping ratio ~0.9). */
const DRAG_RELEASE = { bounceStiffness: 450, bounceDamping: 38 } as const;
const SAVED_FLASH_MS = 2400;

/**
 * Presence for anything that appears in the flow: it grows from where it sits and collapses back along
 * the same path. Reduced motion keeps only a short cross-fade.
 */
function revealProps(reduce: boolean) {
  return reduce
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: FADE }
    : {
      initial: { height: 0, opacity: 0, overflow: "hidden" },
      animate: { height: "auto", opacity: 1, transitionEnd: { overflow: "visible" } },
      exit: { height: 0, opacity: 0, overflow: "hidden" },
      transition: SETTLE,
    };
}
const UNDO_WINDOW_MS = 8000;

const MODES: OpenRouterRoutingMode[] = ["prefer", "strict", "only"];
const MODE_TITLES: Record<OpenRouterRoutingMode, TKey> = {
  prefer: "pws.orRouting.modePrefer",
  strict: "pws.orRouting.modeStrict",
  only: "pws.orRouting.modeOnly",
};
const MODE_DESCRIPTIONS: Record<OpenRouterRoutingMode, TKey> = {
  prefer: "pws.orRouting.modePreferDesc",
  strict: "pws.orRouting.modeStrictDesc",
  only: "pws.orRouting.modeOnlyDesc",
};
const SUMMARY_LABELS: Record<OpenRouterRoutingMode, TKey> = {
  prefer: "pws.orRouting.summaryPrefer",
  strict: "pws.orRouting.summaryStrict",
  only: "pws.orRouting.summaryOnly",
};
const PRICE_COLUMNS: ReadonlyArray<{ sort: OpenRouterEndpointSort; label: TKey; price: (e: OpenRouterEndpointSummary) => number | undefined }> = [
  { sort: "input", label: "pws.orRouting.colInput", price: e => e.inputPerMillion },
  { sort: "cache", label: "pws.orRouting.colCache", price: e => e.cacheReadPerMillion },
  { sort: "output", label: "pws.orRouting.colOutput", price: e => e.outputPerMillion },
];

type Scope = "model" | "default";
type LoadState =
  | { status: "idle" }
  | { status: "loading"; model: string }
  | { status: "ready"; model: string; endpoints: OpenRouterEndpointSummary[] }
  | { status: "error"; model: string; message: string };

interface Rule {
  key: string;
  scope: Scope;
  model: string;
  preference: OpenRouterProviderRouting;
}

interface EditorState {
  /** NEW_RULE, or the key of the rule being edited (the editor renders in that rule's place). */
  origin: string;
  scope: Scope;
  model: string;
  selected: string[];
  mode: OpenRouterRoutingMode;
}

interface UndoState {
  key: string;
  label: string;
  patch: ProviderUpdatePatch;
}

/** Rule keys: the model id, or the empty string for the provider-wide rule (model ids are nonblank). */
const DEFAULT_RULE = "";
/** The editor origin of a rule that does not exist yet; no model id can be a lone NUL. */
const NEW_RULE = "\u0000";
const ruleKey = (scope: Scope, model: string) => scope === "default" ? DEFAULT_RULE : model;
const attr = (value: string) => value.replace(/["\\]/g, "\\$&");

export default function OpenRouterRoutingPanel({
  item, availableModels, apiBase, targetKey, onUpdateProvider,
}: {
  item: WorkspaceItem;
  availableModels: string[];
  apiBase: string;
  targetKey?: string;
  onUpdateProvider?: ProviderUpdateCallback;
}) {
  const t = useT();
  const { locale } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const titleId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [load, setLoad] = useState<LoadState>({ status: "idle" });
  const [sort, setSort] = useState<OpenRouterEndpointSort>("input");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  /** Where focus goes once the editor closes: the add button, or the edit button of a rule. */
  const focusAfterClose = useRef<{ add: true } | { rule: string } | null>(null);
  useEffect(() => () => { mounted.current = false; }, []);

  const needsChat = item.adapter !== "openai-chat";
  const rules = useMemo<Rule[]>(() => [
    ...(item.openRouterRouting ? [{ key: DEFAULT_RULE, scope: "default" as const, model: "", preference: item.openRouterRouting }] : []),
    ...routedModelIds(item.modelOpenRouterRouting).map(model => ({
      key: ruleKey("model", model), scope: "model" as const, model, preference: item.modelOpenRouterRouting![model]!,
    })),
  ], [item.modelOpenRouterRouting, item.openRouterRouting]);
  const ruleKeys = useMemo(() => new Set(rules.map(rule => rule.key)), [rules]);

  // The saved-row flash and the undo offer are transient by design.
  useEffect(() => {
    // The provider-wide rule's key is the empty string, so test for null rather than falsiness.
    if (savedKey === null) return;
    const timer = setTimeout(() => setSavedKey(null), SAVED_FLASH_MS);
    return () => clearTimeout(timer);
  }, [savedKey]);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), UNDO_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [undo]);

  // Return focus after the editor closes, to the control that opened it or to the saved rule.
  useLayoutEffect(() => {
    if (editor) return;
    const target = focusAfterClose.current;
    focusAfterClose.current = null;
    if (!target) return;
    const selector = "add" in target ? "[data-or-add]" : `[data-or-edit="${attr(target.rule)}"]`;
    sectionRef.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [editor, rules]);

  const summary = (preference: OpenRouterProviderRouting): string => {
    if (!isPanelRouting(preference)) return routingAsText(preference);
    const draft = routingToDraft(preference);
    return t(SUMMARY_LABELS[draft.mode], { list: draft.selected.join(" → ") });
  };

  async function loadEndpoints(rawModel: string): Promise<void> {
    const model = rawModel.trim();
    if (!model) return;
    const seq = ++loadSeq.current;
    setError(null);
    setLoad({ status: "loading", model });
    try {
      const query = `?name=${encodeURIComponent(item.name)}&model=${encodeURIComponent(model)}`;
      const response = await targetFetch(capture, `${apiBase}${OPENROUTER_ENDPOINTS_PATH}${query}`, { cache: "no-store" });
      const data = await response.json().catch(() => ({})) as { endpoints?: unknown; error?: unknown };
      if (!mounted.current || seq !== loadSeq.current || !isApiTargetCaptureCurrent(capture)) return;
      if (!response.ok || !Array.isArray(data.endpoints)) {
        const message = typeof data.error === "string" && data.error ? data.error : `HTTP ${response.status}`;
        setLoad({ status: "error", model, message });
        return;
      }
      const endpoints = data.endpoints as OpenRouterEndpointSummary[];
      setLoad({ status: "ready", model, endpoints });
      setAnnouncement(t("pws.orRouting.loadedCount", { count: String(endpoints.length), model }));
    } catch {
      if (mounted.current && seq === loadSeq.current) setLoad({ status: "error", model, message: t("prov.networkError") });
    }
  }

  function openEditor(origin: string, scope: Scope, model: string): void {
    const saved = scope === "default" ? item.openRouterRouting : item.modelOpenRouterRouting?.[model];
    setEditor({ origin, scope, model, ...routingToDraft(saved) });
    setError(null);
    setUndo(null);
    // A replaced editor must not receive the endpoint list its predecessor was still loading.
    loadSeq.current += 1;
    setLoad({ status: "idle" });
    if (model) void loadEndpoints(model);
  }

  function closeEditor(focusRule: string | null): void {
    if (!editor) return;
    loadSeq.current += 1;
    focusAfterClose.current = focusRule !== null ? { rule: focusRule }
      : editor.origin === NEW_RULE ? { add: true } : { rule: editor.origin };
    setEditor(null);
    setLoad({ status: "idle" });
  }

  async function send(patch: ProviderUpdatePatch): Promise<boolean> {
    if (!onUpdateProvider) return false;
    setSaving(true);
    setError(null);
    try {
      const result = await onUpdateProvider(item.name, patch, capture);
      if (mounted.current && !result.ok) setError(result.error ?? t("prov.updateFail"));
      return result.ok;
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  async function saveRule(): Promise<void> {
    if (!editor) return;
    const model = editor.model.trim();
    if ((editor.scope === "model" && !model) || editor.selected.length === 0) return;
    const key = ruleKey(editor.scope, model);
    // A new rule never replaces a stored one: that one is edited, or removed, from its own row.
    if (editor.origin === NEW_RULE && ruleKeys.has(key)) return;
    const routing = draftToRouting(editor);
    const patch: ProviderUpdatePatch = editor.scope === "default"
      ? { openRouterRouting: routing }
      : { modelOpenRouterRouting: { [model]: routing } };
    if (needsChat) patch.adapter = "openai-chat";
    if (!await send(patch) || !mounted.current) return;
    setSavedKey(key);
    setAnnouncement(t("pws.orRouting.saved"));
    closeEditor(key);
  }

  async function removeRule(rule: Rule): Promise<void> {
    const removal: ProviderUpdatePatch = rule.scope === "default"
      ? { openRouterRouting: null }
      : { modelOpenRouterRouting: { [rule.model]: null } };
    if (!await send(removal) || !mounted.current) return;
    const label = rule.scope === "default" ? t("pws.orRouting.defaultScope") : rule.model;
    setUndo({
      key: rule.key,
      label,
      patch: rule.scope === "default"
        ? { openRouterRouting: rule.preference }
        : { modelOpenRouterRouting: { [rule.model]: rule.preference } },
    });
    setAnnouncement(t("pws.orRouting.removedFor", { model: label }));
    focusAfterClose.current = { add: true };
    sectionRef.current?.querySelector<HTMLElement>("[data-or-add]")?.focus();
  }

  async function undoRemove(): Promise<void> {
    if (!undo) return;
    const restore = undo;
    const restored = await send(restore.patch);
    if (!mounted.current) return;
    // A failed restore keeps the offer, with a fresh window, so it can be retried.
    if (!restored) {
      setUndo({ ...restore });
      return;
    }
    setUndo(null);
    setSavedKey(restore.key);
    setAnnouncement(t("pws.orRouting.restored"));
  }

  /**
   * Edits made while a save is in flight would be dropped when that save closes the editor, so the
   * editor ignores them until the save settles. A changed model also retires the endpoint list of
   * the previous one, including a load still in flight.
   */
  function changeEditor(next: EditorState): void {
    if (saving || !editor) return;
    if (next.model.trim() !== editor.model.trim()) {
      loadSeq.current += 1;
      setLoad({ status: "idle" });
    }
    setEditor(next);
  }

  const reveal = revealProps(reduce);

  const editorFor = (state: EditorState) => (
    <RuleEditor
      state={state}
      isNew={state.origin === NEW_RULE}
      ruleKeys={ruleKeys}
      load={load}
      sort={sort}
      availableModels={availableModels}
      needsChat={needsChat}
      saving={saving}
      canSave={Boolean(onUpdateProvider)}
      locale={locale}
      reduce={reduce}
      onChange={changeEditor}
      onLoad={model => { if (!saving) void loadEndpoints(model); }}
      onSort={setSort}
      onCancel={() => closeEditor(null)}
      onSave={() => { void saveRule(); }}
    />
  );

  return (
    <section ref={sectionRef} className="pwi-pacing-card pwi-openrouter-card" aria-labelledby={titleId}>
      <div className="pwi-pacing-head">
        <div>
          <h3 id={titleId}>{t("pws.orRouting.title")}</h3>
          <p>{t("pws.orRouting.desc")}</p>
        </div>
        <button type="button" data-or-add className="btn btn-ghost btn-sm" disabled={saving || !onUpdateProvider || editor?.origin === NEW_RULE}
          onClick={() => openEditor(NEW_RULE, "model", "")}>
          <IconPlus aria-hidden="true" /> {t("pws.orRouting.add")}
        </button>
      </div>

      <MotionConfig reducedMotion="user">
        <LazyMotion features={loadMotionFeatures}>
          <div className="pwi-openrouter-rules">
            {rules.length === 0 && !editor && <p className="pwi-settings-hint">{t("pws.orRouting.none")}</p>}
            <AnimatePresence initial={false}>
              {rules.map(rule => (
                <m.div key={rule.key} className="pwi-openrouter-slot" {...reveal}>
                  <AnimatePresence initial={false}>
                    {editor?.origin === rule.key
                      ? <m.div key="editor" {...reveal}>{editorFor(editor)}</m.div>
                      : (
                        <m.div key="row" {...reveal}>
                          <RuleRow
                            rule={rule}
                            summary={summary(rule.preference)}
                            editable={isPanelRouting(rule.preference)}
                            justSaved={savedKey === rule.key}
                            disabled={saving || !onUpdateProvider || editor !== null}
                            reduce={reduce}
                            onEdit={() => openEditor(rule.key, rule.scope, rule.model)}
                            onRemove={() => { void removeRule(rule); }}
                          />
                        </m.div>
                      )}
                  </AnimatePresence>
                </m.div>
              ))}
              {editor?.origin === NEW_RULE && (
                <m.div key="new-editor" className="pwi-openrouter-slot" {...reveal}>{editorFor(editor)}</m.div>
              )}
              {undo && (
                <m.div key={`undo:${undo.key}`} className="pwi-openrouter-slot" {...reveal}>
                  <div className="pwi-pacing-row pwi-openrouter-undo">
                    <span>{t("pws.orRouting.removedFor", { model: undo.label })}</span>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => { void undoRemove(); }}>
                      {t("common.undo")}
                    </button>
                  </div>
                </m.div>
              )}
            </AnimatePresence>
          </div>
        </LazyMotion>
      </MotionConfig>

      <p className="sr-only" aria-live="polite">{announcement}</p>
      {error && <div role="alert" className="pwi-settings-msg pwi-settings-msg--err">{error}</div>}
    </section>
  );
}

function RuleRow({ rule, summary, editable, justSaved, disabled, reduce, onEdit, onRemove }: {
  rule: Rule;
  summary: string;
  /** False for a rule the panel cannot show without changing it: listed read-only, still removable. */
  editable: boolean;
  justSaved: boolean;
  disabled: boolean;
  reduce: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const label = rule.scope === "default" ? t("pws.orRouting.defaultScope") : rule.model;
  return (
    <div className="pwi-pacing-row pwi-openrouter-rule" data-just-saved={justSaved || undefined}>
      {rule.scope === "default" ? <strong>{label}</strong> : <code>{label}</code>}
      <span className={editable ? undefined : "mono"}>{summary}</span>
      <div className="pwi-openrouter-actions">
        <AnimatePresence>
          {justSaved && (
            <m.span key="saved" className="pwi-openrouter-saved" initial={{ opacity: 0, x: reduce ? 0 : -4 }}
              animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }} transition={reduce ? FADE : SETTLE}>
              <IconCheck aria-hidden="true" /> {t("pws.orRouting.savedShort")}
            </m.span>
          )}
        </AnimatePresence>
        {editable ? (
          <button type="button" data-or-edit={rule.key} className="btn btn-ghost btn-sm btn-icon" disabled={disabled}
            onClick={onEdit} aria-label={t("pws.orRouting.editAria", { model: label })}>
            <IconPencil />
          </button>
        ) : (
          <span className="badge badge-muted" title={t("pws.orRouting.customRuleHint")}>{t("pws.orRouting.customRule")}</span>
        )}
        <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={disabled}
          onClick={onRemove} aria-label={t("pws.orRouting.removeAria", { model: label })}>
          <IconTrash />
        </button>
      </div>
    </div>
  );
}

function RuleEditor({
  state, isNew, ruleKeys, load, sort, availableModels, needsChat, saving, canSave, locale, reduce,
  onChange, onLoad, onSort, onCancel, onSave,
}: {
  state: EditorState;
  isNew: boolean;
  /** Keys of the stored rules; a new rule cannot take one of them. */
  ruleKeys: ReadonlySet<string>;
  load: LoadState;
  sort: OpenRouterEndpointSort;
  availableModels: string[];
  needsChat: boolean;
  saving: boolean;
  canSave: boolean;
  locale: string;
  reduce: boolean;
  onChange: (next: EditorState) => void;
  onLoad: (model: string) => void;
  onSort: (sort: OpenRouterEndpointSort) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const t = useT();
  const headingId = useId();
  const modelListId = useId();
  const hintId = useId();
  const radioName = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<HTMLInputElement>(null);
  const [advanced, setAdvanced] = useState(!isNew && state.scope === "default");
  const [extraSlug, setExtraSlug] = useState("");
  const showModelField = isNew || state.scope === "default";
  // Captured once: focus moves in when the editor opens, never again while the user works in it.
  const [focusModelOnOpen] = useState(showModelField);
  const loadedModel = load.status === "idle" ? "" : load.model;
  const endpoints = useMemo(() => load.status === "ready" ? sortEndpoints(load.endpoints, sort) : [], [load, sort]);
  const lowest = useMemo(() => load.status === "ready" ? cheapestPrices(load.endpoints) : {}, [load]);
  const missingModel = state.scope === "model" && !state.model.trim();
  const missingSelection = state.selected.length === 0;
  const taken = isNew && !missingModel && ruleKeys.has(ruleKey(state.scope, state.model.trim()));
  const hint = missingModel ? t("pws.orRouting.needModel")
    : taken ? t("pws.orRouting.ruleExists", { model: state.scope === "default" ? t("pws.orRouting.defaultScope") : state.model.trim() })
    : missingSelection ? t("pws.orRouting.needSelection") : "";
  // A new rule starts with one question (which model); the rest appears once there is an answer.
  const ready = !isNew || state.scope === "default" || load.status !== "idle" || state.selected.length > 0;

  useEffect(() => {
    (focusModelOnOpen ? modelRef.current : rootRef.current?.querySelector<HTMLElement>("h4"))?.focus({ preventScroll: true });
  }, [focusModelOnOpen]);

  const toggle = (tag: string) => onChange({ ...state, selected: toggleTag(state.selected, tag) });
  const heading = state.scope === "default"
    ? t("pws.orRouting.editorDefault")
    : isNew ? t("pws.orRouting.editorNew") : t("pws.orRouting.editorEdit", { model: state.model });

  const addExtraSlug = () => {
    const slug = extraSlug.trim();
    if (!slug || state.selected.includes(slug)) return;
    onChange({ ...state, selected: [...state.selected, slug] });
    setExtraSlug("");
  };

  return (
    <div
      ref={rootRef}
      className="pwi-openrouter-editor"
      role="group"
      aria-labelledby={headingId}
      aria-busy={saving || undefined}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        onCancel();
      }}
    >
      <h4 id={headingId} tabIndex={-1}>{heading}</h4>

      {showModelField && (
        <div className="pwi-openrouter-model-row">
          <label className="pwi-settings-field">
            <span className="pwi-settings-label">{t("pws.orRouting.model")}</span>
            <input
              ref={modelRef}
              className="input"
              list={modelListId}
              value={state.model}
              spellCheck={false}
              aria-describedby={state.scope === "default" ? `${hintId}-scope` : undefined}
              onChange={e => {
                const model = e.target.value;
                onChange({ ...state, model });
                // Picking a known model is enough: no extra click before the prices appear.
                if (availableModels.includes(model.trim()) && model.trim() !== loadedModel) onLoad(model);
              }}
              onKeyDown={e => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                if (state.model.trim()) onLoad(state.model);
              }}
              onBlur={() => { if (state.model.trim() && state.model.trim() !== loadedModel) onLoad(state.model); }}
            />
            <datalist id={modelListId}>{availableModels.map(model => <option key={model} value={model} />)}</datalist>
          </label>
          {state.model.trim() && state.model.trim() !== loadedModel && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onLoad(state.model)}>
              {t("pws.orRouting.load")}
            </button>
          )}
        </div>
      )}
      {state.scope === "default" && <p id={`${hintId}-scope`} className="pwi-settings-hint">{t("pws.orRouting.defaultHint")}</p>}

      {load.status === "loading" && (
        <div className="data-surface-status" role="status"><span className="spin" aria-hidden="true" /> {t("pws.orRouting.loading")}</div>
      )}
      {load.status === "error" && (
        <div role="alert" className="pwi-settings-msg pwi-settings-msg--err pwi-openrouter-load-error">
          <span>{t("pws.orRouting.loadFailed", { error: load.message })}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onLoad(load.model)}>{t("common.retry")}</button>
        </div>
      )}
      {load.status === "ready" && endpoints.length === 0 && <p className="pwi-settings-hint">{t("pws.orRouting.empty")}</p>}
      {load.status === "ready" && endpoints.length > 0 && (
        <>
          <p className="pwi-settings-hint">{t("pws.orRouting.priceUnit")}</p>
          <div className="pwi-openrouter-table-wrap">
            <table className="tbl pwi-openrouter-table" aria-label={t("pws.orRouting.tableLabel", { model: load.model })}>
              <thead>
                <tr>
                  <th scope="col"><span className="sr-only">{t("pws.orRouting.colUse")}</span></th>
                  <th scope="col">{t("pws.orRouting.colProvider")}</th>
                  <th scope="col">{t("pws.orRouting.colPrecision")}</th>
                  {PRICE_COLUMNS.map(column => (
                    <th key={column.sort} scope="col" className="num" aria-sort={sort === column.sort ? "ascending" : "none"}>
                      <button type="button" className="pwi-openrouter-sort" data-active={sort === column.sort || undefined}
                        title={t("pws.orRouting.sortBy", { column: t(column.label) })} onClick={() => onSort(column.sort)}>
                        <IconArrowUp className="pwi-openrouter-sort-icon" aria-hidden="true" />
                        {t(column.label)}
                      </button>
                    </th>
                  ))}
                  <th scope="col" className="num">{t("pws.orRouting.colContext")}</th>
                  <th scope="col" className="num">{t("pws.orRouting.colUptime")}</th>
                </tr>
              </thead>
              <tbody>
                {endpoints.map(endpoint => {
                  const position = state.selected.indexOf(endpoint.tag);
                  return (
                    <tr key={endpoint.tag} data-picked={position >= 0 || undefined} onClick={() => toggle(endpoint.tag)}>
                      <td>
                        <input type="checkbox" checked={position >= 0} onChange={() => toggle(endpoint.tag)}
                          onClick={e => e.stopPropagation()} aria-label={t("pws.orRouting.useAria", { tag: endpoint.tag })} />
                      </td>
                      <td>
                        <div className="pwi-openrouter-provider">
                          <span>{endpoint.providerName}</span>
                          <code className="mono text-caption">{endpoint.tag}</code>
                          {position >= 0 && <span className="pwi-openrouter-rank">{position + 1}</span>}
                          {!endpoint.supportsTools && <span className="badge badge-amber">{t("pws.orRouting.noTools")}</span>}
                          {endpoint.variablePricing && <span className="badge badge-muted">{t("pws.orRouting.variablePrice")}</span>}
                        </div>
                      </td>
                      <td>{endpoint.quantization ?? "—"}</td>
                      {PRICE_COLUMNS.map(column => {
                        const price = column.price(endpoint);
                        const best = price !== undefined && price === lowest[column.sort];
                        return (
                          <td key={column.sort} className="num" data-cheapest={best || undefined} title={best ? t("pws.orRouting.cheapest") : undefined}>
                            {formatPerMillion(price)}
                          </td>
                        );
                      })}
                      <td className="num">{endpoint.contextLength !== undefined ? formatTokens(endpoint.contextLength, locale) : "—"}</td>
                      <td className="num">{endpoint.uptimeLast30m !== undefined ? `${Math.round(endpoint.uptimeLast30m)}%` : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      <AnimatePresence initial={false}>
        {ready && (
          <m.div key="choices" className="pwi-openrouter-choices" {...revealProps(reduce)}>
            <h4>{t("pws.orRouting.selected")}</h4>
            {state.selected.length === 0
              ? <p className="pwi-settings-hint">{t("pws.orRouting.selectHint")}</p>
              : <SelectedProviders tags={state.selected} ordered={state.mode !== "only"} reduce={reduce}
                onChange={selected => onChange({ ...state, selected })} />}

            <fieldset className="pwi-openrouter-modes">
              <legend className="pwi-settings-label">{t("pws.orRouting.mode")}</legend>
              {MODES.map(mode => (
                <label key={mode} className="pwi-openrouter-mode" data-checked={state.mode === mode || undefined}>
                  <input type="radio" name={radioName} value={mode} checked={state.mode === mode}
                    onChange={() => onChange({ ...state, mode })} />
                  <span>
                    <strong>{t(MODE_TITLES[mode])}</strong>
                    <span>{t(MODE_DESCRIPTIONS[mode])}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            <div className="pwi-openrouter-advanced">
              <button type="button" className="pwi-openrouter-disclosure" aria-expanded={advanced} onClick={() => setAdvanced(open => !open)}>
                {t("pws.orRouting.advanced")}
              </button>
              <AnimatePresence initial={false}>
                {advanced && (
                  <m.div key="advanced" className="pwi-openrouter-advanced-body" {...revealProps(reduce)}>
                    {isNew && (
                      <label className="pwi-settings-field pwi-openrouter-check">
                        <input type="checkbox" checked={state.scope === "default"}
                          onChange={e => onChange({ ...state, scope: e.target.checked ? "default" : "model" })} />
                        <span className="pwi-settings-label">{t("pws.orRouting.applyToAll")}</span>
                      </label>
                    )}
                    <div className="pwi-openrouter-model-row">
                      <label className="pwi-settings-field">
                        <span className="pwi-settings-label">{t("pws.orRouting.addSlug")}</span>
                        <input className="input" value={extraSlug} spellCheck={false}
                          onChange={e => setExtraSlug(e.target.value)}
                          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addExtraSlug(); } }} />
                      </label>
                      <button type="button" className="btn btn-ghost btn-sm" disabled={!extraSlug.trim()} onClick={addExtraSlug}>
                        {t("pws.orRouting.addSlugButton")}
                      </button>
                    </div>
                  </m.div>
                )}
              </AnimatePresence>
            </div>
          </m.div>
        )}
      </AnimatePresence>

      {needsChat && ready && <Notice tone="warn">{t("pws.orRouting.chatRequired")}</Notice>}
      <div className="pwi-openrouter-footer">
        {hint && <span id={hintId} className="pwi-settings-hint">{hint}</span>}
        <div className="pwi-settings-sticky-bar-actions">
          <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={onCancel}>{t("common.cancel")}</button>
          <button type="button" className="btn btn-primary btn-sm" disabled={saving || !canSave || Boolean(hint)}
            aria-describedby={hint ? hintId : undefined} onClick={onSave}>
            {saving ? t("pws.saving") : t("pws.orRouting.save")}
          </button>
        </div>
      </div>
    </div>
  );
}

function SelectedProviders({ tags, ordered, reduce, onChange }: {
  tags: string[];
  /** False in "only these" mode, where OpenRouter picks the order: no row is tried first. */
  ordered: boolean;
  reduce: boolean;
  onChange: (next: string[]) => void;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const order = useRef(tags);
  const refocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    order.current = tags;
    const tag = refocus.current;
    refocus.current = null;
    if (tag) listRef.current?.querySelector<HTMLElement>(`[data-grip="${attr(tag)}"]`)?.focus();
  }, [tags]);

  const commit = (next: string[]) => {
    order.current = next;
    onChange(next);
  };

  /** Swap with the neighbour in the drag direction once the row's leading edge covers its centre. */
  const reorderDuringDrag = (tag: string, row: HTMLElement | null, offset: number, velocity: number) => {
    if (!row || velocity === 0) return;
    const direction = velocity > 0 ? 1 : -1;
    const index = order.current.indexOf(tag);
    const neighbourTag = order.current[index + direction];
    const neighbour = neighbourTag === undefined ? null
      : listRef.current?.querySelector<HTMLElement>(`[data-tag="${attr(neighbourTag)}"]`);
    if (!neighbour) return;
    const box = (el: HTMLElement) => ({ top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight });
    if (shouldReorder(box(row), offset, direction, box(neighbour))) commit(moveTag(order.current, tag, direction));
  };

  return (
    <ol ref={listRef} className="pwi-openrouter-order">
      {tags.map((tag, index) => (
        <SelectedProvider
          key={tag}
          tag={tag}
          index={index}
          count={tags.length}
          ordered={ordered}
          listRef={listRef}
          reduce={reduce}
          onDrag={reorderDuringDrag}
          onMove={direction => {
            const next = moveTag(order.current, tag, direction);
            if (next.join("\n") === order.current.join("\n")) return;
            refocus.current = tag;
            commit(next);
          }}
          onRemove={() => commit(order.current.filter(item => item !== tag))}
        />
      ))}
    </ol>
  );
}

function SelectedProvider({ tag, index, count, ordered, listRef, reduce, onDrag, onMove, onRemove }: {
  tag: string;
  index: number;
  count: number;
  ordered: boolean;
  listRef: RefObject<HTMLOListElement | null>;
  reduce: boolean;
  onDrag: (tag: string, row: HTMLElement | null, offset: number, velocity: number) => void;
  onMove: (direction: 1 | -1) => void;
  onRemove: () => void;
}) {
  const t = useT();
  const controls = useDragControls();
  const y = useMotionValue(0);
  const rowRef = useRef<HTMLLIElement>(null);
  const movable = count > 1;
  return (
    <m.li
      ref={rowRef}
      data-tag={tag}
      className="pwi-openrouter-order-item"
      layout={reduce ? false : "position"}
      transition={reduce ? { duration: 0 } : SETTLE}
      style={{ y }}
      drag={movable ? "y" : false}
      dragListener={false}
      dragControls={controls}
      dragConstraints={listRef}
      dragElastic={0.12}
      dragSnapToOrigin
      dragTransition={DRAG_RELEASE}
      whileDrag={reduce ? undefined : { scale: 1.015, zIndex: 2, boxShadow: "0 8px 22px rgba(0, 0, 0, 0.22)" }}
      onDrag={(_, info) => onDrag(tag, rowRef.current, y.get(), info.velocity.y)}
    >
      <button
        type="button"
        data-grip={tag}
        className="pwi-openrouter-grip"
        disabled={!movable}
        aria-label={t("pws.orRouting.dragAria", { tag })}
        aria-keyshortcuts="ArrowUp ArrowDown"
        onPointerDown={event => { if (movable) controls.start(event); }}
        onKeyDown={event => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          onMove(event.key === "ArrowUp" ? -1 : 1);
        }}
      >
        <IconGrip aria-hidden="true" />
      </button>
      <span className="pwi-openrouter-rank">{index + 1}</span>
      <code>{tag}</code>
      <span className="pwi-openrouter-first">{ordered && index === 0 ? t("pws.orRouting.first") : ""}</span>
      <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={onRemove}
        aria-label={t("pws.orRouting.unselect", { tag })}>
        <IconX />
      </button>
    </m.li>
  );
}
