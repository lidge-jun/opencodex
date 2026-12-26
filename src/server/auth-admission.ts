/**
 * Data-plane and management admission secrets.
 *
 * CORS and origin checks stay in auth-cors.ts, which re-exports these.
 */
import { createHmac, randomBytes } from "node:crypto";
import { matchLeaseKey } from "../lib/link-lease-keys";
import { extractAccountId } from "../oauth/chatgpt";
import { noteTurnStateCaller } from "./turn-state-handles";
import { isApiAuthRequired } from "./auth-cors-loopback";
import { timingSafeEqual } from "node:crypto";
import { formatErrorResponse } from "../bridge";
import type { OcxConfig } from "../types";
import { authorizationCredential } from "../lib/authorization-scheme";
import {
  configuredAdminAuthToken,
  configuredApiAuthToken,
  linkAdmissionOptions,
  type DataPlaneAdmissionOptions,
  type RequestPolicyView,
} from "./auth-cors";

function secretEquals(actual: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const enc = new TextEncoder();
  const actualBytes = enc.encode(actual);
  const expectedBytes = enc.encode(expected);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

/**
 * Which admission a data-plane request used.
 *
 * `configured` carries the matched key's id so a request can be attributed to
 * the key that opened it. The other two exist so an unattributed request is a
 * stated fact rather than a missing field: neither has a configured entry to
 * point at, and a sentinel string in the id would collide with a hand-edited
 * entry that happens to be named `loopback`.
 */
/**
 * HOW an admission credential was presented.
 *
 * The credential IDENTITY (which key matched) and its PRESENTATION (which header carried it)
 * are different facts, and #1686 needs both: a proxy secret arriving as a bearer on the
 * Responses transport is admissible, but only if the upstream credential is then guaranteed to
 * be substituted. Collapsing the two is what made that flow unexpressible.
 */
export type DataPlaneAdmissionSource = "loopback" | "dedicated" | "bearer" | "x-api-key";

/**
 * Process-local, salted identity of the admission secret that was actually matched.
 *
 * Context-relay ownership is partitioned by this value, so two operators holding different
 * keys cannot reach each other's sessions even when both resolve to the same upstream
 * workspace. `source` is deliberately excluded: the same key arriving as a bearer or in the
 * dedicated header is one principal. Rotating or replacing a secret mints a new principal and
 * drops continuity, which is the safe direction — a reused key id or a replaced environment
 * secret must not inherit the previous holder's sessions. Loopback admission carries no caller
 * identity and mints nothing, so the relay refuses it rather than treating every local process
 * as one user.
 */
const CONTEXT_PRINCIPAL_SALT = randomBytes(32);

function mintContextPrincipal(kind: string, keyId: string, credential: string): string {
  return createHmac("sha256", CONTEXT_PRINCIPAL_SALT)
    .update(kind).update("\0").update(keyId).update("\0").update(credential)
    .digest("hex");
}

export type DataPlaneAdmission = (
  | { kind: "configured"; keyId: string; source: DataPlaneAdmissionSource; contextPrincipalId?: string }
  | { kind: "environment"; source: DataPlaneAdmissionSource; contextPrincipalId?: string }
  | { kind: "loopback"; source: "loopback" }
) & { readonly callerPolicy?: import("../types/admission-policy").CapturedAdmissionPolicy };

/**
 * Which admission secret `token` is, or null when it is none of them.
 *
 * Identical comparisons in an identical order to the boolean form this replaces —
 * `secretEquals` still length-guards before `timingSafeEqual`. The only
 * difference is that the matched entry's id survives the loop instead of being
 * discarded, which is what makes per-key attribution possible without touching
 * the admission decision itself.
 */
export function resolveDataPlaneAdmissionSecret(
  token: string,
  config: Pick<OcxConfig, "apiKeys">,
  source: DataPlaneAdmissionSource = "dedicated",
  options: DataPlaneAdmissionOptions = {},
): DataPlaneAdmission | null {
  const actual = token.trim();
  if (!actual) return null;
  if (!options.linkIngress && secretEquals(actual, configuredApiAuthToken(config))) {
    return { kind: "environment", source, contextPrincipalId: mintContextPrincipal("environment", "", actual) };
  }
  for (const k of config.apiKeys ?? []) {
    if (options.linkIngress && !options.linkIngress.has(k.id)) continue;
    if (secretEquals(actual, k.key)) {
      return { kind: "configured", keyId: k.id, source, contextPrincipalId: mintContextPrincipal("configured", k.id, actual) };
    }
    const pending = k.pendingRotation;
    if (pending && Date.parse(pending.expiresAt) > Date.now() && secretEquals(actual, pending.key)) {
      return { kind: "configured", keyId: k.id, source, contextPrincipalId: mintContextPrincipal("configured", k.id, pending.key) };
    }
  }
  // An ephemeral lease key (link.ephemeral/1) is no config key: the Home holds only its fingerprint, and only the link
  // ingress admits it. Every other ingress, a key listing and a client's injected key never see it.
  if (options.linkIngress && options.linkLeases) {
    const keyId = matchLeaseKey(actual, options.linkLeases);
    if (keyId !== null) return { kind: "configured", keyId, source, contextPrincipalId: mintContextPrincipal("configured", keyId, actual) };
  }
  return null;
}

export function canonicalHubManagementOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/"
      || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** The principal an authenticated admission belongs to, or undefined for loopback. */
export function contextPrincipalIdOf(admission: DataPlaneAdmission | undefined): string | undefined {
  return admission && "contextPrincipalId" in admission ? admission.contextPrincipalId : undefined;
}

/**
 * Recheck a content-free loopback identity after its local-only header was discarded.
 * This only revokes retained replay identity; it never grants data-plane admission.
 */
export function isContextPrincipalCurrent(principal: string | undefined, config: Pick<OcxConfig, "apiKeys">): boolean {
  if (!principal) return false;
  const environment = configuredApiAuthToken(config);
  if (environment && mintContextPrincipal("environment", "", environment) === principal) return true;
  const matches = (keyId: string, secret: string): boolean => {
    if (!secret || mintContextPrincipal("configured", keyId, secret) !== principal) return false;
    // Preserve the resolver's precedence if an environment token or another key
    // now shadows this entry. The same key id with a replacement secret is not this owner.
    return contextPrincipalIdOf(resolveDataPlaneAdmissionSecret(secret, config) ?? undefined) === principal;
  };
  for (const key of config.apiKeys ?? []) {
    if (matches(key.id, key.key)) return true;
    const pending = key.pendingRotation;
    if (pending && Date.parse(pending.expiresAt) > Date.now() && matches(key.id, pending.key)) return true;
  }
  return false;
}

/**
 * The caller principal for a context-relay request, which is a stricter question than admission.
 *
 * The default bind is loopback, where admission deliberately never reads a token, so an admitted
 * request carries no caller identity. History ownership needs one, so the relay asks separately:
 * a caller that presents a real opencodex API key gets that key’s principal even on loopback,
 * and a caller that presents none gets nothing and is refused. This adds identity where the caller
 * volunteered it; it does not admit anyone who was not already admitted, and it does not change
 * which credential goes upstream.
 */
export function resolveContextPrincipal(req: Request, config: OcxConfig, admission: DataPlaneAdmission | undefined): string | undefined {
  const named = contextPrincipalIdOf(admission);
  if (named) return named;
  if (admission?.kind !== "loopback") return undefined;
  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  const bearer = authorizationCredential(req.headers);
  const apiKey = req.headers.get("x-api-key")?.trim();
  for (const [token, source] of [[dedicated, "dedicated"], [bearer, "bearer"], [apiKey, "x-api-key"]] as const) {
    if (!token) continue;
    const resolved = resolveDataPlaneAdmissionSecret(token, config, source);
    const principal = contextPrincipalIdOf(resolved ?? undefined);
    if (principal) return principal;
  }
  return undefined;
}

/** Preserve only loopback replay identity removed by the forwarding-header filter. */
export function resolveFilteredReplayPrincipal(
  req: Request,
  config: OcxConfig,
  admission: DataPlaneAdmission,
  forwardHeaders: Headers,
): Readonly<{ clientPrincipalId: string }> | undefined {
  if (admission.kind !== "loopback"
    || !(req.headers.has("x-opencodex-api-key") || req.headers.has("x-api-key"))) return undefined;
  const principal = resolveContextPrincipal(req, config, admission);
  const forwardedPrincipal = resolveContextPrincipal(new Request(req.url, { headers: forwardHeaders }), config, admission);
  // A surviving bearer keeps its existing per-frame resolution and key-rotation semantics.
  if (principal && principal !== forwardedPrincipal) return Object.freeze({ clientPrincipalId: principal });
  return undefined;
}

/** Stable structural replay identity. This does not replace process-local opaque-state ownership. */
export function resolveDurableReplayPrincipal(
  req: Request,
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
  signingKey: Uint8Array,
): string | undefined {
  if (!admission || signingKey.length !== 32) return undefined;
  // The managed client sends this dedicated local credential; a thread id, User-Agent,
  // loopback address or upstream bearer never establishes structural replay ownership.
  const token = req.headers.get("x-opencodex-api-key")?.trim();
  if (!token) return undefined;
  const resolved = resolveDataPlaneAdmissionSecret(token, config, "dedicated");
  if (!resolved) return undefined;
  if (admission.kind !== "loopback" && (admission.kind !== resolved.kind
    || (admission.kind === "configured" && (resolved.kind !== "configured" || admission.keyId !== resolved.keyId)))) return undefined;
  return createHmac("sha256", signingKey)
    .update("opencodex.structural-replay-principal.v1\0")
    .update(JSON.stringify([resolved.kind, resolved.kind === "configured" ? resolved.keyId : "", token]))
    .digest("hex");
}

/** Whether `token` is a data-plane admission secret. */
export function isDataPlaneAdmissionSecret(token: string, config: OcxConfig): boolean {
  return resolveDataPlaneAdmissionSecret(token, config) !== null;
}

/**
 * Split an admission into the fields a log row records.
 *
 * `apiKeyId` is set only for a configured key. The other two kinds have no
 * configured entry to name, and folding them into the id as sentinel strings
 * would collide with a hand-edited entry that happens to be called `loopback` —
 * ids are only validated as non-empty strings.
 *
 * Every admitted data-plane path builds its log context here, so this is also where the request's
 * caller is recorded for turn-state handle binding (src/server/turn-state-handles.ts).
 */
export function admissionFields(admission: DataPlaneAdmission): {
  admissionKind: DataPlaneAdmission["kind"];
  apiKeyId?: string;
} {
  noteTurnStateCaller(admission);
  return admission.kind === "configured"
    ? { admissionKind: "configured", apiKeyId: admission.keyId }
    : { admissionKind: admission.kind };
}

export type ApiAuthDisposition = "required" | "accepted" | "rejected";

export interface ApiAuthMatrixRow {
  endpoint: string;
  bearer: ApiAuthDisposition;
  dedicated: ApiAuthDisposition;
  xApiKey: ApiAuthDisposition;
}

/**
 * Which headers each data-plane endpoint actually accepts, shipped to the GUI so
 * it stops describing the rule from memory. The dashboard has been telling users
 * that Chat Completions takes `Authorization: Bearer`, which this file has never
 * allowed — that route uses the dedicated-header-only wrapper because
 * `Authorization` there may belong to Codex Direct passthrough.
 *
 * It lives next to the wrappers it describes, and a test drives real requests
 * against every cell rather than reading the table back to itself.
 */
export const AUTH_MATRIX: readonly ApiAuthMatrixRow[] = [
  { endpoint: "/v1/audio/transcriptions", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/live", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/realtime/calls", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  // #1686: a bearer that is one of OUR admission secrets is now accepted here. It is safe
  // because materializeCodexUpstreamAuth substitutes the stored main credential rather than
  // forwarding it; a bearer that is NOT our secret stays unadmitted and remains Codex Direct
  // passthrough, so the two bearer domains still never mix. `x-api-key` is still rejected.
  { endpoint: "/v1/responses", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/chat/completions", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/embeddings", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/messages", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/models", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  // #809: least-privilege catalog read for remote Codex clients. Same admission set as
  // /v1/models and for the same reason — it forwards no caller credential upstream — so a
  // remote client no longer needs an admin token just to read the model catalog.
  { endpoint: "/v1/catalog", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  // #4236: the hub-state read a connected client uses instead of reporting its own empty
  // credential store. Same admission set and the same justification as the two rows above —
  // it forwards no caller credential upstream and its body is booleans plus model ids — and it
  // 404s on any host whose runtimeRole is not "hub", so no standalone install gains a surface.
  { endpoint: "/v1/hub-state", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  // Usage additionally requires a configured key identity; unscoped environment keys are refused.
  { endpoint: "/v1/usage", bearer: "rejected", dedicated: "accepted", xApiKey: "rejected" },
  // #9414: the caller's own upstream Codex account key; the same configured-key-only admission as usage.
  { endpoint: "/v1/upstream-account", bearer: "rejected", dedicated: "accepted", xApiKey: "rejected" },
  // Usage windows require a configured, single-provider key with full model scope.
  { endpoint: "/v1/usage/windows", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
];

/** Whether `token` is the environment-provided management secret. */
export function isManagementAdmissionSecret(token: string): boolean {
  const actual = token.trim();
  return !!actual && secretEquals(actual, configuredAdminAuthToken());
}

/** Whether `token` is one of the proxy's own admission secrets and must never reach an upstream. */
export function isProxyAdmissionSecret(token: string, config: OcxConfig): boolean {
  const actual = token.trim();
  if (!actual) return false;
  if (/^ocx_(?:data|admin|session)_/.test(actual) || /^ocx_[0-9a-f]{40}$/.test(actual)) return true;
  return isDataPlaneAdmissionSecret(actual, config) || isManagementAdmissionSecret(actual);
}

export class ForwardAdmissionCredentialError extends Error {
  constructor() {
    super("OpenCodex admission credentials cannot be forwarded upstream");
    this.name = "ForwardAdmissionCredentialError";
  }
}

export function validateForwardAdmissionCredential(headers: Headers, config: OcxConfig): void {
  const bearer = authorizationCredential(headers);
  if (bearer && isProxyAdmissionSecret(bearer, config)) throw new ForwardAdmissionCredentialError();
}

/** Whether Authorization carries a caller-owned native Codex credential safe to forward. */
export function hasForwardableCodexBearer(headers: Headers, config: OcxConfig): boolean {
  const bearer = authorizationCredential(headers);
  const accountId = headers.get("chatgpt-account-id")?.trim()
    || (bearer ? extractAccountId(undefined, bearer) : undefined);
  return !!bearer && !!accountId && !isProxyAdmissionSecret(bearer, config);
}

/**
 * Resolving form of `hasValidApiAuth`: identical header precedence, identical
 * decision, but it names the admission instead of collapsing it to a boolean.
 */
export function resolveApiAuth(req: Request, config: RequestPolicyView): DataPlaneAdmission | null {
  // A loopback bind never reads a token at all, so there is no key to name.
  if (!isApiAuthRequired(config)) return { kind: "loopback", source: "loopback" };
  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  if (dedicated) return resolveDataPlaneAdmissionSecret(dedicated, config, "dedicated", linkAdmissionOptions(config));
  const bearer = authorizationCredential(req.headers);
  if (bearer) return resolveDataPlaneAdmissionSecret(bearer, config, "bearer", linkAdmissionOptions(config));
  // Anthropic-SDK clients (Claude Code with ANTHROPIC_API_KEY) authenticate via x-api-key.
  const apiKey = req.headers.get("x-api-key")?.trim();
  if (apiKey) return resolveDataPlaneAdmissionSecret(apiKey, config, "x-api-key", linkAdmissionOptions(config));
  return null;
}

export function hasValidApiAuth(req: Request, config: RequestPolicyView): boolean {
  return resolveApiAuth(req, config) !== null;
}

export function requireApiAuth(req: Request, config: RequestPolicyView, _kind: "data-plane"): Response | null {
  if (hasValidApiAuth(req, config)) return null;
  return formatErrorResponse(401, "authentication_error", "opencodex API key required");
}

/**
 * Admission for OpenAI Responses transports whose Authorization header belongs to
 * Codex Direct. Remote binds must use the dedicated proxy header so the two bearer
 * domains can never be confused.
 */
export function resolveResponsesApiAuth(req: Request, config: RequestPolicyView): DataPlaneAdmission | null {
  if (!isApiAuthRequired(config)) return { kind: "loopback", source: "loopback" };
  // The dedicated header still WINS, because it is unambiguous.
  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  if (dedicated) return resolveDataPlaneAdmissionSecret(dedicated, config, "dedicated", linkAdmissionOptions(config));
  // #1686: a bearer may also be one of OUR admission secrets. Rejecting it outright meant a
  // Codex client configured with `env_key` could not reach Direct at all. Admitting it is only
  // safe because the upstream credential is then SUBSTITUTED rather than forwarded -- see
  // materializeCodexUpstreamAuth. A bearer that is NOT our secret stays unadmitted here and
  // remains Codex Direct passthrough, so the two bearer domains still never mix.
  const bearer = authorizationCredential(req.headers);
  if (bearer) return resolveDataPlaneAdmissionSecret(bearer, config, "bearer", linkAdmissionOptions(config));
  // `x-api-key` is deliberately NOT accepted on this transport.
  return null;
}



export function requireResponsesApiAuth(req: Request, config: RequestPolicyView): Response | null {
  if (resolveResponsesApiAuth(req, config)) return null;
  return formatErrorResponse(401, "authentication_error", "opencodex API key required");
}
