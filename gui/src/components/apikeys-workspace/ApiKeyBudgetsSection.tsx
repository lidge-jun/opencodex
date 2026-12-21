/**
 * Budgets of one key: each with its consumption over the current period, and a form to add one.
 * Every change sends the whole list back, which is how `PATCH /api/keys` replaces it.
 */
import { useId, useMemo, useState } from "react";
import { IconPlus, IconTrash } from "../../icons";
import { useT, type TKey } from "../../i18n/shared";
import { Notice, Select } from "../../ui";
import { policyDestinations, type ExternalModelRow } from "../../api-access-models";
import {
  formatCreatedDate,
  MAX_API_KEY_BUDGET_LIMIT,
  MAX_API_KEY_BUDGETS,
  readBudgetStatuses,
  type ApiKeyBudget,
  type ApiKeyBudgetMetric,
  type ApiKeyBudgetPeriod,
  type ApiKeyBudgetStatus,
  type ApiKeyEntry,
  type ApiKeyPolicyPatch,
  type ApiKeyPolicySaveFailure,
  type ApiKeyPolicySaveResult,
} from "../../pages/api-keys-utils";
import { budgetAmountExample, formatBudgetAmount, parseLocaleNumber } from "./api-key-policy-format";
import ApiKeyPolicySaveError from "./ApiKeyPolicySaveError";

const METRICS: ReadonlyArray<{ value: ApiKeyBudgetMetric; label: TKey }> = [
  { value: "usd", label: "apiKeyPolicy.metric.usd" },
  { value: "tokens", label: "apiKeyPolicy.metric.tokens" },
  { value: "requests", label: "apiKeyPolicy.metric.requests" },
];

const PERIODS: ReadonlyArray<{ value: ApiKeyBudgetPeriod; label: TKey }> = [
  { value: "day", label: "apiKeyPolicy.period.day" },
  { value: "week", label: "apiKeyPolicy.period.week" },
  { value: "month", label: "apiKeyPolicy.period.month" },
  { value: "total", label: "apiKeyPolicy.period.total" },
];

const METRIC_LABELS = Object.fromEntries(METRICS.map(option => [option.value, option.label])) as Record<ApiKeyBudgetMetric, TKey>;
const PERIOD_LABELS = Object.fromEntries(PERIODS.map(option => [option.value, option.label])) as Record<ApiKeyBudgetPeriod, TKey>;

/** The stored part of a budget, without its live consumption. */
function storedBudget(budget: ApiKeyBudgetStatus): ApiKeyBudget {
  return {
    id: budget.id,
    metric: budget.metric,
    limit: budget.limit,
    period: budget.period,
    ...(budget.provider !== undefined ? { provider: budget.provider } : {}),
    ...(budget.model !== undefined ? { model: budget.model } : {}),
  };
}

/**
 * Destinations a new budget can cover: the whole key, or one provider or model the key may reach.
 * A chosen model list is offered as written. Otherwise the catalog offers its models, limited to
 * the chosen providers, which the server compares case-insensitively.
 */
/**
 * Model ids no budget can count. GitHub Copilot Auto (`github-copilot/auto`) is replaced by the
 * concrete model Copilot picks before the request is sent, and usage is recorded under that model,
 * so a budget on `auto` would never move. It stays a valid access-list entry.
 */
const UNACCOUNTED_MODEL_TARGETS = new Set(["github-copilot/auto"]);

