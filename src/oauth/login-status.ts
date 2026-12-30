import { projectEmail } from "../lib/privacy";
import { anthropicSubscriptionLabel } from "../providers/anthropic-subscription";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { colabPlanLabels } from "./colab-plans";
import { latestLoginFlowKey, loginFlowProvider, loginState, type LoginCodeError, type OAuthLoginHint } from "./login-flow-state";
import { normalizeOAuthPlan, oauthOrganizationNameSummary } from "./plan";
import { listOAuthProviders } from "./provider-table";
import { accountNeedsReauthForStatus, getAccountSet, getCredential } from "./store";
import type { OAuthCredentials } from "./types";

export interface OAuthAccountSummary {
  id: string;
  alias?: string;
  email?: string;
  active: boolean;
  needsReauth?: boolean;
  needsReauthReason?: "verify_account"; needsReauthCause?: "tos_violation";
  expiresAt?: number;
  // Subscription tier, mirroring the field the OpenAI/Codex provider reports, so a consumer
  // weighting a multi-account pool by seat size needs no per-provider branching.
  plan: string | null;
  /** Anthropic display-only subscription name; absent when no tier was observed. */
  planLabel?: string;
  /** Anthropic display-only organization name of the grant; absent when none was observed. */
  organizationName?: string;
}

// Callers resolve masking at their config boundary. Keep this lookup token-safe and masked by default (#3859).
export function getLoginStatus(provider: string, maskEmails = true, flowId?: string): { loggedIn: boolean; email?: string; source?: OAuthCredentials["source"]; error?: string; errorCode?: LoginCodeError; done: boolean; status: "idle" | "pending" | "complete" | "error"; mode?: "callback" | "code"; flowId?: string; expiresAt?: number; hint?: OAuthLoginHint; activeAccountId?: string; accounts?: OAuthAccountSummary[] } {
  const cred = getCredential(provider);
  // `flowId` reads one of several concurrent flows; without it, the provider's newest flow.
  const flowKey = flowId ?? latestLoginFlowKey(provider);
  // An explicit flow id from another provider must not leak that flow's lifecycle or hint.
  const st = flowKey === undefined || loginFlowProvider(flowKey) !== provider ? undefined : loginState.get(flowKey);
  const set = getAccountSet(provider);
  const tier = provider === GOOGLE_COLAB_PROVIDER_ID && set?.accounts.length ? colabPlanLabels() : undefined;
  const accounts: OAuthAccountSummary[] | undefined = set?.accounts.map(a => ({
    id: a.id,
    ...(a.alias ? { alias: a.alias } : {}),
    email: projectEmail(a.credential.email, maskEmails) ?? undefined,
    active: a.id === set.activeAccountId,
    ...(accountNeedsReauthForStatus(provider, a) ? { needsReauth: true } : {}),
    ...(a.needsReauth && a.needsReauthReason === "verify_account" ? { needsReauthReason: a.needsReauthReason, ...(a.needsReauthCause === "tos_violation" ? { needsReauthCause: a.needsReauthCause } : {}) } : {}),
    expiresAt: a.credential.expires,
    // Explicitly null rather than omitted when upstream tier metadata is unknown.
    plan: tier?.(a) ?? normalizeOAuthPlan(a.credential.plan) ?? null,
    ...((provider === "anthropic" || provider === "anthropic2") && anthropicSubscriptionLabel(a.credential.plan)
      ? { planLabel: anthropicSubscriptionLabel(a.credential.plan) } : {}),
    ...((provider === "anthropic" || provider === "anthropic2") ? oauthOrganizationNameSummary(a.credential) : {}),
  }));

  // Expired access tokens can still count as logged in with a usable refresh token.
  // Refresh-attention and local-import expiry checks stay in accountNeedsReauthForStatus.
  const activeAccount = set?.accounts.find(a => a.id === set.activeAccountId);
  const activeNeedsReauth = activeAccount && accountNeedsReauthForStatus(provider, activeAccount);
  return {
    loggedIn: !!cred && !activeNeedsReauth,
    email: projectEmail(cred?.email, maskEmails) ?? undefined,
    source: cred?.source,
    error: st?.error,
    ...(st?.errorCode ? { errorCode: st.errorCode } : {}),
    done: st?.done ?? false,
    // The flow's own lifecycle, which `done` alone cannot express: a finished flow that failed
    // and one that succeeded both report done:true. Callers poll this.
    status: !st ? "idle" : !st.done ? "pending" : st.error ? "error" : "complete",
    ...(st?.mode ? { mode: st.mode } : {}),
    ...(st?.flowId ? { flowId: st.flowId } : {}),
    ...(st?.expiresAt !== undefined ? { expiresAt: st.expiresAt } : {}),
    ...(st?.hint && !st.done ? { hint: { url: st.hint.url, instructions: st.hint.instructions, deviceCode: st.hint.deviceCode } } : {}),
    ...(set ? { activeAccountId: set.activeAccountId, accounts } : {}),
  };
}

/** The account in use as messages name it. The email follows `maskEmails` like everywhere else. */
export function oauthAccountInUse(provider: string, maskEmails: boolean): string | undefined {
  const account = getLoginStatus(provider, maskEmails).accounts?.find(row => row.active);
  return account?.alias ?? account?.email ?? account?.id;
}

/**
 * Token-safe per-provider login state for the CLI `ocx status` logins section. Never tokens; the
 * email follows the operator's `privacy.maskEmails` policy, masked by default (#3859).
 */
export function oauthLoginSummary(maskEmails = true): Array<{ provider: string; loggedIn: boolean; email?: string }> {
  return listOAuthProviders().map(provider => {
    const status = getLoginStatus(provider, maskEmails);
    return { provider, loggedIn: status.loggedIn, ...(status.email ? { email: status.email } : {}) };
  });
}
