import { parseCapacityReason } from "../codex/quota-capacity";
import { isValidCodexAccountId } from "../codex/account-id";
import { remainingPercentFromUsed } from "../providers/quota-unified/types";
import { apiError, apiJson, proxyUnreachable, resolveBaseUrl, type AccountDeps } from "./account-api";
import { accountUsage } from "./account-usage";

function historyDate(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "unknown";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "unknown";
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function renderPoolWindows(payload: Record<string, unknown>): number {
  const rows = payload.rows;
  const coverage = payload.coverage;
  const observed = payload.observed;
  const hypothetical = payload.hypothetical;
  const valid = finiteNumber(payload.generatedAt) && finiteNumber(payload.evidenceMaxAgeMs)
    && finiteNumber(payload.fiveHourWindowMs) && Array.isArray(rows) && record(coverage)
    && ["configured", "comparable", "stale", "missing", "weeklyBlocked", "weeklyUnverified", "windowUnknown", "excluded"]
      .every(key => finiteNumber(coverage[key]))
    && record(observed) && finiteNumber(observed.comparableAccounts) && Array.isArray(observed.phases)
    && Array.isArray(observed.cyclicGapsMinutes) && observed.cyclicGapsMinutes.every(finiteNumber)
    && record(hypothetical) && hypothetical.kind === "hypothetical" && hypothetical.executes === false
    && hypothetical.activationSemantics === "unverified"
    && (hypothetical.suggestedAdjacentGapMinutes === null || finiteNumber(hypothetical.suggestedAdjacentGapMinutes))
    && (hypothetical.recommendation === "insufficient-evidence-to-propose-activation-time"
      || hypothetical.recommendation === "insufficient-comparable-evidence");
  if (!valid) return apiError({}, "Invalid pool window diagnostic response", 502);
  for (const row of rows) {
    if (!record(row) || typeof row.accountId !== "string" || typeof row.logLabel !== "string"
      || typeof row.status !== "string" || (row.reason !== undefined && typeof row.reason !== "string")
      || (row.observed !== undefined && !record(row.observed))) {
      return apiError({}, "Invalid pool window diagnostic response", 502);
    }
  }
  const lines = [
    "OBSERVED",
    `Generated ${historyDate(payload.generatedAt)}; max evidence age ${Math.round((payload.evidenceMaxAgeMs as number) / 60_000)} minutes; 5-hour window ${Math.round((payload.fiveHourWindowMs as number) / 60_000)} minutes`,
    "ACCOUNT\tSTATUS\tOBSERVED\tSOURCE\tLEFT\tRESET\tWINDOW START\tREASON",
  ];
  if (rows.length === 0) lines.push("No configured Codex pool accounts.");
  for (const row of rows as Array<Record<string, unknown>>) {
    const evidence = record(row.observed) ? row.observed : {};
    lines.push([
      row.logLabel as string,
      row.status as string,
      evidence.observedAt !== undefined ? historyDate(evidence.observedAt) : "-",
      typeof evidence.source === "string" ? evidence.source : "-",
      finiteNumber(evidence.usedPercent) ? `${remainingPercentFromUsed(evidence.usedPercent)}%` : "-",
      evidence.resetAtMs !== undefined ? historyDate(evidence.resetAtMs) : "-",
      evidence.windowStartedAtMs !== undefined ? historyDate(evidence.windowStartedAtMs) : "-",
      typeof row.reason === "string" ? row.reason : "-",
    ].join("\t"));
  }
  const counts = coverage as Record<string, number>;
  lines.push(`Coverage: total ${counts.configured}, comparable ${counts.comparable}, stale ${counts.stale}, missing ${counts.missing}, weekly-blocked ${counts.weeklyBlocked}, weekly-unverified ${counts.weeklyUnverified}, window-unknown ${counts.windowUnknown}, excluded ${counts.excluded}`);
  lines.push(`Comparable cohort: ${observed.comparableAccounts}`);
  const gaps = observed.cyclicGapsMinutes as number[];
  if (gaps.length > 0) lines.push(`Observed cyclic phase gaps (minutes): ${gaps.join(", ")}`);
  lines.push("HYPOTHETICAL (read-only; nothing is executed)");
  const suggested = hypothetical.suggestedAdjacentGapMinutes as number | null;
  if (suggested !== null) lines.push(`Suggested adjacent gap (minutes): ${suggested}`);
  lines.push(hypothetical.recommendation === "insufficient-evidence-to-propose-activation-time"
    ? "Recommendation: insufficient evidence to propose an activation time (provider activation semantics are unverified)."
    : "Recommendation: insufficient comparable evidence; no activation time is proposed.");
  if (typeof hypothetical.note === "string") lines.push(hypothetical.note);
  console.log(lines.join("\n"));
  return 0;
}

/** Read cached pool observations without refreshing credentials or spending quota. */
export async function cmdAccountHistory(args: string[], deps: AccountDeps): Promise<number> {
  const [provider, ...rest] = args;
  if (provider === "openai" && rest[0] === "--pool-windows") {
    let json = false;
    let valid = true;
    for (const flag of rest.slice(1)) {
      if (flag === "--json" && !json) json = true;
      else valid = false;
    }
    if (!valid) {
      return accountUsage("history", args, "Usage: ocx account history openai --pool-windows [--json]")();
    }
    const baseUrl = await resolveBaseUrl(deps);
    if (!baseUrl) return proxyUnreachable();
    const result = await apiJson(deps, baseUrl, "GET", "/api/codex-auth/quota/pool-windows");
    if (result.status === 0) return proxyUnreachable(result.transportError);
    if (result.status !== 200) return apiError(result.json, "Pool window diagnostic unavailable", result.status);
    if (json) { console.log(JSON.stringify(result.json, null, 2)); return 0; }
    return renderPoolWindows(result.json);
  }
  const [accountId, ...flags] = rest;
  let json = false;
  let limit = 200;
  let hasLimit = false;
  let valid = provider === "openai" && isValidCodexAccountId(accountId);
  for (let index = 0; index < flags.length; index++) {
    if (flags[index] === "--json" && !json) json = true;
    else if (flags[index] === "--limit" && !hasLimit && /^(?:[1-9]|[1-9][0-9]|1[0-9]{2}|200)$/.test(flags[index + 1] ?? "")) {
      limit = Number(flags[++index]); hasLimit = true;
    } else valid = false;
  }
  if (!valid) {
    return accountUsage("history", args, "Usage: ocx account history openai <pool-account-id> [--limit <1-200>] [--json] | ocx account history openai --pool-windows [--json]")();
  }
  const baseUrl = await resolveBaseUrl(deps);
  if (!baseUrl) return proxyUnreachable();
  const result = await apiJson(deps, baseUrl, "GET", `/api/codex-auth/quota/history?accountId=${encodeURIComponent(accountId)}&limit=${limit}`);
  if (result.status === 0) return proxyUnreachable(result.transportError);
  if (result.status !== 200) return apiError(result.json, "Quota history unavailable", result.status);
  if (json) { console.log(JSON.stringify(result.json, null, 2)); return 0; }
  const observations = result.json.observations;
  if (!Array.isArray(observations)) return apiError({}, "Invalid quota history response", 502);
  console.log("OBSERVED\tSOURCE\tWINDOW\tLEFT\tRESET");
  if (!observations.length) console.log("No quota observations for this credential publication.");
  for (const observation of observations) {
    if (!observation || typeof observation !== "object" || !Array.isArray(observation.windows)
      || !Number.isFinite(observation.observedAt)) return apiError({}, "Invalid quota history response", 502);
    for (const window of observation.windows) {
      const left = finiteNumber(window.usedPercent) ? `${remainingPercentFromUsed(window.usedPercent)}%` : "-";
      console.log(`${historyDate(observation.observedAt)}\t${observation.source}\t${window.family}/${window.window}\t${left}\t${historyDate(window.resetAtMs)}`);
    }
  }
  const capacity = result.json.capacity;
  if (capacity && typeof capacity === "object" && "status" in capacity && capacity.status === "estimated"
    && "estimates" in capacity && Array.isArray(capacity.estimates)) {
    console.log("Effective capacity estimate (low confidence; not a provider token limit):");
    for (const estimate of capacity.estimates) {
      if (estimate && Number.isFinite(estimate.estimatedTokens) && Number.isSafeInteger(estimate.sampleCount)) {
        console.log(`${estimate.window}\t~${estimate.estimatedTokens} reported tokens / 100%\t${estimate.sampleCount} samples`);
      }
    }
  }
  if (capacity && typeof capacity === "object" && "status" in capacity && capacity.status === "insufficient-evidence") {
    const reason = "reason" in capacity ? parseCapacityReason(capacity.reason) : undefined;
    console.log(`Effective capacity: insufficient evidence${reason ? ` (${reason})` : ""}.`);
  }
  return 0;
}
