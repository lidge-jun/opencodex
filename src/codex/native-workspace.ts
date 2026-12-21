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

/** The account a token itself names: its trimmed top-level or namespaced chatgpt_account_id, never organizations[]. */
function explicitAccountId(token?: string): string | undefined {
  const payload = token ? decodeJwtPayload(token) : null;
  if (!payload) return undefined;
  const usable = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
  const ns = payload["https://api.openai.com/auth"];
  const nested = ns && typeof ns === "object" ? (ns as Record<string, unknown>).chatgpt_account_id : undefined;
  return usable(payload.chatgpt_account_id) ?? usable(nested);
}

/** A JWT whose payload is an object; opaque bearers carry no identity claims. */
function decodes(token?: string): boolean {
  const payload: unknown = token ? decodeJwtPayload(token) : undefined;
  return payload !== null && typeof payload === "object" && !Array.isArray(payload);
}

/** When only one token names a workspace, the other may add no evidence but must not name a different person. */
function identityContradicts(idToken: string, accessToken: string): boolean {
  const id = nativeUserIdClaims(idToken), access = nativeUserIdClaims(accessToken);
  if (id.conflict || access.conflict) return true;
  const differs = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.trim() !== b.trim();
  return differs(id.userId, access.userId)
    || differs(decodeJwtPayload(idToken)?.sub, decodeJwtPayload(accessToken)?.sub)
    || differs(extractEmail(idToken), extractEmail(undefined, accessToken));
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
  // Only an explicit chatgpt_account_id names a workspace; an organizations[] membership never does.
  const idNamed = explicitAccountId(id), accessNamed = explicitAccountId(access);
  // A token that does not itself name the workspace cannot lend a different user, subject or email to it.
  const contradicts = !!id && !!access && !(idNamed && accessNamed)
    && decodes(id) && decodes(access) && identityContradicts(id, access);
  const accessPlan = changed ? extractChatgptPlanType(undefined, access) : undefined;
  // Memberships in organizations[] are a legacy fallback, not proof of a new workspace.
  const rollover = changed && !conflict && !!id && !!access && envelope === accessAccount
    && inspectChatGptDomainClaim(id).kind === "valid" && inspectChatGptDomainClaim(access).kind === "valid"
    && !!accessPlan && sameNativeWorkspaceUser(id, access);
  // Explicit claims first, then the envelope Codex itself sends; an organization membership is only a last resort.
  const accountId = rollover ? accessAccount
    : idNamed ?? accessNamed ?? (envelope?.trim() || undefined) ?? idAccount ?? accessAccount;
  const consistent = !conflict && !contradicts && (!changed || rollover) && (!envelope || envelope.trim() === accountId);
  // Only a token that names the workspace may describe its plan or member email. When neither does,
  // a decodable access token is the current bearer's evidence and the retained ID token lends nothing;
  // beside an opaque bearer the ID token is the only identity evidence, as before.
  const evidence = idNamed && accessNamed ? { id, access }
    : idNamed || accessNamed ? { id: idNamed ? id : undefined, access: accessNamed ? access : undefined }
    : { id: decodes(access) ? undefined : id, access };
  return {
    accountId, consistent, rollover, idAccount, accessAccount, idNamed, accessNamed, evidence,
    get plan() { return rollover ? accessPlan : extractChatgptPlanType(evidence.id, evidence.access); },
  };
}
