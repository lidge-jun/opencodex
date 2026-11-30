/**
 * OpenRouterRoutingPanel — choose which inference providers OpenRouter uses for one model, or for
 * every model without its own rule, from OpenRouter's live endpoint list and its prices.
 *
 * Shown in a canonical OpenRouter provider's Settings tab. One rule is one save: it writes through
 * the same PATCH callback as the settings form (onUpdateProvider) but never joins the form's
 * draft, so routing can be changed without touching unsaved transport edits. Routing preferences
 * only travel on the Chat Completions wire; a legacy row saved on openai-responses is moved onto
 * openai-chat in the same PATCH, and the panel says so before the save.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { formatTokens } from "../../format-tokens";
import { useI18n, useT, type TKey } from "../../i18n/shared";
import { IconArrowDown, IconArrowUp, IconPencil, IconTrash, IconX } from "../../icons";
import {
  draftToRouting,
  formatPerMillion,
  moveTag,
  routedModelIds,
  routingToDraft,
  sortEndpoints,
  toggleTag,
  type OpenRouterEndpointSort,
  type OpenRouterEndpointSummary,
  type OpenRouterProviderRouting,
  type OpenRouterRoutingMode,
} from "../../provider-workspace/openrouter-routing";
import { Select } from "../../ui";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import { OPENROUTER_ENDPOINTS_PATH } from "../../../../src/providers/openrouter-routing-contract";
import type { ProviderUpdateCallback, ProviderUpdatePatch, WorkspaceItem } from "./types";

type LoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; model: string; endpoints: OpenRouterEndpointSummary[] }
  | { status: "error"; message: string };

interface RuleEditor {
  scope: "model" | "default";
  model: string;
  selected: string[];
  mode: OpenRouterRoutingMode;
}

const MODE_LABELS: Record<OpenRouterRoutingMode, TKey> = {
  prefer: "pws.orRouting.modePrefer",
  strict: "pws.orRouting.modeStrict",
  only: "pws.orRouting.modeOnly",
};

const SUMMARY_LABELS: Record<OpenRouterRoutingMode, TKey> = {
  prefer: "pws.orRouting.summaryPrefer",
  strict: "pws.orRouting.summaryStrict",
  only: "pws.orRouting.summaryOnly",
};

const SORT_LABELS: Record<OpenRouterEndpointSort, TKey> = {
  input: "pws.orRouting.colInput",
  cache: "pws.orRouting.colCache",
  output: "pws.orRouting.colOutput",
};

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
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const titleId = useId();
  const modelListId = useId();
  const [editor, setEditor] = useState<RuleEditor | null>(null);
  const [load, setLoad] = useState<LoadState>({ status: "idle" });
  const [sort, setSort] = useState<OpenRouterEndpointSort>("input");
  const [extraSlug, setExtraSlug] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const modelRules = item.modelOpenRouterRouting ?? {};
  const ruleModels = routedModelIds(item.modelOpenRouterRouting);
  const needsChat = item.adapter !== "openai-chat";
  const sortedEndpoints = useMemo(
    () => load.status === "ready" ? sortEndpoints(load.endpoints, sort) : [],
    [load, sort],
  );

  const summary = (preference: OpenRouterProviderRouting): string => {
    const draft = routingToDraft(preference);
    return t(SUMMARY_LABELS[draft.mode], { list: draft.selected.join(" → ") });
  };

  async function loadEndpoints(rawModel: string): Promise<void> {
    const model = rawModel.trim();
    if (!model) {
      setMsg({ ok: false, text: t("pws.orRouting.needModel") });
      return;
    }
    const seq = ++loadSeq.current;
    setMsg(null);
    setLoad({ status: "loading" });
    try {
      const query = `?name=${encodeURIComponent(item.name)}&model=${encodeURIComponent(model)}`;
      const response = await targetFetch(capture, `${apiBase}${OPENROUTER_ENDPOINTS_PATH}${query}`, { cache: "no-store" });
      const data = await response.json().catch(() => ({})) as { endpoints?: unknown; error?: unknown };
      if (!mounted.current || seq !== loadSeq.current || !isApiTargetCaptureCurrent(capture)) return;
      if (!response.ok || !Array.isArray(data.endpoints)) {
        const reason = typeof data.error === "string" && data.error ? data.error : `HTTP ${response.status}`;
        setLoad({ status: "error", message: reason });
        return;
      }
      setLoad({ status: "ready", model, endpoints: data.endpoints as OpenRouterEndpointSummary[] });
    } catch {
      if (mounted.current && seq === loadSeq.current) setLoad({ status: "error", message: t("prov.networkError") });
    }
  }

  function openEditor(scope: RuleEditor["scope"], model: string): void {
    const saved = scope === "default" ? item.openRouterRouting : modelRules[model];
    setEditor({ scope, model, ...routingToDraft(saved) });
    setExtraSlug("");
    setMsg(null);
    setLoad({ status: "idle" });
    if (model) void loadEndpoints(model);
  }

  function closeEditor(): void {
    loadSeq.current += 1;
    setEditor(null);
    setLoad({ status: "idle" });
  }

  async function send(patch: ProviderUpdatePatch, okText: string): Promise<boolean> {
    if (!onUpdateProvider) return false;
    setSaving(true);
    setMsg(null);
    try {
      const result = await onUpdateProvider(item.name, patch, capture);
      if (!mounted.current) return result.ok;
      setMsg(result.ok ? { ok: true, text: okText } : { ok: false, text: result.error ?? t("prov.updateFail") });
      return result.ok;
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  async function saveRule(): Promise<void> {
    if (!editor) return;
    const model = editor.model.trim();
    if (editor.scope === "model" && !model) {
      setMsg({ ok: false, text: t("pws.orRouting.needModel") });
      return;
    }
    if (editor.selected.length === 0) {
      setMsg({ ok: false, text: t("pws.orRouting.needSelection") });
      return;
    }
    const routing = draftToRouting(editor);
    const patch: ProviderUpdatePatch = editor.scope === "default"
      ? { openRouterRouting: routing }
      : { modelOpenRouterRouting: { [model]: routing } };
    // The preference is only sent on Chat; a legacy Responses row moves in the same save.
    if (needsChat) patch.adapter = "openai-chat";
    if (await send(patch, t("pws.orRouting.saved")) && mounted.current) closeEditor();
  }

  async function removeRule(scope: RuleEditor["scope"], model: string): Promise<void> {
    const patch: ProviderUpdatePatch = scope === "default"
      ? { openRouterRouting: null }
      : { modelOpenRouterRouting: { [model]: null } };
    await send(patch, t("pws.orRouting.removed"));
  }

  function addExtraSlug(): void {
    const slug = extraSlug.trim();
    if (!editor || !slug || editor.selected.includes(slug)) return;
    setEditor({ ...editor, selected: [...editor.selected, slug] });
    setExtraSlug("");
  }

  const ruleRow = (scope: RuleEditor["scope"], model: string, preference: OpenRouterProviderRouting) => {
    const label = scope === "default" ? t("pws.orRouting.defaultScope") : model;
    return (
      <div key={`${scope}:${model}`} className="pwi-pacing-row pwi-openrouter-rule">
        {scope === "default" ? <strong>{label}</strong> : <code>{label}</code>}
        <span>{summary(preference)}</span>
        <div className="pwi-openrouter-actions">
          <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={saving || !onUpdateProvider}
            onClick={() => openEditor(scope, model)} aria-label={t("pws.orRouting.editAria", { model: label })}>
            <IconPencil />
          </button>
          <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={saving || !onUpdateProvider}
            onClick={() => { void removeRule(scope, model); }} aria-label={t("pws.orRouting.removeAria", { model: label })}>
            <IconTrash />
          </button>
        </div>
      </div>
    );
  };

  const hasRules = item.openRouterRouting !== undefined || ruleModels.length > 0;

  return (
    <section className="pwi-pacing-card pwi-openrouter-card" aria-labelledby={titleId}>
      <div className="pwi-pacing-head">
        <div>
          <h3 id={titleId}>{t("pws.orRouting.title")}</h3>
          <p>{t("pws.orRouting.desc")}</p>
        </div>
        {!editor && (
          <button type="button" className="btn btn-ghost btn-sm" disabled={saving || !onUpdateProvider}
            onClick={() => openEditor("model", "")}>
            {t("pws.orRouting.add")}
          </button>
        )}
      </div>
      {needsChat && <p className="pwi-settings-hint">{t("pws.orRouting.chatRequired")}</p>}
      <div className="pwi-pacing-overrides">
        {!hasRules && <p className="pwi-settings-hint">{t("pws.orRouting.none")}</p>}
        {item.openRouterRouting && ruleRow("default", "", item.openRouterRouting)}
        {ruleModels.map(model => ruleRow("model", model, modelRules[model]!))}
      </div>

      {editor && (
        <div className="pwi-openrouter-editor">
          <div className="pwi-openrouter-model-row">
            <label className="pwi-settings-field">
              <span className="pwi-settings-label">{t("pws.orRouting.model")}</span>
              <input
                className="input"
                list={modelListId}
                value={editor.model}
                onChange={e => setEditor({ ...editor, model: e.target.value })}
                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void loadEndpoints(editor.model); } }}
                spellCheck={false}
              />
              <datalist id={modelListId}>{availableModels.map(model => <option key={model} value={model} />)}</datalist>
            </label>
            <button type="button" className="btn btn-ghost btn-sm" disabled={load.status === "loading"}
              onClick={() => { void loadEndpoints(editor.model); }}>
              {t("pws.orRouting.load")}
            </button>
          </div>
          <label className="pwi-settings-field pwi-openrouter-check">
            <input type="checkbox" checked={editor.scope === "default"}
              onChange={e => setEditor({ ...editor, scope: e.target.checked ? "default" : "model" })} />
            <span className="pwi-settings-label">{t("pws.orRouting.applyToAll")}</span>
          </label>
          {editor.scope === "default" && <p className="pwi-settings-hint">{t("pws.orRouting.defaultHint")}</p>}

          {load.status === "loading" && <p className="pwi-settings-hint" aria-live="polite">{t("pws.orRouting.loading")}</p>}
          {load.status === "error" && (
            <p role="alert" className="pwi-settings-msg pwi-settings-msg--err">{t("pws.orRouting.loadFailed", { error: load.message })}</p>
          )}
          {load.status === "ready" && load.endpoints.length === 0 && <p className="pwi-settings-hint">{t("pws.orRouting.empty")}</p>}
          {load.status === "ready" && load.endpoints.length > 0 && (
            <>
              <div className="pwi-openrouter-toolbar">
                <span className="pwi-settings-label">{t("pws.orRouting.sort")}</span>
                <Select label={t("pws.orRouting.sort")} value={sort} onChange={value => setSort(value as OpenRouterEndpointSort)}
                  options={(Object.keys(SORT_LABELS) as OpenRouterEndpointSort[]).map(key => ({ value: key, label: t(SORT_LABELS[key]) }))} />
                <span className="pwi-settings-hint">{t("pws.orRouting.priceUnit")}</span>
              </div>
              <div className="pwi-openrouter-table-wrap">
                <table className="tbl pwi-openrouter-table" aria-label={t("pws.orRouting.tableLabel", { model: load.model })}>
                  <thead>
                    <tr>
                      <th scope="col"><span className="sr-only">{t("pws.orRouting.colUse")}</span></th>
                      <th scope="col">{t("pws.orRouting.colProvider")}</th>
                      <th scope="col">{t("pws.orRouting.colPrecision")}</th>
                      <th scope="col" className="num">{t("pws.orRouting.colInput")}</th>
                      <th scope="col" className="num">{t("pws.orRouting.colCache")}</th>
                      <th scope="col" className="num">{t("pws.orRouting.colOutput")}</th>
                      <th scope="col" className="num">{t("pws.orRouting.colContext")}</th>
                      <th scope="col" className="num">{t("pws.orRouting.colUptime")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedEndpoints.map(endpoint => {
                      const position = editor.selected.indexOf(endpoint.tag);
                      return (
                        <tr key={endpoint.tag} className={position >= 0 ? "pwi-openrouter-picked" : undefined}>
                          <td>
                            <input type="checkbox" checked={position >= 0}
                              onChange={() => setEditor({ ...editor, selected: toggleTag(editor.selected, endpoint.tag) })}
                              aria-label={t("pws.orRouting.useAria", { tag: endpoint.tag })} />
                          </td>
                          <td>
                            <div className="pwi-openrouter-provider">
                              <span>{endpoint.providerName}</span>
                              <code className="mono text-caption">{endpoint.tag}</code>
                              {position >= 0 && <span className="badge badge-green">{position + 1}</span>}
                              {!endpoint.supportsTools && <span className="badge badge-amber">{t("pws.orRouting.noTools")}</span>}
                              {endpoint.variablePricing && <span className="badge badge-muted">{t("pws.orRouting.variablePrice")}</span>}
                            </div>
                          </td>
                          <td>{endpoint.quantization ?? "—"}</td>
                          <td className="num">{formatPerMillion(endpoint.inputPerMillion)}</td>
                          <td className="num">{formatPerMillion(endpoint.cacheReadPerMillion)}</td>
                          <td className="num">{formatPerMillion(endpoint.outputPerMillion)}</td>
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

          <h4>{t("pws.orRouting.selected")}</h4>
          {editor.selected.length === 0
            ? <p className="pwi-settings-hint">{t("pws.orRouting.selectHint")}</p>
            : (
              <ol className="pwi-openrouter-order">
                {editor.selected.map((tag, index) => (
                  <li key={tag} className="pwi-pacing-row">
                    <code>{tag}</code>
                    <span>{index === 0 ? t("pws.orRouting.first") : ""}</span>
                    <div className="pwi-openrouter-actions">
                      <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={index === 0}
                        onClick={() => setEditor({ ...editor, selected: moveTag(editor.selected, tag, -1) })}
                        aria-label={t("pws.orRouting.moveUp", { tag })}><IconArrowUp /></button>
                      <button type="button" className="btn btn-ghost btn-sm btn-icon" disabled={index === editor.selected.length - 1}
                        onClick={() => setEditor({ ...editor, selected: moveTag(editor.selected, tag, 1) })}
                        aria-label={t("pws.orRouting.moveDown", { tag })}><IconArrowDown /></button>
                      <button type="button" className="btn btn-ghost btn-sm btn-icon"
                        onClick={() => setEditor({ ...editor, selected: toggleTag(editor.selected, tag) })}
                        aria-label={t("pws.orRouting.unselect", { tag })}><IconX /></button>
                    </div>
                  </li>
                ))}
              </ol>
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

          <label className="pwi-settings-field">
            <span className="pwi-settings-label">{t("pws.orRouting.mode")}</span>
            <Select fullWidth label={t("pws.orRouting.mode")} value={editor.mode}
              onChange={value => setEditor({ ...editor, mode: value as OpenRouterRoutingMode })}
              options={(Object.keys(MODE_LABELS) as OpenRouterRoutingMode[]).map(mode => ({ value: mode, label: t(MODE_LABELS[mode]) }))} />
          </label>
          <div className="pwi-settings-sticky-bar-actions">
            <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={closeEditor}>{t("common.cancel")}</button>
            <button type="button" className="btn btn-primary btn-sm" disabled={saving || !onUpdateProvider}
              onClick={() => { void saveRule(); }}>
              {saving ? t("pws.saving") : t("pws.orRouting.save")}
            </button>
          </div>
        </div>
      )}
      {msg && (
        <div role={msg.ok ? "status" : "alert"} className={msg.ok ? "pwi-settings-msg pwi-settings-msg--ok" : "pwi-settings-msg pwi-settings-msg--err"}>
          {msg.text}
        </div>
      )}
    </section>
  );
}
