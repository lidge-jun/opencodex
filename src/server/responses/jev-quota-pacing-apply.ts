/**
 * Auto records eligible tiers at route normalization and settles the choice only after
 * authentication. Account moves repeat that choice without influencing target selection.
 * Manual choices keep the normal path and contribute observations to the same history.
 */
import { cachedUltraFastGrant } from "../../codex/model-entitlements";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import { isMainQuotaDispatchLive, isMainQuotaWriterLive } from "../../codex/main-account-cache";
import type { CodexAuthContext } from "../../codex/auth-context";
import { codexQuotaScopeForModel } from "../../codex/routing/health-store";
import { jevPacedTierForAccount, type JevPacedTier, type JevPacingReason } from "../../combos/jev-quota-pacing";
import { noteJevPacingSend, type JevPacingProvider, type JevPacingTierRank } from "../../combos/jev-quota-pacing-history";
import { comboBlocksSpeedTier } from "../../combos/speed";
import { normalizeSpeedForecast } from "../../lib/jev-quota-pacing-report";
import { decideTier, tierObservationContext, type ResolvedFastPolicy } from "../../providers/fastwire";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers-destination";
import type { OcxComboSpeedTier, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { OcxJevQuotaPacingPlan } from "../../types/request";
import { parseOutboundRequestBody } from "./outbound-request-body";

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

/** Inspect the serialized send. An unknown tier must invalidate an otherwise Fast-only interval. */
function dispatchedTierRank(body: BodyInit | null | undefined, observation?: OcxParsedRequest["options"]["tierObservation"]): JevPacingTierRank | null {
  const payload = typeof body === "string" ? parseOutboundRequestBody(body) : undefined;
  if (!payload) return null;
  const tier = payload.service_tier;
  if (tier === undefined || tier === "default" || tier === "standard") return 0;
  if (typeof tier !== "string") return null;
  const wire = observation?.fastWire;
  const mapping = wire?.kind === "service-tier" ? wire.canonicalToWire : undefined;
  if (tier === "priority" || tier === mapping?.priority) return 1;
  if (tier === "ultrafast" || tier === mapping?.ultrafast) return 2;
  return null;
}

/** Call only after all local admission and budget checks for this physical attempt have passed. */
export function recordJevPacingDispatch(
  config: Pick<OcxConfig, "autoSpeed">,
  route: PacingRoute,
  ctx: CodexAuthContext | undefined,
  body: BodyInit | null | undefined,
  observation?: OcxParsedRequest["options"]["tierObservation"],
): void {
  if (!config.autoSpeed?.enabled || !ctx || !isCanonicalOpenAiForwardProvider(route.provider)
    || codexQuotaScopeForModel(route.modelId) !== "shared") return;
  // A token refresh invalidates a quota writer, but cannot undo a physical send on the same account.
  if (ctx.kind === "pool") {
    const writer = ctx.poolQuotaWriter;
    if (!writer || writer.accountId !== ctx.accountId || writer.credentialGeneration !== ctx.generation) {
      noteJevPacingSend("codex", ctx.accountId, null, Date.now(), { generation: ctx.generation });
      return;
    }
    noteJevPacingSend("codex", ctx.accountId, dispatchedTierRank(body, observation), Date.now(), { lineage: writer.historyIdentity });
    return;
  }
  const writer = ctx.mainQuotaDispatch?.writer;
  if (!writer || !isMainQuotaWriterLive(writer)) return;
  noteJevPacingSend("codex-main", MAIN_CODEX_ACCOUNT_ID, dispatchedTierRank(body, observation), Date.now(), { lineage: writer.identityKey });
}

type Dispatch = (body?: BodyInit | null) => void;

/** Read the current credential and wire policy on each attempt, after the receipt can no longer refuse it. */
export function createPacingDispatchObserver(
  config: Pick<OcxConfig, "autoSpeed">, route: PacingRoute, admission: { authCtx: CodexAuthContext }, parsed: OcxParsedRequest,
): (admit: Dispatch) => Dispatch {
  return admit => !config.autoSpeed?.enabled ? admit : body => {
    admit(body);
    recordJevPacingDispatch(config, route, admission.authCtx, body, parsed.options.tierObservation);
  };
}

/**
 * Choose the tier for the account about to serve this request. Call after every account
 * selection and before the adapter builds the request. A plan alone is never evidence of a send.
 */
export function applyJevQuotaPacing(
  parsed: OcxParsedRequest,
  route: PacingRoute,
  ctx: CodexAuthContext | undefined,
  now: number,
  config: Pick<OcxConfig, "autoSpeed" | "ultraFastAccountIds">,
  headers?: Headers,
  authPolicy: Pick<OcxConfig, "ultraFastAccountIds"> = config,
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
  if (!plan) return;
  const permitted = plan.candidates.map(candidate => candidate.tier).filter(tier => {
    if (tier !== "ultrafast") return true;
    if (!account) return false;
    if (authPolicy.ultraFastAccountIds && !authPolicy.ultraFastAccountIds.includes(account.id)) return false;
    return !!route.modelId && !!headers && cachedUltraFastGrant(account.id, route.modelId, now, headers);
  });
  const choice = jevPacedTierForAccount(account, permitted, now, plan.ceilingPercent);
  settle(parsed, plan, choice.tier, choice.reason);
  // Auth runs before Auto chooses a tier. Keep its live dispatch guard in sync on every replay.
  if (ctx) {
    if (choice.tier === "ultrafast") ctx.ultraFast = true;
    else delete ctx.ultraFast;
  }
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
}
