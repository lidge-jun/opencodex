import { mergeAnthropicIdentity } from "./anthropic-identity";
import { mergeOAuthOrganizationName, mergeOAuthPlan } from "./plan";
import type { OAuthCredentials } from "./types";

/** What a refresh returned, completed with the stored values it did not mention. */
export function mergeRefreshedCredential(fresh: OAuthCredentials, previous: OAuthCredentials): OAuthCredentials {
  const identity = mergeAnthropicIdentity(fresh, previous, { sameGrant: true });
  return {
    ...fresh,
    ...identity,
    plan: mergeOAuthPlan(fresh, previous),
    organizationName: mergeOAuthOrganizationName({ ...fresh, ...identity }, previous),
    // Shared: a refresh function returns "local-cli" only when the credential it hands back
    // still is the local CLI's (Devin re-reading the CLI file, Meta Muse echoing its durable
    // CLI key). Relabelling that "oauth" would stop the next forced refresh from re-reading it.
    source: fresh.source === "local-cli" ? "local-cli"
      : previous.source === "local-cli" ? "oauth" : fresh.source ?? previous.source ?? "oauth",
    ...(fresh.projectId === undefined && previous.projectId ? { projectId: previous.projectId } : {}),
    ...(fresh.apiBaseUrl === undefined && previous.apiBaseUrl ? { apiBaseUrl: previous.apiBaseUrl } : {}),
    ...(fresh.githubCopilotHost === undefined && previous.githubCopilotHost ? { githubCopilotHost: previous.githubCopilotHost } : {}),
    ...(fresh.email === undefined && previous.email ? { email: previous.email } : {}),
    ...(fresh.accountId === undefined && previous.accountId ? { accountId: previous.accountId } : {}),
    ...(fresh.kiro === undefined && previous.kiro ? { kiro: previous.kiro } : {}),
    ...(fresh.workbuddy === undefined && previous.workbuddy ? { workbuddy: previous.workbuddy } : {}),
    // An answer that is not complete yet names no account.
    ...(fresh.m365 === undefined && previous.m365 && (fresh.accountId ?? previous.accountId)?.toLowerCase() === previous.accountId?.toLowerCase() ? { m365: previous.m365 } : {}),
  };
}
