/**
 * Consumption of one key over a chosen window: totals and a per-model table, read from the same
 * `/api/usage` aggregate the Usage page uses, filtered to this key.
 */
import { useEffect, useState, type ReactNode } from "react";
import { useT, type TKey } from "../../i18n/shared";
import { Notice } from "../../ui";
import { withFetchDeadline } from "../../bounded-fetch";
import { readUsageMetadata, readUsageResponseJson, type UsageReadMetadata } from "../../usage-summary-resource";
import { UsageIncompleteNotice } from "../usage-incomplete-notice";
import { formatCount, formatUsd } from "./api-key-policy-format";

type UsageRange = "7d" | "30d" | "all";

/** A read that has not answered by then lands in the failed state, where Retry is offered. */
const USAGE_READ_TIMEOUT_MS = 30_000;

const RANGES: ReadonlyArray<{ value: UsageRange; label: TKey }> = [
  { value: "7d", label: "apiKeyPolicy.usage.range7d" },
  { value: "30d", label: "apiKeyPolicy.usage.range30d" },
  { value: "all", label: "apiKeyPolicy.usage.rangeAll" },
];

interface KeyUsageModel {
  provider: string;
  model: string;
  requests: number;
  totalTokens: number;
  estimatedCostUsd?: number;
}

interface KeyUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  unpricedRequests: number;
  models: KeyUsageModel[];
  /** Whether the ledger had records this window could not read. */
  metadata: UsageReadMetadata;
}

function readKeyUsage(value: unknown): KeyUsage | null {
  if (!value || typeof value !== "object") return null;
  const body = value as { summary?: Record<string, unknown>; models?: unknown };
  const summary = body.summary;
  if (!summary || typeof summary.requests !== "number") return null;
  const number = (field: unknown): number => typeof field === "number" && Number.isFinite(field) ? field : 0;
  const models = Array.isArray(body.models) ? body.models.filter((row): row is KeyUsageModel => !!row
    && typeof row === "object" && typeof (row as KeyUsageModel).model === "string"
    && typeof (row as KeyUsageModel).requests === "number") : [];
  return {
    requests: number(summary.requests),
    inputTokens: number(summary.inputTokens),
    outputTokens: number(summary.outputTokens),
    estimatedCostUsd: number(summary.estimatedCostUsd),
    unpricedRequests: number(summary.unpricedRequests),
    models: [...models].sort((a, b) => b.requests - a.requests),
    metadata: readUsageMetadata(value),
  };
}

