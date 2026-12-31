import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { matchLeaseKey } from "../lib/link-lease-keys";
import { explicitChatGptAccountId } from "../oauth/chatgpt";
import { apiKeyStatus } from "./api-key-budgets/policy";
import { formatErrorResponse } from "../bridge";
import { authorizationCredential } from "../lib/authorization-scheme";
import { noteTurnStateCaller } from "./turn-state-handles";
import type { OcxConfig } from "../types";
import { isApiAuthRequired, linkAdmissionOptions, type DataPlaneAdmissionOptions, type RequestPolicyView } from "./auth-cors-origin";

export function configuredApiAuthToken(_config?: unknown): string | undefined {
  const token = process.env.OPENCODEX_API_AUTH_TOKEN?.trim();
  return token || undefined;
}

export function configuredAdminAuthToken(): string | undefined {
  const token = process.env.OPENCODEX_ADMIN_AUTH_TOKEN?.trim();
  return token || undefined;
}

export function assertServerAuthConfig(config: OcxConfig): void {
  const hasConfiguredDataCredential = !!configuredApiAuthToken(config)
    || (config.apiKeys ?? []).some(entry => !!entry.key.trim());
  if (isApiAuthRequired(config) && !hasConfiguredDataCredential) {
    throw new Error(
      "A data-plane credential (OPENCODEX_API_AUTH_TOKEN or config.apiKeys) is required when binding opencodex to a non-loopback hostname",
    );
  }
}

function secretEquals(actual: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const enc = new TextEncoder();
  const actualBytes = enc.encode(actual);
  const expectedBytes = enc.encode(expected);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export type DataPlaneAdmissionSource = "loopback" | "dedicated" | "bearer" | "x-api-key";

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
    if (apiKeyStatus(k) !== "active") continue;
    if (secretEquals(actual, k.key)) {
      return { kind: "configured", keyId: k.id, source, contextPrincipalId: mintContextPrincipal("configured", k.id, actual) };
    }
    const pending = k.pendingRotation;
    if (pending && Date.parse(pending.expiresAt) > Date.now() && secretEquals(actual, pending.key)) {
      return { kind: "configured", keyId: k.id, source, contextPrincipalId: mintContextPrincipal("configured", k.id, pending.key) };
    }
  }

  if (options.linkIngress && options.linkLeases) {
    const keyId = matchLeaseKey(actual, options.linkLeases);
    if (keyId !== null) return { kind: "configured", keyId, source, contextPrincipalId: mintContextPrincipal("configured", keyId, actual) };
  }
  return null;
}

export function contextPrincipalIdOf(admission: DataPlaneAdmission | undefined): string | undefined {
  return admission && "contextPrincipalId" in admission ? admission.contextPrincipalId : undefined;
}

export function isAdmissionCurrent(admission: DataPlaneAdmission | undefined, config: Pick<OcxConfig, "apiKeys">): boolean {
  if (admission?.kind !== "configured") return true;
  return isContextPrincipalCurrent(admission.contextPrincipalId, config);
}

export function isContextPrincipalCurrent(principal: string | undefined, config: Pick<OcxConfig, "apiKeys">): boolean {
  if (!principal) return false;
  const environment = configuredApiAuthToken(config);
  if (environment && mintContextPrincipal("environment", "", environment) === principal) return true;
  const matches = (keyId: string, secret: string): boolean => {
    if (!secret || mintContextPrincipal("configured", keyId, secret) !== principal) return false;

    return contextPrincipalIdOf(resolveDataPlaneAdmissionSecret(secret, config) ?? undefined) === principal;
  };
  for (const key of config.apiKeys ?? []) {
    if (matches(key.id, key.key)) return true;
    const pending = key.pendingRotation;
    if (pending && Date.parse(pending.expiresAt) > Date.now() && matches(key.id, pending.key)) return true;
  }
  return false;
}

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

  if (principal && principal !== forwardedPrincipal) return Object.freeze({ clientPrincipalId: principal });
  return undefined;
}

