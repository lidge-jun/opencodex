/**
 * What one key may reach: every model or a chosen list, every provider or a chosen list, and
 * whether it may spend on paid combo targets. Edited as a draft and saved in one PATCH.
 *
 * The lists name resolved destinations, as the server checks them: a catalog id such as
 * `provider/model`, or a bare model id that matches it on every provider. The picker offers
 * those destinations, never the alias or `--fast` / effort selectors that route to them.
 *
 * The host remounts this section when the saved access changes (`apiKeyAccessSignature`), which
 * is what resets the draft after a save or an edit made elsewhere.
 */
import { useId, useMemo, useState } from "react";
import { useT } from "../../i18n/shared";
import { Switch } from "../../ui";
import { policyDestinations, type ExternalModelRow } from "../../api-access-models";
import type { ApiKeyEntry, ApiKeyPolicyPatch, ApiKeyPolicySaveFailure, ApiKeyPolicySaveResult } from "../../pages/api-keys-utils";
import ApiKeyPolicySaveError from "./ApiKeyPolicySaveError";

interface AccessDraft {
  allModels: boolean;
  models: string[];
  allProviders: boolean;
  providers: string[];
  metered: boolean;
}

function draftFrom(entry: ApiKeyEntry): AccessDraft {
  return {
    allModels: !entry.allowedModels?.length,
    models: [...(entry.allowedModels ?? [])],
    allProviders: !entry.allowedProviders?.length,
    providers: [...(entry.allowedProviders ?? [])],
    metered: entry.allowMeteredComboTargets === true,
  };
}

function sameDraft(a: AccessDraft, b: AccessDraft): boolean {
  const list = (all: boolean, values: string[]) => all ? "*" : values.toSorted().join("\n");
  return list(a.allModels, a.models) === list(b.allModels, b.models)
    && list(a.allProviders, a.providers) === list(b.allProviders, b.providers)
    && a.metered === b.metered;
}

function toggled(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter(item => item !== value) : [...values, value];
}

/** Search results stay short, so the page keeps the single scroll region the API tab allows. */
const MAX_SEARCH_RESULTS = 50;

