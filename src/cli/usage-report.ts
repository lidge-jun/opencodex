/**
 * Human rendering for `ocx usage`.
 *
 * Kept out of `observe.ts` and away from the shared `summaryLines()` helper on
 * purpose. `summaryLines()` is a generic depth-1 flattener shared with
 * storage/memory/debug/claude-inbound/injection; it renders any array as
 * "N item(s)", which is why every per-model and per-provider cost the server
 * computes used to vanish before reaching the terminal. Deepening it would
 * change five unrelated commands.
 *
 * Formatting follows the existing CLI house style: dynamic `padEnd` columns
 * (as in `formatAccountTable`), plain text, no ANSI colour.
 */

import type { UsageModelView } from "./usage-model-search";
import { cellWidth, padCell } from "./table-cells";

interface CostRow {
  provider: string;
  model?: string;
  resolvedModel?: string;
  measuredRequests?: number;
  requests: number;
  totalTokens: number;
  estimatedCostUsd?: number;
}

interface UsageReportInput {
  source?: "hub";
  scope?: "client";
  usageIncomplete?: true;
  usageIncompleteReason?: "oversized_rows";
  range?: string;
  surface?: string;
  since?: number | null;
  until?: number;
  customWindow?: boolean;
  summary?: {
    requests?: number;
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    cacheReadInputTokens?: number;
    cacheObservedRequests?: number;
    measuredRequests?: number;
    breakdownRequests?: number;
    nonReadInputTokens?: number;
    nonReadInputRequests?: number;
    durationMs?: number;
    durationSamples?: number;
    estimatedCostUsd?: number;
    unpricedRequests?: number;
    unmeteredRequests?: number;
  };
  models?: CostRow[];
  providers?: CostRow[];
  days?: { date: string; requests: number; totalTokens: number; estimatedCostUsd?: number }[];
  filter?: { classifierStage?: string | null; apiKeyId?: string | null; provider: string | null; model: string | null; matched: boolean; comboOverlap: boolean };
  /**
   * Per-account totals the API already returns and the CLI discarded (#2700).
   *
   * Withheld by the server -- sent as `[]` -- whenever a provider or model filter is active,
   * because account rows are not provider-partitioned in a way the projection could honestly
   * re-derive (summary.ts, reasoned around :865-872). An empty array therefore means two very
   * different things, and the renderer must say which.
   */
  accounts?: {
    accountLogLabel: string;
    ambiguous?: boolean;
    measuredAttempts?: number;
    requests: number;
    totalTokens: number;
    estimatedCostUsd?: number;
  }[];
}

const MAX_MODEL_ROWS = 10;

function terminalText(value: unknown): string {
  const text = typeof value === "string" ? value
    : value === null || value === undefined ? ""
    : typeof value === "number" || typeof value === "boolean" ? String(value) : "[invalid]";
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, character => {
    const code = character.charCodeAt(0);
    return code <= 0x7f
      ? `\\x${code.toString(16).padStart(2, "0")}`
      : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

function count(value: number | undefined): string {
  if (value === undefined || value === null) return "0";
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "—";
}

/**
 * Matches the dashboard's `~$` with four fraction digits. Estimates below a
 * hundredth of a cent still read as a number rather than collapsing to $0.00,
 * which matters when a single request is being inspected.
 */
function usd(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `~$${value.toFixed(4)}`;
}

function table(header: string[], rows: string[][]): string[] {
  if (rows.length === 0) return [];
  header = header.map(terminalText);
  rows = rows.map(row => row.map(terminalText));
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map(r => cellWidth(r[i] ?? ""))));
  const line = (cols: string[]): string => cols.map((c, i) => padCell(c ?? "", widths[i]!)).join("  ").trimEnd();
  return [line(header), ...rows.map(line)];
}

function describeScope(data: UsageReportInput): string {
  const interval = data.customWindow && typeof data.since === "number" && typeof data.until === "number"
    ? `custom ${new Date(data.since).toISOString()} to ${new Date(data.until).toISOString()} (inclusive)`
    : data.range ?? "?";
  const parts = [`Usage — ${interval}`];
  if (data.surface && data.surface !== "all") parts.push(`surface=${data.surface}`);
  if (data.filter?.provider) parts.push(`provider=${data.filter.provider}`);
  if (data.filter?.apiKeyId) parts.push(`api-key-id=${data.filter.apiKeyId}`);
  if (data.filter?.model) parts.push(`model=${data.filter.model}`);
  if (data.filter?.classifierStage) parts.push(`classifier-stage=${data.filter.classifierStage}`);
  return terminalText(parts.join(", "));
}

