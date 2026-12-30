import { isCodexAccountGenerationLive } from "../account-store";
import { MAIN_CODEX_ACCOUNT_ID } from "../account-id";
import {
  invalidateTransientProbe,
  releaseTransientProbe,
  resolveHeldAccountDispatch,
  settleTransientProbe,
} from "../../routing/probe-lease";
import {
  CODEX_TRANSIENT_AFFINITY_HOLD_MS,
  type CodexThreadResolution,
  type ThreadAffinityEntry,
  type TransientProbeGrant,
} from "./thread-affinity";
import type { CodexUpstreamOutcomeClass, CodexUpstreamOutcomeMeta } from "./cooldown-math";

/** What a request bound to a HELD account may actually do, and how its trial ends. */

/** Has a held binding waited longer than a transient failure can reasonably explain? */
export function isTransientHoldExpired(entry: ThreadAffinityEntry, now: number): boolean {
  return entry.transientHoldSince !== undefined
    && now - entry.transientHoldSince > CODEX_TRANSIENT_AFFINITY_HOLD_MS;
}

/** Where a request bound to a held account goes this turn. */
export function resolveTransientHoldDispatch(
  entry: ThreadAffinityEntry,
  detour: string | null,
  now: number,
): CodexThreadResolution {
  if (detour !== null && detour !== entry.accountId) {
    entry.transientDetourAccountId = detour;
    // Deliberately no promotion and no rebind: this is one request routing around a blip, not
    // the pool deciding where the conversation now lives.
    return { status: "selected", accountId: detour, affinity: { move: "detour", reason: "transient" } };
  }
  const dispatch = resolveHeldAccountDispatch({ boundAccountId: entry.accountId, now });
  if (dispatch.kind === "probe") {
    return {
      status: "selected",
      accountId: entry.accountId,
      affinity: { move: "held", reason: "transient" },
      // The credential generation travels with the lease so a settle can refuse an answer about
      // a credential this binding no longer has. See {@link TransientProbeGrant}.
      transientProbe: { lease: dispatch.lease, affinityGeneration: entry.generation },
    };
  }
  if (dispatch.kind === "withheld") {
    return {
      status: "withheld",
      accountId: dispatch.boundAccountId,
      retryAt: dispatch.retryAt,
      // The remembered sibling, when there is one. It is unusable right now -- that is why this
      // request is refused -- but it is what has been serving this thread, and a refusal that
      // dropped it would make the next resolve re-pick cold.
      ...(entry.transientDetourAccountId !== undefined
        ? { detourAccountId: entry.transientDetourAccountId }
        : {}),
      affinity: { move: "held", reason: "transient" },
    };
  }
  // Unreachable: no detour was handed in, so the resolver has none to hand back. Kept total
  // rather than cast away, because the cost of being wrong here is a send at a failing account.
  entry.transientDetourAccountId = dispatch.accountId;
  return { status: "selected", accountId: dispatch.accountId, affinity: { move: "detour", reason: "transient" } };
}

/** Does the credential a probe was granted against still exist at that generation? */
function transientProbeCredentialLive(accountId: string, generation: number): boolean {
  if (accountId === MAIN_CODEX_ACCOUNT_ID) return generation === 0;
  return isCodexAccountGenerationLive(accountId, generation);
}

/** Conclude the half-open recovery probe this request was holding. */
export function settleTransientProbeForOutcome(
  accountId: string,
  meta: Pick<CodexUpstreamOutcomeMeta, "transientProbe" | "now">,
  outcomeClass: CodexUpstreamOutcomeClass,
): void {
  const grant: TransientProbeGrant | undefined = meta.transientProbe;
  if (!grant) return;
  if (!transientProbeCredentialLive(accountId, grant.affinityGeneration)) {
    invalidateTransientProbe(accountId);
    return;
  }
  if (outcomeClass === "neutral" || outcomeClass === "caller" || outcomeClass === "unknown") {
    releaseTransientProbe(grant.lease);
    return;
  }
  settleTransientProbe(grant.lease, outcomeClass === "success" ? "recovered" : "failed", meta.now ?? Date.now());
}
