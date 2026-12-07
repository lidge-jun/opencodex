/**
 * Where JEV quota pacing meets the request path.
 *
 * Two steps, because the speed tier depends on the account and the account is chosen late:
 *
 *  1. `planJevQuotaPacing` runs with final-route normalization. It settles the request at standard
 *     and records which accelerated tiers this route could send at all, using the same permission
 *     and wire checks as an ordinary request (`comboBlocksSpeedTier`, `decideTier`). The caller's
 *     own `service_tier` is not consulted: under pacing the tier is chosen, not requested.
 *  2. `applyJevQuotaPacing` runs once the serving account is known, and again whenever a retry
 *     moves to another account. It picks the fastest planned tier that account can sustain and
 *     rewrites the tier decision the adapter serializes. An account with no usable evidence gets
 *     standard, which also resets a tier chosen for the previous account.
 *
 * Version 1 paces Codex subscription traffic only: the canonical OpenAI forward route in the shared
 * quota group. Every other route (API keys, Anthropic, model-variant Fast lanes) stays at standard.
 */
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import type { CodexAuthContext } from "../../codex/auth-context";
import { codexQuotaScopeForModel } from "../../codex/routing/health-store";
import { JEV_PACING_TIER_RANK, jevPacedTierForAccount, type JevPacedTier, type JevPacingReason } from "../../combos/jev-quota-pacing";
import { noteJevPacingSend, type JevPacingProvider, type JevPacingTierRank } from "../../combos/jev-quota-pacing-history";
import { comboBlocksSpeedTier } from "../../combos/speed";
import { jevPacingRequestedTier } from "../../lib/jev-quota-pacing-report";
import { decisionQuotaSinkActive } from "../../lib/decision-quota-sink";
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
  return ctx.mainQuotaDispatch ? { provider: "codex-main", id: MAIN_CODEX_ACCOUNT_ID } : undefined;
}

/** Settle a pacing request at standard and record the accelerated tiers this route could send. */
export function planJevQuotaPacing(
  parsed: OcxParsedRequest,
  input: {
    route: PacingRoute & { codexAccountMode?: unknown };
    config: Pick<OcxConfig, "fastMode">;
    policy: ResolvedFastPolicy;
    /** The target's explicit speed permission; absent permits nothing under pacing. */
    permitted: readonly OcxComboSpeedTier[] | undefined;
    nativeUltraFast?: boolean;
    callerTier?: string;
    responseTierAuthoritative?: boolean;
  },
): void {
  const { route, config, policy } = input;
  const permitted = input.permitted ?? [];
  const candidates: JevQuotaPacingCandidate[] = [];
  const wire = policy.fastWire?.kind === "service-tier" ? policy.fastWire : undefined;
  if (wire && route.codexAccountMode && isCanonicalOpenAiForwardProvider(route.provider)
    && codexQuotaScopeForModel(route.modelId) === "shared") {
    for (const requested of ["ultrafast", "priority"] as const) {
      if (comboBlocksSpeedTier(permitted, config.fastMode, requested, policy, input.nativeUltraFast)) continue;
      const decision = decideTier(policy, config.fastMode, requested);
      // Native Ultrafast has no wire mapping: the ordinary path forwards the caller's own field, and
      // normalization has already proved this route does so. The paced request carries it the same way.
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
  parsed.options.jevQuotaPacing = {
    candidates,
    requestedTier: jevPacingRequestedTier(input.callerTier),
    // Standard under pacing is a decision, not a suppressed caller request.
    standardObservation: tierObservationContext(policy, false, undefined, input.responseTierAuthoritative),
  };
  settle(parsed, parsed.options.jevQuotaPacing, "standard");
}

function settle(parsed: OcxParsedRequest, plan: JevQuotaPacingPlan, tier: JevPacedTier, reason?: JevPacingReason): void {
  const candidate = plan.candidates.find(row => row.tier === tier);
  plan.applied = candidate ? candidate.tier : "standard";
  parsed.options.tierDecision = candidate ? candidate.decision : { kind: "drop" };
  parsed.options.serviceTier = candidate?.decision.kind === "set" ? candidate.decision.value : candidate?.forwardedTier;
  parsed.options.tierObservation = {
    ...(candidate ? candidate.observation : plan.standardObservation),
    ...(reason ? { jevQuotaPacing: { requestedTier: plan.requestedTier, sentTier: plan.applied, reason } } : {}),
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
  now = Date.now(),
): void {
  const plan = parsed.options.jevQuotaPacing;
  if (!plan && !decisionQuotaSinkActive()) return;
  const account = pacingAccount(route, ctx);
  if (!plan) {
    if (account) noteJevPacingSend(account.provider, account.id, settledTierRank(parsed), now);
    return;
  }
  const choice = jevPacedTierForAccount(account, plan.candidates.map(candidate => candidate.tier), now);
  settle(parsed, plan, choice.tier, choice.reason);
  if (account) noteJevPacingSend(account.provider, account.id, JEV_PACING_TIER_RANK[plan.applied ?? "standard"], now);
}
