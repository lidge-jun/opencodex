/**
 * Where JEV quota pacing meets the request path.
 *
 * Two steps, because the speed tier depends on the account and the account is chosen late:
 *
 *  1. `planJevQuotaPacing` runs with final-route normalization. It records which accelerated tiers
 *     this route could send at all, using the same permission and wire checks as an ordinary
 *     request (`comboBlocksSpeedTier`, `decideTier`), and reads the caller's speed choice:
 *     - `auto` (only advertised while quota pacing is on) asks for a paced tier;
 *     - Fast or Ultrafast is a ceiling: the JEV-selected target keeps serving and sends the fastest
 *       tier it permits at or below the request, down to standard. Speed never re-selects a target;
 *     - anything else (Standard, no field) sends standard.
 *  2. `applyJevQuotaPacing` runs once the serving account is known, and again whenever a retry
 *     moves to another account. A paced request gets the fastest planned tier that account can
 *     sustain; an account with no usable evidence gets standard, which also resets a tier chosen
 *     for the previous account. Caller-chosen tiers are settled again unchanged.
 *
 * Accelerated tiers are sent on Codex subscription traffic only: the canonical OpenAI forward route.
 * Pacing additionally needs the shared quota group whose history it forecasts. Every other route
 * (API keys, Anthropic, model-variant Fast lanes) stays at standard.
 */
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import { isMainQuotaDispatchLive } from "../../codex/main-account-cache";
import type { CodexAuthContext } from "../../codex/auth-context";
import { codexQuotaScopeForModel } from "../../codex/routing/health-store";
import { JEV_PACING_TIER_RANK, jevPacedTierForAccount, type JevPacedTier, type JevPacingReason } from "../../combos/jev-quota-pacing";
import { noteJevPacingSend, type JevPacingProvider, type JevPacingTierRank } from "../../combos/jev-quota-pacing-history";
import { comboBlocksSpeedTier } from "../../combos/speed";
import { jevPacingRequestedTier } from "../../lib/jev-quota-pacing-report";
import { decisionQuotaSinkActive } from "../../lib/decision-quota-sink";
import { canonicalFastTierMarker, decideTier, tierObservationContext, type ResolvedFastPolicy } from "../../providers/fastwire";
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

/** How the caller's `service_tier` asks a JEV combo to choose speed. */
function jevSpeedRequest(
  callerTier: string | undefined,
  auto: boolean,
  policy?: ResolvedFastPolicy,
): { mode: "auto" } | { mode: "standard" } | { mode: "manual"; ceiling: "fast" | "ultrafast" } {
  let marker = canonicalFastTierMarker(callerTier);
  const wire = policy?.fastWire;
  if (marker === undefined && callerTier !== undefined && wire?.kind === "service-tier") {
    if (callerTier === wire.canonicalToWire.ultrafast) marker = "ultrafast";
    else if (callerTier === wire.canonicalToWire.priority) marker = "priority";
  }
  if (marker !== undefined) return { mode: "manual", ceiling: marker === "ultrafast" ? "ultrafast" : "fast" };
  return auto && callerTier?.trim().toLowerCase() === "auto" ? { mode: "auto" } : { mode: "standard" };
}

/** Record the accelerated tiers this route could send and settle the caller's speed choice. */
export function planJevQuotaPacing(
  parsed: OcxParsedRequest,
  input: {
    route: PacingRoute & { codexAccountMode?: unknown };
    config: Pick<OcxConfig, "fastMode">;
    policy: ResolvedFastPolicy;
    /** The target's explicit speed permission; absent permits nothing here. */
    permitted: readonly OcxComboSpeedTier[] | undefined;
    nativeUltraFast?: boolean;
    callerTier?: string;
    responseTierAuthoritative?: boolean;
    /** Quota pacing is on, so `auto` is a selectable speed. */
    auto?: boolean;
    /** Non-jev-auto paced combos keep the legacy per-request automatic policy. */
    callerChoosesSpeed?: boolean;
  },
): void {
  const { route, config, policy } = input;
  const permitted = input.permitted ?? [];
  const request = input.callerChoosesSpeed
    ? jevSpeedRequest(input.callerTier, input.auto === true, policy)
    : { mode: "auto" as const };
  const candidates: JevQuotaPacingCandidate[] = [];
  const wire = policy.fastWire?.kind === "service-tier" ? policy.fastWire : undefined;
  const subscription = wire !== undefined && isCanonicalOpenAiForwardProvider(route.provider);
  const eligible = request.mode === "manual" ? subscription
    : request.mode === "auto" && subscription && !!route.codexAccountMode && codexQuotaScopeForModel(route.modelId) === "shared";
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
    requestedTier: jevPacingRequestedTier(input.callerTier),
    mode: request.mode,
    ...(input.callerChoosesSpeed ? { callerChoosesSpeed: true as const } : {}),
    autoAvailable: input.auto === true,
    ...(request.mode === "manual" ? { ceiling: request.ceiling } : {}),
    // Standard under JEV speed control is a decision, not a suppressed caller request.
    standardObservation: tierObservationContext(policy, false, undefined, input.responseTierAuthoritative),
  };
  if (plan.mode === "auto") settle(parsed, plan, "standard");
  else settleCallerChoice(parsed, plan);
}

/** Fast or Ultrafast is a ceiling on the selected target; anything else is standard. */
function settleCallerChoice(parsed: OcxParsedRequest, plan: JevQuotaPacingPlan): void {
  if (plan.mode !== "manual" || !plan.ceiling) {
    const askedAuto = plan.requestedTier === "auto";
    settle(parsed, plan, "standard", askedAuto && plan.autoAvailable !== true ? "quota_pacing_disabled" : "caller_standard");
    return;
  }
  const ceiling = JEV_PACING_TIER_RANK[plan.ceiling];
  const tier = (["ultrafast", "fast"] as const).find(row =>
    JEV_PACING_TIER_RANK[row] <= ceiling && plan.candidates.some(candidate => candidate.tier === row)) ?? "standard";
  settle(parsed, plan, tier, tier === plan.ceiling ? "caller_tier" : "caller_tier_downgraded");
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
  if (plan.mode !== undefined && plan.mode !== "auto") settleCallerChoice(parsed, plan);
  else {
    // File-backed Pool main carries an identity-only writer. The materialized dispatch
    // proves the same identity AND the credential generation for this attempt's quota.
    // Keep every other route, and any stale or unproven writer, unchanged.
    if (plan.callerChoosesSpeed && account?.provider === "codex-main" && ctx?.kind === "main-pool") {
      const dispatch = ctx.mainQuotaDispatch, writer = ctx.mainQuotaWriter;
      if (dispatch && writer && isMainQuotaDispatchLive(dispatch)
        && writer.identityKey === dispatch.writer.identityKey && writer.identityGeneration === dispatch.writer.identityGeneration) {
        ctx.mainQuotaWriter = dispatch.writer;
      }
    }
    const choice = jevPacedTierForAccount(account, plan.candidates.map(candidate => candidate.tier), now, plan.callerChoosesSpeed);
    settle(parsed, plan, choice.tier, choice.reason);
  }
  if (account) noteJevPacingSend(account.provider, account.id, JEV_PACING_TIER_RANK[plan.applied ?? "standard"], now);
}