export default function ApiKeyUsageSection({
  apiBase,
  keyId,
  localeTag,
  attributionMetadata,
  usageStamp,
  children,
}: {
  apiBase: string;
  keyId: string;
  localeTag?: string;
  /** Gaps in the key list's read, which the lifetime attribution below the totals comes from. */
  attributionMetadata?: UsageReadMetadata;
  /** Changes when the key list reports new usage for this key, which reads the window again. */
  usageStamp?: string;
  /** Lifetime attribution details shown under the window totals. */
  children?: ReactNode;
}) {
  const t = useT();
  const [range, setRange] = useState<UsageRange>("30d");
  const [reload, setReload] = useState(0);
  /** The last answer, the request it answers and its window; a newer request reads as loading until it lands. */
  const [result, setResult] = useState<{ request: string; range: UsageRange; usage: KeyUsage | null } | null>(null);
  const request = keyId + "|" + range + "|" + reload + "|" + (usageStamp ?? "");
  // A re-read of the same window keeps its totals on screen; another window's totals are never shown as this one's.
  const usage = result?.range === range ? result.usage : null;
  const state = result?.request !== request ? "loading" : usage ? "ready" : "failed";
  // The window and the lifetime attribution are two reads of one ledger; either missing records
  // makes the section incomplete, and it says so once.
  const windowIncomplete = state === "ready" && usage?.metadata.usageIncomplete === true;

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ range, apiKeyId: keyId });
    // The deadline covers the body as well as the headers; only a replaced request or an unmount
    // aborts `controller`, so a timeout still lands as a failure.
    withFetchDeadline(USAGE_READ_TIMEOUT_MS, controller.signal, async signal => {
      const res = await fetch(`${apiBase}/api/usage?${query.toString()}`, { signal });
      return readKeyUsage(await readUsageResponseJson<unknown>(res));
    })
      .catch(() => null)
      .then(usage => {
        if (!controller.signal.aborted) setResult({ request, range, usage });
      });
    return () => controller.abort();
  }, [apiBase, keyId, range, request]);

  return (
    <section className="awi-section akp-section" aria-labelledby="akp-usage-title">
      <div className="akp-section-head">
        <h3 id="akp-usage-title" className="awi-section-title">{t("apiKeyPolicy.usage.title")}</h3>
        <div className="usage-segmented" role="group" aria-label={t("apiKeyPolicy.usage.range")}>
          {RANGES.map(option => (
            <button
              key={option.value}
              type="button"
              className={`usage-segmented-btn${range === option.value ? " active" : ""}`}
              aria-label={t(option.label)}
              aria-pressed={range === option.value}
              onClick={() => setRange(option.value)}
            >
              {t(option.label)}
            </button>
          ))}
        </div>
      </div>
      {state === "failed" ? (
        <div className="akp-inline-error">
          <Notice tone="err">{t("apiKeyPolicy.usage.loadFailed")}</Notice>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReload(value => value + 1)}>
            {t("common.retry")}
          </button>
        </div>
      ) : (
        <div className="akp-stats" aria-busy={state === "loading"}>
          <div className="stat">
            <div className="label">{t("apiKeyPolicy.usage.requests")}</div>
            <div className="value">{usage ? formatCount(usage.requests, localeTag) : "—"}</div>
          </div>
          <div className="stat">
            <div className="label">{t("apiKeyPolicy.usage.inputTokens")}</div>
            <div className="value">{usage ? formatCount(usage.inputTokens, localeTag) : "—"}</div>
          </div>
          <div className="stat">
            <div className="label">{t("apiKeyPolicy.usage.outputTokens")}</div>
            <div className="value">{usage ? formatCount(usage.outputTokens, localeTag) : "—"}</div>
          </div>
          <div className="stat">
            <div className="label">{t("apiKeyPolicy.usage.cost")}</div>
            <div className="value">{usage ? formatUsd(usage.estimatedCostUsd, localeTag) : "—"}</div>
          </div>
        </div>
      )}
      <UsageIncompleteNotice data={windowIncomplete ? usage?.metadata : attributionMetadata} />
      {usage && state === "ready" && usage.unpricedRequests > 0 && (
        <p className="muted akp-note">
          {t(usage.unpricedRequests === 1 ? "apiKeyPolicy.usage.unpricedOne" : "apiKeyPolicy.usage.unpriced", { count: usage.unpricedRequests })}
        </p>
      )}
      {usage && state === "ready" && (usage.models.length === 0 ? (
        <p className="muted akp-note">{t("apiKeyPolicy.usage.empty")}</p>
      ) : (
        <div className="tbl-wrap akp-table">
          <table className="tbl">
            <caption className="sr-only">{t("apiKeyPolicy.usage.byModel")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("apiKeyPolicy.usage.colModel")}</th>
                <th scope="col">{t("apiKeyPolicy.usage.colProvider")}</th>
                <th scope="col" className="num">{t("apiKeyPolicy.usage.requests")}</th>
                <th scope="col" className="num">{t("apiKeyPolicy.usage.colTokens")}</th>
                <th scope="col" className="num">{t("apiKeyPolicy.usage.cost")}</th>
              </tr>
            </thead>
            <tbody>
              {usage.models.map(row => (
                <tr key={row.provider + "/" + row.model}>
                  <td><code className="mono">{row.model}</code></td>
                  <td>{row.provider}</td>
                  <td className="num">{formatCount(row.requests, localeTag)}</td>
                  <td className="num">{formatCount(row.totalTokens ?? 0, localeTag)}</td>
                  <td className="num">{typeof row.estimatedCostUsd === "number" ? formatUsd(row.estimatedCostUsd, localeTag) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {children}
    </section>
  );
}

