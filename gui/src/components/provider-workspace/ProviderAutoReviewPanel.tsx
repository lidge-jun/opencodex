/**
 * ProviderAutoReviewPanel — the provider-wide and per-model auto-review reviewer (#9489).
 *
 * Shown in a provider's Settings tab, outside the settings draft: each choice is one PATCH through
 * the same callback as the form (onUpdateProvider). The provider choice sends only
 * `autoReviewModel`, and a model choice sends only that model's `autoReviewModelOverrides` entry, so
 * clearing one never touches the other or a sibling model (the API merges overrides per key).
 *
 * The "effective" column comes from the catalog writer's own resolution
 * (GET /api/auto-review-settings/effective), so it shows the reviewer Codex is actually given and
 * which setting supplied it, including selectors that fell through because they were invalid or
 * not in the catalog.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { useT, type TKey } from "../../i18n/shared";
import { Select } from "../../ui";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import { encodeRoutedModelId } from "../../../../src/providers/slug-codec";
import type { ProviderUpdateCallback, ProviderUpdatePatch, WorkspaceItem } from "./types";

export type AutoReviewSource = "model" | "provider" | "global" | "codex_config" | "native" | "none";

export interface AutoReviewEffectiveRow {
  slug: string;
  provider?: string;
  modelKey?: string;
  target: string | null;
  source: AutoReviewSource;
}

export const AUTO_REVIEW_EFFECTIVE_PATH = "/api/auto-review-settings/effective";

const SOURCE_LABELS: Record<AutoReviewSource, TKey> = {
  model: "pws.autoReview.source.model",
  provider: "pws.autoReview.source.provider",
  global: "pws.autoReview.source.global",
  codex_config: "pws.autoReview.source.codexConfig",
  native: "pws.autoReview.source.native",
  none: "pws.autoReview.source.none",
};

type LoadState =
  | { status: "loading" }
  | { status: "ready"; rows: AutoReviewEffectiveRow[]; selectors: string[] }
  | { status: "error" };

const SOURCES = new Set<string>(Object.keys(SOURCE_LABELS));

function parseEffective(data: unknown): { rows: AutoReviewEffectiveRow[]; selectors: string[] } | null {
  if (!data || typeof data !== "object") return null;
  const { rows, selectors } = data as { rows?: unknown; selectors?: unknown };
  if (!Array.isArray(rows) || !Array.isArray(selectors)) return null;
  const parsed = rows.filter((row): row is AutoReviewEffectiveRow => !!row && typeof row === "object"
    && typeof (row as AutoReviewEffectiveRow).slug === "string"
    && SOURCES.has((row as AutoReviewEffectiveRow).source)
    && ((row as AutoReviewEffectiveRow).target === null || typeof (row as AutoReviewEffectiveRow).target === "string"));
  return { rows: parsed, selectors: selectors.filter((value): value is string => typeof value === "string") };
}

/** Configured override keys by their canonical (encoded) form, the way the API matches them. */
function overridesByCanonicalKey(overrides: Record<string, string> | undefined): Map<string, { key: string; target: string }> {
  const byKey = new Map<string, { key: string; target: string }>();
  for (const [key, target] of Object.entries(overrides ?? {})) byKey.set(encodeRoutedModelId(key.trim()), { key, target });
  return byKey;
}