function targetOptions(entry: ApiKeyEntry, models: readonly ExternalModelRow[], t: (key: TKey, vars?: Record<string, string | number>) => string) {
  const destinations = policyDestinations(models);
  const allowedProviders = new Set(entry.allowedProviders?.map(provider => provider.trim().toLowerCase()));
  const reachable = allowedProviders.size > 0
    ? destinations.filter(destination => allowedProviders.has(destination.provider.toLowerCase()))
    : destinations;
  const modelIds = entry.allowedModels?.length
    ? entry.allowedModels
    : reachable.map(destination => destination.id);
  const providers = entry.allowedProviders?.length
    ? entry.allowedProviders
    : destinations.map(destination => destination.provider);
  return [
    { value: "all", label: t("apiKeyPolicy.budget.allModels") },
    ...[...new Set(providers)].sort().map(provider => ({
      value: "provider:" + provider,
      label: t("apiKeyPolicy.budget.providerTarget", { provider }),
    })),
    ...[...new Set(modelIds)].filter(model => !UNACCOUNTED_MODEL_TARGETS.has(model.trim().toLowerCase()))
      .sort().map(model => ({ value: "model:" + model, label: model })),
  ];
}

export default function ApiKeyBudgetsSection({
  entry,
  models,
  localeTag,
  budgetHistory,
  onUpdatePolicy,
}: {
  entry: ApiKeyEntry;
  models: readonly ExternalModelRow[];
  localeTag?: string;
  budgetHistory?: "complete" | "importing" | "incomplete";
  onUpdatePolicy?: (id: string, patch: ApiKeyPolicyPatch) => Promise<ApiKeyPolicySaveResult>;
}) {
  const t = useT();
  const formId = useId();
  const budgets = readBudgetStatuses(entry.budgets);
  const [adding, setAdding] = useState(false);
  const [metric, setMetric] = useState<ApiKeyBudgetMetric>("usd");
  const [limit, setLimit] = useState("");
  const [period, setPeriod] = useState<ApiKeyBudgetPeriod>("month");
  const [target, setTarget] = useState("all");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiKeyPolicySaveFailure | null>(null);
  const options = useMemo(() => targetOptions(entry, models, t), [entry, models, t]);
  const full = budgets.length >= MAX_API_KEY_BUDGETS;
  const fullNoteId = formId + "-full";

  // A decimal written the way the active locale writes one. A text field, so the browser adds no
  // number validation of its own that would disagree with the reason shown here.
  const parsedLimit = parseLocaleNumber(limit.trim(), localeTag);
  const limitIsAmount = parsedLimit !== undefined && parsedLimit > 0
    && (metric === "usd" || Number.isInteger(parsedLimit));
  const limitValid = limitIsAmount && parsedLimit <= MAX_API_KEY_BUDGET_LIMIT;
  const limitError: string | null = limit === "" || limitValid ? null
    : parsedLimit === undefined ? t("apiKeyPolicy.budget.limitFormat", { example: budgetAmountExample(metric, localeTag) })
    : limitIsAmount ? t("apiKeyPolicy.budget.limitTooLarge", { max: formatBudgetAmount(metric, MAX_API_KEY_BUDGET_LIMIT, localeTag) })
    : t(metric === "usd" ? "apiKeyPolicy.budget.limitPositive" : "apiKeyPolicy.budget.limitWhole");
  const limitErrorId = formId + "-limit-error";

  const submit = async (patch: ApiKeyPolicyPatch): Promise<boolean> => {
    if (!onUpdatePolicy || pending) return false;
    setPending(true);
    setFailure(null);
    try {
      const result = await onUpdatePolicy(entry.id, patch);
      if (!result.ok) setFailure(result);
      return result.ok;
    } finally {
      setPending(false);
    }
  };

  const save = (next: ApiKeyBudget[]) => submit({ budgets: next.length > 0 ? next : null });

  const add = async () => {
    if (!limitValid || full) return;
    const scope = target.startsWith("provider:") ? { provider: target.slice("provider:".length) }
      : target.startsWith("model:") ? { model: target.slice("model:".length) } : {};
    const next = [...budgets.map(storedBudget), { metric, limit: parsedLimit, period, ...scope }];
    if (await save(next)) {
      setAdding(false);
      setLimit("");
      setTarget("all");
    }
  };

  const remove = (id: string) => {
    void save(budgets.filter(budget => budget.id !== id).map(storedBudget));
  };

  const targetText = (budget: ApiKeyBudgetStatus) => budget.model
    ?? (budget.provider !== undefined
      ? t("apiKeyPolicy.budget.providerTarget", { provider: budget.provider })
      : t("apiKeyPolicy.budget.allModels"));
  const targetLabel = (budget: ApiKeyBudgetStatus) => budget.model !== undefined
    ? <code className="mono">{budget.model}</code>
    : targetText(budget);

  return (
    <section className="awi-section akp-section" aria-labelledby="akp-budgets-title">
      <div className="akp-section-head">
        <h3 id="akp-budgets-title" className="awi-section-title">{t("apiKeyPolicy.budgets.title")}</h3>
        {onUpdatePolicy && !adding && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={full}
            aria-describedby={full ? fullNoteId : undefined}
            onClick={() => { setAdding(true); setFailure(null); }}
          >
            <IconPlus /> {t("apiKeyPolicy.budgets.add")}
          </button>
        )}
      </div>
      <p className="muted akp-note">{t("apiKeyPolicy.budgets.hint")}</p>
      {onUpdatePolicy && full && (
        <p id={fullNoteId} className="muted akp-note">{t("apiKeyPolicy.budgets.full", { max: MAX_API_KEY_BUDGETS })}</p>
      )}
      {(budgetHistory === "importing" || budgets.some(budget => budget.unavailable === "importing"))
        && <Notice tone="warn">{t("apiKeyPolicy.budgets.importing")}</Notice>}
      {budgetHistory === "incomplete" && <Notice tone="warn">{t("apiKeyPolicy.budgets.incomplete")}</Notice>}
      {budgets.some(budget => budget.unavailable === "storage") && <Notice tone="err">{t("apiKeyPolicy.budgets.unavailable")}</Notice>}
      {budgets.some(budget => budget.unavailable === "unrecovered") && (
        <>
          <Notice tone="err">{t("apiKeyPolicy.budgets.unrecovered")}</Notice>
          {onUpdatePolicy && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={pending}
              onClick={() => { void submit({ acceptMissingBudgetUsage: true }); }}
            >
              {t("apiKeyPolicy.budgets.acceptMissing")}
            </button>
          )}
        </>
      )}
      {budgets.length === 0 ? (
        !adding && <p className="akp-empty">{t("apiKeyPolicy.budgets.empty")}</p>
      ) : (
        <ul className="akp-budgets">
          {budgets.map(budget => {
            // Usage that cannot be counted yet reads as zero on the server; it is shown as unavailable, never as 0.
            const counted = budget.unavailable === undefined;
            const ratio = !counted ? 0 : budget.limit > 0 ? Math.min(1, budget.used / budget.limit) : 1;
            const level = budget.exhausted ? "over" : ratio >= 0.8 ? "warn" : "ok";
            const used = formatBudgetAmount(budget.metric, budget.used, localeTag);
            const limitText = formatBudgetAmount(budget.metric, budget.limit, localeTag);
            const usedText = counted ? t("apiKeyPolicy.budget.usedOf", { used, limit: limitText }) : t("apiKeyPolicy.budget.usageUnavailable");
            const metricText = t(METRIC_LABELS[budget.metric]);
            const periodText = metricText + " · " + t(PERIOD_LABELS[budget.period]);
            const targetId = formId + "-" + budget.id + "-target";
            const periodId = formId + "-" + budget.id + "-period";
            return (
              <li key={budget.id} className="akp-budget">
                <div className="akp-budget-head">
                  <span id={targetId} className="akp-budget-target">{targetLabel(budget)}</span>
                  <span id={periodId} className="muted">{periodText}</span>
                  {budget.exhausted && <span className="badge akp-badge-danger">{t("apiKeyPolicy.budget.exhausted")}</span>}
                  {onUpdatePolicy && (
                    <button
                      type="button"
                      className="btn-icon akp-budget-remove"
                      aria-label={t("apiKeyPolicy.budget.removeNamed", { target: targetText(budget), period: periodText })}
                      title={t("apiKeyPolicy.budget.remove")}
                      disabled={pending}
                      onClick={() => remove(budget.id)}
                    >
                      <IconTrash />
                    </button>
                  )}
                </div>
                <div
                  className="usage-bar akp-bar"
                  data-level={level}
                  role="progressbar"
                  aria-labelledby={targetId + " " + periodId}
                  aria-valuemin={0}
                  aria-valuemax={budget.limit}
                  aria-valuenow={counted ? Math.min(budget.used, budget.limit) : undefined}
                  aria-valuetext={usedText}
                >
                  <div className="usage-bar-fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
                </div>
                <div className="akp-budget-meta">
                  <span className="akp-budget-used">{usedText}</span>
                  <span className="muted">{budget.resetsAt
                    ? t("apiKeyPolicy.budget.resets", { date: formatCreatedDate(budget.resetsAt, localeTag) })
                    : t("apiKeyPolicy.budget.neverResets")}</span>
                  {/* Each budget covers its own requests and period, so each counts its own unpriced ones. */}
                  {budget.metric === "usd" && budget.unpricedRequests > 0 && (
                    <span className="muted akp-budget-unpriced">{t(
                      budget.unpricedRequests === 1 ? "apiKeyPolicy.budgets.unpricedOne" : "apiKeyPolicy.budgets.unpriced",
                      { count: budget.unpricedRequests },
                    )}</span>
                  )}
                  {/* Earlier usage that may belong to another budget is shown apart, never added to the bar. */}
                  {counted && budget.ambiguous !== undefined && budget.ambiguous > 0 && (
                    <span className="muted akp-budget-ambiguous">{t("apiKeyPolicy.budgets.ambiguous", {
                      amount: formatBudgetAmount(budget.metric, budget.ambiguous, localeTag),
                    })}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {adding && (
        <form
          className="akp-budget-form"
          aria-label={t("apiKeyPolicy.budgets.add")}
          onSubmit={event => { event.preventDefault(); void add(); }}
        >
          <div className="akp-field">
            <label className="field-label" htmlFor={formId + "-metric"}>{t("apiKeyPolicy.budget.metric")}</label>
            <Select id={formId + "-metric"} fullWidth value={metric} onChange={value => setMetric(value as ApiKeyBudgetMetric)}
              options={METRICS.map(option => ({ value: option.value, label: t(option.label) }))} />
          </div>
          <div className="akp-field">
            <label className="field-label" htmlFor={formId + "-limit"}>{t("apiKeyPolicy.budget.limit")}</label>
            <input
              id={formId + "-limit"}
              className="input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              aria-label={t("apiKeyPolicy.budget.limit")}
              value={limit}
              aria-invalid={limitError !== null}
              aria-describedby={limitError ? limitErrorId : undefined}
              onChange={event => setLimit(event.target.value)}
            />
            {limitError && <p id={limitErrorId} className="awi-delete-error">{limitError}</p>}
          </div>
          <div className="akp-field">
            <label className="field-label" htmlFor={formId + "-period"}>{t("apiKeyPolicy.budget.period")}</label>
            <Select id={formId + "-period"} fullWidth value={period} onChange={value => setPeriod(value as ApiKeyBudgetPeriod)}
              options={PERIODS.map(option => ({ value: option.value, label: t(option.label) }))} />
          </div>
          <div className="akp-field akp-field-wide">
            <label className="field-label" htmlFor={formId + "-target"}>{t("apiKeyPolicy.budget.target")}</label>
            <Select id={formId + "-target"} fullWidth value={target} onChange={setTarget} options={options} />
          </div>
          <div className="akp-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={!limitValid || full || pending}>
              {pending ? t("apiKeyPolicy.saving") : t("apiKeyPolicy.budgets.save")}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={pending} onClick={() => { setAdding(false); setFailure(null); }}>
              {t("common.cancel")}
            </button>
          </div>
        </form>
      )}
      {failure && <ApiKeyPolicySaveError failure={failure} />}
    </section>
  );
}