export function formatUsageReport(data: UsageReportInput, options?: { modelView?: UsageModelView; modelRowLimit?: number }): string[] {
  const summary = data.summary ?? {};
  const lines: string[] = [describeScope(data), ""];
  if (data.source === "hub" && data.scope === "client") {
    lines.push("Source: hub — this client's data key only. Account totals are not shared.", "");
  }
  if (data.usageIncomplete === true) {
    lines.push("WARNING: Usage is incomplete; some records could not be included. Totals and rankings reflect readable records only.", "");
  }
  const view = options?.modelView;
  if (view) {
    lines.push(`Model search ${JSON.stringify(view.query)}: ${view.returnedModelCount} of ${view.matchedModelCount} matching model rows (limit ${view.limit}). Report totals are unchanged.`, "");
    if (view.matchedModelCount === 0) lines.push("No model rows match this search. Change --search or use --search= to show the model view.", "");
  }

  if (data.filter && !data.filter.matched) {
    const what = [data.filter.apiKeyId && `API key "${data.filter.apiKeyId}"`, data.filter.provider && `provider "${data.filter.provider}"`, data.filter.model && `model "${data.filter.model}"`, data.filter.classifierStage && `classifier stage "${data.filter.classifierStage}"`]
      .filter(Boolean).join(" and ");
    lines.push(data.usageIncomplete === true
      ? `No matching readable usage records for ${terminalText(what)} in this range; skipped records may contain matches.`
      : `No usage recorded for ${terminalText(what)} in this range.`);
    lines.push("Check the spelling against `ocx usage --json`, or widen --range.");
    return lines.map(terminalText);
  }

  const tokenSplit = [
    summary.inputTokens !== undefined ? `in ${count(summary.inputTokens)}` : null,
    summary.outputTokens !== undefined ? `out ${count(summary.outputTokens)}` : null,
    summary.cachedInputTokens ? `cached ${count(summary.cachedInputTokens)}` : null,
  ].filter(Boolean).join(" / ");

  lines.push(`Requests   ${count(summary.requests)}`);
  if (!data.filter?.classifierStage) lines.push(`Tokens     ${count(summary.totalTokens)}${tokenSplit ? `  (${tokenSplit})` : ""}`);
  lines.push(`Est. cost  ${usd(summary.estimatedCostUsd)}    API list-price equivalent (this range)`);
  if (data.filter?.classifierStage) {
    const measured = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) ? count(value) : "—";
    const covered = (value: number | undefined, samples: number | undefined) => typeof samples === "number" && samples > 0 ? measured(value) : "—";
    const fullyCovered = (value: number | undefined, samples: number | undefined) => typeof summary.requests === "number" && summary.requests > 0 && samples === summary.requests ? measured(value) : "—";
    const breakdownComplete = typeof summary.requests === "number" && summary.requests > 0 && summary.breakdownRequests === summary.requests;
    lines.push(`Total           ${covered(summary.totalTokens, summary.measuredRequests)} (${measured(summary.measuredRequests)}/${measured(summary.requests)} requests measured)`);
    lines.push(`Input           ${breakdownComplete ? measured(summary.inputTokens) : "—"} (${measured(summary.breakdownRequests)}/${measured(summary.requests)} requests measured)`);
    const cacheComplete = summary.nonReadInputRequests === summary.requests && summary.cacheObservedRequests === summary.requests;
    lines.push(`Cache reads     ${cacheComplete ? fullyCovered(summary.cacheReadInputTokens, summary.cacheObservedRequests) : "—"} (${measured(summary.cacheObservedRequests)}/${measured(summary.requests)} requests observed)`);
    const nonReadPartial = typeof summary.nonReadInputRequests === "number" && summary.nonReadInputRequests > 0
      && (typeof summary.requests !== "number" || summary.nonReadInputRequests < summary.requests);
    lines.push(`Non-read input  ${covered(summary.nonReadInputTokens, summary.nonReadInputRequests)} (${nonReadPartial ? "partial, " : ""}${measured(summary.nonReadInputRequests)}/${measured(summary.requests)} requests measured)`);
    lines.push(`Output          ${breakdownComplete ? measured(summary.outputTokens) : "—"} (${measured(summary.breakdownRequests)}/${measured(summary.requests)} requests measured)`);
    const samples = summary.durationSamples;
    const average = typeof samples === "number" && samples > 0 && typeof summary.durationMs === "number" && Number.isFinite(summary.durationMs)
      ? `${(summary.durationMs / samples).toFixed(2)} ms` : "—";
    lines.push(`Avg. latency    ${average} (${measured(samples)}/${measured(summary.requests)} requests measured)`);
  }

  const unpriced = summary.unpricedRequests ?? 0;
  const unmetered = summary.unmeteredRequests ?? 0;
  if (unpriced > 0 || unmetered > 0) {
    // Spelled out because a $0 total is ambiguous otherwise: it can mean "no
    // spend" or "no price row matched", and those are very different answers.
    lines.push(`           ${count(unpriced)} unpriced, ${count(unmetered)} unmetered excluded from ~$`);
  }

  const rowTokens = (row: CostRow) => data.filter?.classifierStage && !(typeof row.measuredRequests === "number" && row.measuredRequests > 0)
    ? "—" : count(row.totalTokens);
  const providers = (data.providers ?? []).filter(row => row.requests > 0);
  if (providers.length > 0) {
    lines.push("");
    lines.push(...table(
      ["PROVIDER", "REQUESTS", "TOKENS", "EST. COST"],
      providers.map(row => [row.provider, count(row.requests), rowTokens(row), usd(row.estimatedCostUsd)]),
    ));
  }

  // Per-account spend (#2700). The two empty cases are distinguished deliberately: printing an
  // empty table under a filter would repeat the silently-wrong-output defect this unit removes,
  // because "what did this provider cost me per account" is the most natural way to ask and the
  // server cannot answer it honestly.
  const accountFilterActive = Boolean(data.filter?.provider || data.filter?.model);
  const accounts = (data.accounts ?? []).filter(row => row.requests > 0);
  if (accountFilterActive && data.scope !== "client") {
    lines.push("");
    lines.push("ACCOUNT: not reported under a provider or model filter; run without filters for per-account totals.");
  } else if (accounts.length > 0) {
    lines.push("");
    lines.push(...table(
      ["ACCOUNT", "REQUESTS", "TOKENS", "EST. COST"],
      accounts.map(row => [
        // An ambiguous row aggregates several accounts, so reading it as one account draws the
        // wrong conclusion. Mark it rather than presenting it as a single identity.
        row.ambiguous ? `${terminalText(row.accountLogLabel)} (ambiguous)` : terminalText(row.accountLogLabel),
        count(row.requests),
        data.filter?.classifierStage && !(typeof row.measuredAttempts === "number" && row.measuredAttempts > 0) ? "—" : count(row.totalTokens),
        usd(row.estimatedCostUsd),
      ]),
    ));
  }

  const models = view ? (data.models ?? []) : (data.models ?? []).filter(row => row.requests > 0);
  if (models.length > 0) {
    lines.push("");
    const shown = models.slice(0, view?.limit ?? options?.modelRowLimit ?? MAX_MODEL_ROWS);
    lines.push(...table(
      ["MODEL", "PROVIDER", "REQUESTS", "TOKENS", "EST. COST"],
      shown.map(row => [row.resolvedModel && row.resolvedModel !== row.model ? `${row.model ?? "-"} → ${row.resolvedModel}` : row.model ?? row.resolvedModel ?? "-", row.provider, count(row.requests), rowTokens(row), usd(row.estimatedCostUsd)]),
    ));
    if (models.length > shown.length) {
      lines.push(`... ${models.length - shown.length} more (use --json)`);
    }
  }

  if (data.filter?.comboOverlap) {
    lines.push("");
    lines.push("Some requests ran as combos, so per-model request counts can overlap. Cost does not.");
  }

  lines.push("");
  lines.push("Not a billing receipt. Subscription usage or provider credits may apply instead.");
  return lines.map(terminalText);
}