export function resolveDurableReplayPrincipal(
  req: Request,
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
  signingKey: Uint8Array,
): string | undefined {
  if (!admission || signingKey.length !== 32) return undefined;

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

export function isDataPlaneAdmissionSecret(token: string, config: OcxConfig): boolean {
  return resolveDataPlaneAdmissionSecret(token, config) !== null;
}

export function isConfiguredDataPlaneSecret(token: string, config: Pick<OcxConfig, "apiKeys">): boolean {
  const actual = token.trim();
  if (!actual) return false;
  if (secretEquals(actual, configuredApiAuthToken(config))) return true;
  return (config.apiKeys ?? []).some(k => secretEquals(actual, k.key) || secretEquals(actual, k.pendingRotation?.key));
}

export function admissionLogFields(admission: DataPlaneAdmission): {
  admissionKind: DataPlaneAdmission["kind"];
  apiKeyId?: string;
} {
  return admission.kind === "configured"
    ? { admissionKind: "configured", apiKeyId: admission.keyId }
    : { admissionKind: admission.kind };
}

export function admissionFields(admission: DataPlaneAdmission): ReturnType<typeof admissionLogFields> {
  noteTurnStateCaller(admission);
  return admissionLogFields(admission);
}

export type ApiAuthDisposition = "required" | "accepted" | "rejected";

export interface ApiAuthMatrixRow {
  endpoint: string;
  bearer: ApiAuthDisposition;
  dedicated: ApiAuthDisposition;
  xApiKey: ApiAuthDisposition;
}

export const AUTH_MATRIX: readonly ApiAuthMatrixRow[] = [
  { endpoint: "/v1/audio/transcriptions", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/live", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/realtime/calls", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },

  { endpoint: "/v1/responses", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/chat/completions", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/embeddings", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
  { endpoint: "/v1/messages", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/models", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },

  { endpoint: "/v1/catalog", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },

  { endpoint: "/v1/hub-state", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },

  { endpoint: "/v1/usage", bearer: "rejected", dedicated: "accepted", xApiKey: "rejected" },

  { endpoint: "/v1/upstream-account", bearer: "rejected", dedicated: "accepted", xApiKey: "rejected" },

  { endpoint: "/v1/usage/windows", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },

  { endpoint: "/v1/key/info", bearer: "accepted", dedicated: "accepted", xApiKey: "rejected" },
];

export function isManagementAdmissionSecret(token: string): boolean {
  const actual = token.trim();
  return !!actual && secretEquals(actual, configuredAdminAuthToken());
}

export function isProxyAdmissionSecret(token: string, config: OcxConfig): boolean {
  const actual = token.trim();
  if (!actual) return false;
  if (/^ocx_(?:data|admin|session)_/.test(actual) || /^ocx_[0-9a-f]{40}$/.test(actual)) return true;
  return isConfiguredDataPlaneSecret(actual, config) || isManagementAdmissionSecret(actual);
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

export function hasForwardableCodexBearer(headers: Headers, config: OcxConfig): boolean {
  const bearer = authorizationCredential(headers);
  const accountId = headers.get("chatgpt-account-id")?.trim()
    || (bearer ? explicitChatGptAccountId(bearer) : undefined);
  return !!bearer && !!accountId && !isProxyAdmissionSecret(bearer, config);
}

export function resolveApiAuth(req: Request, config: RequestPolicyView): DataPlaneAdmission | null {

  if (!isApiAuthRequired(config)) return { kind: "loopback", source: "loopback" };
  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  if (dedicated) return resolveDataPlaneAdmissionSecret(dedicated, config, "dedicated", linkAdmissionOptions(config));
  const bearer = authorizationCredential(req.headers);
  if (bearer) return resolveDataPlaneAdmissionSecret(bearer, config, "bearer", linkAdmissionOptions(config));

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

export function resolveResponsesApiAuth(req: Request, config: RequestPolicyView): DataPlaneAdmission | null {
  if (!isApiAuthRequired(config)) return { kind: "loopback", source: "loopback" };

  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  if (dedicated) return resolveDataPlaneAdmissionSecret(dedicated, config, "dedicated", linkAdmissionOptions(config));

  const bearer = authorizationCredential(req.headers);
  if (bearer) return resolveDataPlaneAdmissionSecret(bearer, config, "bearer", linkAdmissionOptions(config));

  return null;
}

export function requireResponsesApiAuth(req: Request, config: RequestPolicyView): Response | null {
  if (resolveResponsesApiAuth(req, config)) return null;
  return formatErrorResponse(401, "authentication_error", "opencodex API key required");
}

const FORBIDDEN_PROVIDER_RUNTIME_FIELDS = [
  "virtualModels", "codexAuthContext", "selectedForwardHeaders",
  "sidecarOutcomeRecorder", "_codexAccountOverride", "_codexAccountRequired",
  "_apiKeyAttempt", "supportsCodexDaybreakModelSelection",
] as const;