export default function ApiKeyAccessSection({
  entry,
  models,
  onUpdatePolicy,
}: {
  entry: ApiKeyEntry;
  models: readonly ExternalModelRow[];
  onUpdatePolicy?: (id: string, patch: ApiKeyPolicyPatch) => Promise<ApiKeyPolicySaveResult>;
}) {
  const t = useT();
  const searchId = useId();
  const saved = useMemo(() => draftFrom(entry), [entry]);
  const [draft, setDraft] = useState<AccessDraft>(saved);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiKeyPolicySaveFailure | null>(null);
  // A save sends the draft as it was clicked; edits made while it runs would be lost when it lands.
  const locked = !onUpdatePolicy || pending;

  const destinations = useMemo(() => policyDestinations(models), [models]);
  const modelIds = useMemo(() => {
    // Entries the catalog no longer lists stay visible, so they can still be removed.
    const ids = new Set(destinations.map(destination => destination.id));
    for (const id of draft.models) ids.add(id);
    return [...ids].toSorted((a, b) => a.localeCompare(b));
  }, [destinations, draft.models]);
  const providerIds = useMemo(() => {
    const ids = new Set(destinations.map(destination => destination.provider));
    for (const id of draft.providers) ids.add(id);
    return [...ids].toSorted((a, b) => a.localeCompare(b));
  }, [destinations, draft.providers]);
  const needle = query.trim().toLowerCase();
  // Without a search the list is what the key may reach; a search lists catalog matches to add.
  const matches = useMemo(() => needle ? modelIds.filter(id => id.toLowerCase().includes(needle)) : draft.models.toSorted(),
    [modelIds, needle, draft.models]);
  const visibleModels = matches.slice(0, MAX_SEARCH_RESULTS);
  const selectedModels = new Set(draft.models);
  const selectedProviders = new Set(draft.providers);

  const dirty = !sameDraft(draft, saved);
  // An empty chosen list would read as unrestricted on the server, the opposite of the intent.
  const incomplete = (!draft.allModels && draft.models.length === 0) || (!draft.allProviders && draft.providers.length === 0);

  const save = async () => {
    if (!onUpdatePolicy || pending || !dirty || incomplete) return;
    setPending(true);
    setFailure(null);
    try {
      const result = await onUpdatePolicy(entry.id, {
        allowedModels: draft.allModels ? null : draft.models,
        allowedProviders: draft.allProviders ? null : draft.providers,
        allowMeteredComboTargets: draft.metered,
      });
      if (!result.ok) setFailure(result);
    } finally {
      setPending(false);
    }
  };

  const modeGroup = (all: boolean, onChange: (all: boolean) => void, labels: [string, string], groupLabel: string) => (
    <div className="usage-segmented" role="group" aria-label={groupLabel}>
      {[true, false].map(option => (
        <button
          key={String(option)}
          type="button"
          className={`usage-segmented-btn${all === option ? " active" : ""}`}
          aria-label={option ? labels[0] : labels[1]}
          aria-pressed={all === option}
          disabled={locked}
          onClick={() => onChange(option)}
        >
          {option ? labels[0] : labels[1]}
        </button>
      ))}
    </div>
  );

  return (
    <section className="awi-section akp-section" aria-labelledby="akp-access-title">
      <h3 id="akp-access-title" className="awi-section-title">{t("apiKeyPolicy.access.title")}</h3>

      <div className="akp-access-block">
        <div className="akp-access-row">
          <span className="akp-access-label">{t("apiKeyPolicy.access.models")}</span>
          {modeGroup(draft.allModels, allModels => setDraft(current => ({ ...current, allModels })),
            [t("apiKeyPolicy.access.allModels"), t("apiKeyPolicy.access.selectedModels")], t("apiKeyPolicy.access.models"))}
        </div>
        {!draft.allModels && (
          <div className="akp-picker">
            <div className="akp-picker-head">
              <label className="sr-only" htmlFor={searchId}>{t("apiKeyPolicy.access.search")}</label>
              <input
                id={searchId}
                className="input akp-picker-search"
                type="search"
                placeholder={t("apiKeyPolicy.access.search")}
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
              <span className="muted akp-picker-count">{t("apiKeyPolicy.access.selectedCount", { count: draft.models.length })}</span>
            </div>
            <ul className="akp-picker-list" aria-label={t("apiKeyPolicy.access.models")}>
              {visibleModels.map(id => (
                <li key={id}>
                  <label className="akp-check">
                    <input
                      type="checkbox"
                      checked={selectedModels.has(id)}
                      disabled={locked}
                      onChange={() => setDraft(current => ({ ...current, models: toggled(current.models, id) }))}
                    />
                    <code className="mono">{id}</code>
                  </label>
                </li>
              ))}
              {visibleModels.length === 0 && (
                <li className="muted akp-picker-empty">{needle ? t("apiKeyPolicy.access.noMatch") : t("apiKeyPolicy.access.searchHint")}</li>
              )}
              {matches.length > visibleModels.length && (
                <li className="muted akp-picker-empty">{t(
                  matches.length - visibleModels.length === 1 ? "apiKeyPolicy.access.moreMatchesOne" : "apiKeyPolicy.access.moreMatches",
                  { count: matches.length - visibleModels.length },
                )}</li>
              )}
            </ul>
          </div>
        )}
      </div>

      <div className="akp-access-block">
        <div className="akp-access-row">
          <span className="akp-access-label">{t("apiKeyPolicy.access.providers")}</span>
          {modeGroup(draft.allProviders, allProviders => setDraft(current => ({ ...current, allProviders })),
            [t("apiKeyPolicy.access.allProviders"), t("apiKeyPolicy.access.selectedProviders")], t("apiKeyPolicy.access.providers"))}
        </div>
        {!draft.allProviders && (
          <div className="akp-chips" role="group" aria-label={t("apiKeyPolicy.access.providers")}>
            {providerIds.map(id => (
              <label key={id} className={`akp-chip${selectedProviders.has(id) ? " is-on" : ""}`}>
                <input
                  type="checkbox"
                  checked={selectedProviders.has(id)}
                  disabled={locked}
                  onChange={() => setDraft(current => ({ ...current, providers: toggled(current.providers, id) }))}
                />
                {id}
              </label>
            ))}
          </div>
        )}
      </div>

      <div className="akp-access-row akp-access-switch">
        <div>
          <div className="akp-access-label">{t("apiKeyPolicy.access.metered")}</div>
          <p className="muted akp-note">{t("apiKeyPolicy.access.meteredHint")}</p>
        </div>
        <Switch
          on={draft.metered}
          disabled={locked}
          label={t("apiKeyPolicy.access.metered")}
          onClick={() => setDraft(current => ({ ...current, metered: !current.metered }))}
        />
      </div>

      {onUpdatePolicy && (dirty || failure) && (
        <div className="akp-form-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={pending || !dirty || incomplete} onClick={() => { void save(); }}>
            {pending ? t("apiKeyPolicy.saving") : t("apiKeyPolicy.access.save")}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={pending} onClick={() => { setDraft(saved); setFailure(null); }}>
            {t("apiKeyPolicy.discard")}
          </button>
          {incomplete && <span className="muted akp-note">{t("apiKeyPolicy.access.pickOne")}</span>}
        </div>
      )}
      {failure && <ApiKeyPolicySaveError failure={failure} />}
    </section>
  );
}