export default function ProviderAutoReviewPanel({
  item, apiBase, targetKey, onUpdateProvider,
}: {
  item: WorkspaceItem;
  apiBase: string;
  targetKey?: string;
  onUpdateProvider?: ProviderUpdateCallback;
}) {
  const t = useT();
  const titleId = useId();
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    let cancelled = false;
    // A promise chain keeps every setter in a callback guarded by `cancelled`, so a reload or a
    // target change can never let an older response overwrite a newer one.
    void targetFetch(capture, `${apiBase}${AUTO_REVIEW_EFFECTIVE_PATH}`, { cache: "no-store" })
      .then(response => (response.ok ? response.json().catch(() => null) : null))
      .then(data => {
        if (cancelled || !isApiTargetCaptureCurrent(capture)) return;
        const parsed = parseEffective(data);
        setLoad(parsed ? { status: "ready", ...parsed } : { status: "error" });
      })
      .catch(() => {
        if (!cancelled) setLoad({ status: "error" });
      });
    return () => { cancelled = true; };
  }, [apiBase, capture, reload]);

  const configured = useMemo(() => overridesByCanonicalKey(item.autoReviewModelOverrides), [item.autoReviewModelOverrides]);
  const rows = useMemo(() => load.status === "ready"
    ? load.rows.filter(row => row.provider === item.name && row.modelKey !== undefined) : [], [item.name, load]);
  const rowKeys = useMemo(() => new Set(rows.map(row => row.modelKey!)), [rows]);
  const otherOverrides = useMemo(() => [...configured.entries()].filter(([canonical]) => !rowKeys.has(canonical)),
    [configured, rowKeys]);

  const selectorOptions = (current: string | undefined, emptyLabel: string) => {
    const values = load.status === "ready" ? load.selectors : [];
    const options = [{ value: "", label: emptyLabel }, ...values.map(value => ({ value, label: value }))];
    if (current && !values.includes(current)) options.push({ value: current, label: current });
    return options;
  };

  async function save(patch: ProviderUpdatePatch): Promise<void> {
    if (!onUpdateProvider) { setMsg({ ok: false, text: t("pws.updatesUnavailable") }); return; }
    setSaving(true);
    setMsg(null);
    try {
      const result = await onUpdateProvider(item.name, patch, capture);
      if (!mounted.current) return;
      setMsg(result.ok ? { ok: true, text: t("pws.autoReview.saved") } : { ok: false, text: result.error || t("prov.updateFail") });
      if (result.ok) setReload(value => value + 1);
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  const effectiveLabel = (row: AutoReviewEffectiveRow) => row.target ?? t("pws.autoReview.codexDefault");

  return (
    <section className="pwi-pacing-card" aria-labelledby={titleId}>
      <div className="pwi-pacing-head">
        <div>
          <h3 id={titleId}>{t("pws.autoReview.title")}</h3>
          <p>{t("pws.autoReview.desc")}</p>
        </div>
      </div>
      <label className="pwi-settings-field">
        <span className="pwi-settings-label">{t("pws.autoReview.providerDefault")}</span>
        <Select fullWidth label={t("pws.autoReview.providerDefault")} value={item.autoReviewModel ?? ""}
          disabled={saving || load.status !== "ready"}
          options={selectorOptions(item.autoReviewModel, t("pws.autoReview.inherit"))}
          onChange={value => void save({ autoReviewModel: value || null })} />
        <span className="pwi-settings-hint">{t("pws.autoReview.providerDefaultHint")}</span>
      </label>
      <h4>{t("pws.autoReview.models")}</h4>
      {load.status === "loading" && <p className="pwi-settings-hint" role="status">{t("pws.autoReview.loading")}</p>}
      {load.status === "error" && <p className="pwi-settings-msg pwi-settings-msg--err" role="alert">{t("pws.autoReview.loadFailed")}</p>}
      {load.status === "ready" && rows.length === 0 && <p className="pwi-settings-hint">{t("pws.autoReview.noModels")}</p>}
      {rows.length > 0 && (
        <table className="pwi-auto-review-table" aria-labelledby={titleId}>
          <thead>
            <tr>
              <th scope="col">{t("pws.autoReview.colModel")}</th>
              <th scope="col">{t("pws.autoReview.colOverride")}</th>
              <th scope="col">{t("pws.autoReview.colEffective")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => {
              const override = configured.get(row.modelKey!);
              return (
                <tr key={row.slug} data-model={row.modelKey}>
                  <th scope="row"><code title={row.slug}>{row.modelKey}</code></th>
                  <td>
                    <Select fullWidth label={t("pws.autoReview.overrideFor", { model: row.modelKey! })} value={override?.target ?? ""}
                      disabled={saving}
                      options={selectorOptions(override?.target, t("pws.autoReview.useProviderDefault"))}
                      onChange={value => void save({ autoReviewModelOverrides: { [override?.key ?? row.modelKey!]: value || null } })} />
                  </td>
                  <td className="pwi-auto-review-effective">
                    <code>{effectiveLabel(row)}</code>
                    <span>{t(SOURCE_LABELS[row.source])}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {otherOverrides.length > 0 && (
        <div className="pwi-pacing-overrides">
          <span className="pwi-settings-hint">{t("pws.autoReview.otherOverrides")}</span>
          {otherOverrides.map(([canonical, entry]) => (
            <div key={canonical} className="pwi-pacing-row">
              <code>{entry.key}</code>
              <span>{entry.target}</span>
              <button type="button" className="btn btn-ghost btn-sm" disabled={saving}
                onClick={() => void save({ autoReviewModelOverrides: { [entry.key]: null } })}>
                {t("pws.autoReview.clear")}
              </button>
            </div>
          ))}
        </div>
      )}
      {msg && <p className={`pwi-settings-msg ${msg.ok ? "pwi-settings-msg--ok" : "pwi-settings-msg--err"}`} role="status">{msg.text}</p>}
    </section>
  );
}
