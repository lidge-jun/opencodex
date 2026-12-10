import { decodeJwtPayload, extractAccountIdClaims, extractEmail, inspectChatGptDomainClaim } from "../oauth/chatgpt";
import { nativeUserIdClaims } from "./native-user-claims";
import { extractChatgptPlanType } from "./plan";

/** A workspace rollover may retain an older ID token, but never a different user or subject. */
export function sameNativeWorkspaceUser(idToken: string, accessToken: string): boolean {
  const id = nativeUserIdClaims(idToken), access = nativeUserIdClaims(accessToken);
  const idSubject = decodeJwtPayload(idToken)?.sub, accessSubject = decodeJwtPayload(accessToken)?.sub;
  const idEmail = extractEmail(idToken), accessEmail = extractEmail(undefined, accessToken);
  return !id.conflict && !access.conflict && Boolean(id.userId?.trim()) && id.userId === access.userId
    && typeof idSubject === "string" && idSubject.trim().length > 0 && idSubject === accessSubject
    && Boolean(idEmail) && idEmail === accessEmail;
}

/** Resolve one locally owned native envelope. Opaque bearers retain their existing envelope fallback.
 * Credential reads retain ID-first compatibility on disagreement. Policy writers and admission
 * require the consistent account as well as their own ownership, freshness and member checks.
 */
export function resolveNativeWorkspace(tokens: { id_token?: unknown; access_token?: unknown; account_id?: unknown }) {
  const id = typeof tokens.id_token === "string" ? tokens.id_token : undefined;
  const access = typeof tokens.access_token === "string" ? tokens.access_token : undefined;
  const envelope = typeof tokens.account_id === "string" ? tokens.account_id : undefined;
  const idClaim = extractAccountIdClaims(id);
  const accessClaim = extractAccountIdClaims(access);
  const idAccount = idClaim.accountId;
  const accessAccount = accessClaim.accountId;
  const conflict = idClaim.conflict || accessClaim.conflict;
  const changed = Boolean(idAccount && accessAccount && idAccount !== accessAccount);
  const accessPlan = changed ? extractChatgptPlanType(undefined, access) : undefined;
  // Memberships in organizations[] are a legacy fallback, not proof of a new workspace.
  const rollover = changed && !conflict && !!id && !!access && envelope === accessAccount
    && inspectChatGptDomainClaim(id).kind === "valid" && inspectChatGptDomainClaim(access).kind === "valid"
    && !!accessPlan && sameNativeWorkspaceUser(id, access);
  const accountId = rollover ? accessAccount : idAccount ?? accessAccount ?? (envelope?.trim() || undefined);
  const consistent = !conflict && (!changed || rollover) && (!envelope || envelope.trim() === accountId);
  return {
    accountId, consistent, rollover, idAccount, accessAccount,
    get plan() { return rollover ? accessPlan : extractChatgptPlanType(id, access); },
  };
}
