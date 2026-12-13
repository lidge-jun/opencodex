/**
 * Auto records eligible tiers at route normalization and settles the choice only after
 * authentication. Account moves repeat that choice without influencing target selection.
 * Manual choices keep the normal path and contribute observations to the same history.
 */
import { cachedUltraFastGrant } from "../../codex/model-entitlements";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import { isMainQuotaDispatchLive } from "../../codex/main-account-cache";
import type { CodexAuthContext } from "../../codex/auth-context";
import { codexQuotaScopeForModel } from "../../codex/routing/health-store";
import { JEV_PACING_TIER_RANK, jevPacedTierForAccount, type JevPacedTier, type JevPacingReason } from "../../combos/jev-quota-pacing";
import { noteJevPacingSend, type JevPacingProvider, type JevPacingTierRank } from "../../combos/jev-quota-pacing-history";
import { comboBlocksSpeedTier } from "../../combos/speed";
import { normalizeSpeedForecast } from "../../lib/jev-quota-pacing-report";
import { decideTier, tierObservationContext, type ResolvedFastPolicy } from "../../providers/fastwire";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers-destination";
import type { OcxComboSpeedTier, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { OcxJevQuotaPacingPlan } from "../../types/request";

type JevQuotaPacingPlan = OcxJevQuotaPacingPlan;
type JevQuotaPacingCandidate = JevQuotaPacingPlan["candidates"][number];

type PacingRoute = { provider: OcxProviderConfig; modelId?: string };

/** The account a Codex auth context will bill, or undefined when that is not one this proxy observes. */
function pacingAccount(route: PacingRoute, ctx: CodexAuthContext | undefined): { provider: JevPacingProvider; id: string } | undefined {
  if (!ctx || !isCanonicalOpenAiForwardProvider(route.provider)) return undefined;
  if (ctx.kind === "pool") return { provider: "codex", id: ctx.accountId };
  // A request-owned main context may carry a caller credential; only a captured dispatch proves
  // it is the observed main account whose history this is.
  return ctx.mainQuotaDispatch && isMainQuotaDispatchLive(ctx.mainQuotaDispatch) ? { provider: "codex-main", id: MAIN_CODEX_ACCOUNT_ID } : undefined;
}

/** Record the accelerated tiers this route could send and settle the caller's speed choice. */
export function planJevQuotaPacing(
  parsed: OcxParsedRequest,
  input: {
    route: PacingRoute & { codexAccountMode?: unknown };
    config: Pick<OcxConfig, "fastMode" | "autoSpeed">;
    policy: ResolvedFastPolicy;
    /** The target's explicit speed permission; absent permits nothing here. */
    permitted: readonly OcxComboSpeedTier[] | undefined;
    nativeUltraFast?: boolean;
    responseTierAuthoritative?: boolean;
  },
): void {
  const { route, config, policy } = input;
  const permitted = input.permitted ?? [];
  const candidates: JevQuotaPacingCandidate[] = [];
  const wire = policy.fastWire?.kind === "service-tier" ? policy.fastWire : undefined;
  const eligible = isCanonicalOpenAiForwardProvider(route.provider) && !!route.codexAccountMode
    && codexQuotaScopeForModel(route.modelId) === "shared";
  if (wire && eligible) {
    for (const requested of ["ultrafast", "priority"] as const) {
      if (comboBlocksSpeedTier(permitted, config.fastMode, requested, policy, input.nativeUltraFast)) continue;
      const decision = decideTier(policy, config.fastMode, requested);
      // Native Ultrafast has no wire mapping: the ordinary path forwards the caller's own field, and
      // normalization has already proved this route does so. The planned request carries it the same way.
      const forwarded = decision.kind === "forward-caller" && requested === "ultrafast" && input.nativeUltraFast === true;
      if (decision.kind !== "set" && !forwarded) continue;
      // The global Fast toggle folds an Ultrafast request into Fast; name the tier by what is sent.
      const tier = decision.kind !== "set" || decision.value === wire.canonicalToWire.ultrafast ? "ultrafast"
        : decision.value === wire.canonicalToWire.priority ? "fast" : undefined;
      if (!tier || !permitted.includes(tier) || candidates.some(candidate => candidate.tier === tier)) continue;
      candidates.push({ tier, decision, ...(forwarded ? { forwardedTier: requested } : {}),
        observation: tierObservationContext(policy, config.fastMode, requested, input.responseTierAuthoritative) });
    }
  }
  const plan: JevQuotaPacingPlan = parsed.options.jevQuotaPacing = {
    candidates,
    ceilingPercent: 100 - (config.autoSpeed?.quotaReservePercent ?? 5),
    standardObservation: tierObservationContext(policy, false, undefined, input.responseTierAuthoritative),
  };
  settle(parsed, plan, "standard");
}

function settle(parsed: OcxParsedRequest, plan: JevQuotaPacingPlan, tier: JevPacedTier, reason?: JevPacingReason): void {
  const candidate = plan.candidates.find(row => row.tier === tier);
  plan.applied = candidate ? candidate.tier : "standard";
  parsed.options.tierDecision = candidate ? candidate.decision : { kind: "drop" };
  parsed.options.serviceTier = candidate?.decision.kind === "set" ? candidate.decision.value : candidate?.forwardedTier;
  parsed.options.tierObservation = {
    ...(candidate ? candidate.observation : plan.standardObservation),
    ...(reason ? { jevQuotaPacing: { requestedTier: "auto", sentTier: plan.applied, reason } } : {}),
  };
  // The caller's own field never survives pacing; a forwarded tier is written in its place.
  if (parsed._rawBody && typeof parsed._rawBody === "object") {
    const raw = parsed._rawBody as Record<string, unknown>;
    if (candidate?.forwardedTier !== undefined) raw.service_tier = candidate.forwardedTier;
    else delete raw.service_tier;
  }
}

/** The tier rank a settled, non-paced request will send, or null when it cannot be named. */
function settledTierRank(parsed: OcxParsedRequest): JevPacingTierRank | null {
  const decision = parsed.options.tierDecision;
  if (!decision || decision.kind === "drop") return 0;
  if (decision.kind !== "set") return parsed.options.serviceTier === undefined ? 0 : null;
  const wire = parsed.options.tierObservation?.fastWire;
  if (wire?.kind !== "service-tier") return null;
  return decision.value === wire.canonicalToWire.ultrafast ? 2 : decision.value === wire.canonicalToWire.priority ? 1 : null;
}

/**
 * Choose the tier for the account about to serve this request. Call after every account
 * selection and before the adapter builds the request. Without a pacing plan the request is left
 * alone; its tier is only recorded, so the history can tell paced consumption from other traffic.
 */
export function applyJevQuotaPacing(
  parsed: OcxParsedRequest,
  route: PacingRoute,
  ctx: CodexAuthContext | undefined,
  now: number,
  config: Pick<OcxConfig, "autoSpeed" | "ultraFastAccountIds">,
  headers?: Headers,
): void {
  const plan = parsed.options.jevQuotaPacing;
  if (!plan && !config.autoSpeed?.enabled) return;
  const account = pacingAccount(route, ctx);
  // Publish observed quota for manual sends too, but only with a matching
  // generation-bound dispatch. A login change cannot inherit the old writer.
  if (account?.provider === "codex-main" && ctx?.kind === "main-pool") {
    const dispatch = ctx.mainQuotaDispatch, writer = ctx.mainQuotaWriter;
    if (dispatch && writer && isMainQuotaDispatchLive(dispatch)
      && writer.identityKey === dispatch.writer.identityKey && writer.identityGeneration === dispatch.writer.identityGeneration) {
      ctx.mainQuotaWriter = dispatch.writer;
    }
  }
  if (!plan) {
    if (account) noteJevPacingSend(account.provider, account.id, settledTierRank(parsed), now);
    return;
  }
  const permitted = plan.candidates.map(candidate => candidate.tier).filter(tier => {
    if (tier !== "ultrafast") return true;
    if (!account) return false;
    if (config.ultraFastAccountIds && !config.ultraFastAccountIds.includes(account.id)) return false;
    return !!route.modelId && !!headers && cachedUltraFastGrant(account.id, route.modelId, now, headers);
  });
  const choice = jevPacedTierForAccount(account, permitted, now, plan.ceilingPercent);
  settle(parsed, plan, choice.tier, choice.reason);
  const report = parsed.options.tierObservation?.jevQuotaPacing;
  if (report) {
    report.plannedTier = choice.tier;
    if (!isCanonicalOpenAiForwardProvider(route.provider)) report.reason = "no_subscription_quota";
    const forecast = normalizeSpeedForecast({
      ceiling: plan.ceilingPercent,
      windows: choice.forecasts.map(({ window, usedPercent, projected }) => ({
        window, used: usedPercent, standard: projected.standard,
        ...(permitted.includes("fast") && { fast: projected.fast }),
        ...(permitted.includes("ultrafast") && { ultrafast: projected.ultrafast }),
      })),
    });
    if (forecast) report.forecast = forecast;
  }
  if (account) noteJevPacingSend(account.provider, account.id, JEV_PACING_TIER_RANK[plan.applied ?? "standard"], now);
}
