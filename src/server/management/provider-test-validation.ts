import {
  captureModelsOAuthTarget,
  mayResolveModelsOAuth,
} from "../../oauth/model-discovery-auth";
import {
  buildVertexProviderModelsRequest,
  resolveVertexDiscoveryAuth,
  vertexDiscoveryDeadline,
  type VertexDiscoveryAuth,
} from "../../providers/google-vertex-model-discovery";
import { effectiveGoogleMode, providerCapabilityError } from "../../providers/registry";
import { resolveProviderModelDiscovery } from "../../providers/model-discovery";
import { hasOwnProvider, isValidProviderName } from "../../config";
import { jsonResponse } from "../auth-cors";
import type { OcxProviderConfig } from "../../types";
import type { OAuthAccessSnapshot } from "../../oauth";
import type { ManagementContext } from "./context";

export interface ProviderTestTarget {
  name: string;
  provider: OcxProviderConfig;
  authorizedTarget: string | undefined;
}

export interface ProviderTestAuth {
  target: ProviderTestTarget;
  antigravity: boolean;
  snapshot: OAuthAccessSnapshot | undefined;
  vertexDeadline: AbortSignal | undefined;
  vertexAuth: VertexDiscoveryAuth | undefined;
  apiKey: string | undefined;
  project: string | undefined;
}

export interface ProviderTestProbe extends ProviderTestAuth {
  method: "POST" | undefined;
  modelsUrl: string;
  headers: Record<string, string>;
  discovery: ReturnType<typeof resolveProviderModelDiscovery>;
}

export function validateProviderTestTarget(ctx: ManagementContext): ProviderTestTarget | Response {
  const { url, config } = ctx;
  const name = url.searchParams.get("name")?.trim();
  if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) {
    return jsonResponse({ error: "unknown provider" }, 404);
  }
  const provider = { ...config.providers[name]! };
  const unavailable = providerCapabilityError(name, provider);
  if (unavailable) return jsonResponse({ ok: false, error: unavailable.message, code: unavailable.code, latencyMs: 0 });
  const authorizedTarget = captureModelsOAuthTarget(name, provider);
  if (provider.disabled) return jsonResponse({ ok: false, error: "Provider is disabled", latencyMs: 0 });
  if (provider.authMode === "forward") {
    return jsonResponse({
      ok: true,
      latencyMs: 0,
      message: "Passthrough provider is configured (forwards your Codex login; no upstream /models).",
    });
  }
  return { name, provider, authorizedTarget };
}

export async function resolveProviderTestProbe(
  ctx: ManagementContext,
  target: ProviderTestTarget,
): Promise<ProviderTestAuth | Response> {
  const { req, config } = ctx;
  const { getModelsOAuthAccessSnapshot, resolveModelsAuthToken } = await import("../../oauth");
  const { name, provider } = target;
  const antigravity = effectiveGoogleMode(name, provider) === "cloud-code-assist";
  const snapshot = provider.authMode === "oauth" && mayResolveModelsOAuth(name, config.providers[name])
    ? await getModelsOAuthAccessSnapshot(name, provider).catch(() => undefined)
    : undefined;
  const vertexDeadline = effectiveGoogleMode(name, provider) === "vertex" ? vertexDiscoveryDeadline(req.signal) : undefined;
  let vertexAuth: VertexDiscoveryAuth | undefined;
  const apiKey = provider.authMode === "oauth"
    ? snapshot?.accessToken
    : vertexDeadline
      ? (vertexAuth = await resolveVertexDiscoveryAuth(provider, vertexDeadline))?.token
      : await resolveModelsAuthToken(name, provider);
  if ((provider.authMode === "oauth" || effectiveGoogleMode(name, provider) === "vertex") && !apiKey) {
    return jsonResponse({ ok: false, latencyMs: 0, error: "static catalog only — upstream not verified (not logged in)" });
  }
  const project = provider.project ?? snapshot?.projectId;
  return { target, antigravity, snapshot, vertexDeadline, vertexAuth, apiKey, project };
}

export async function prepareProviderTestProbe(auth: ProviderTestAuth): Promise<ProviderTestProbe> {
  const { buildModelsRequest } = await import("../../oauth");
  const { name, provider } = auth.target;
  const { method, url: modelsUrl, headers } = buildVertexProviderModelsRequest(name, provider, auth.apiKey)
    ?? buildModelsRequest(provider, auth.apiKey, name, { oauthApiBaseUrl: auth.snapshot?.apiBaseUrl, workbuddy: auth.snapshot?.workbuddy });
  return {
    ...auth,
    method,
    modelsUrl,
    headers,
    discovery: resolveProviderModelDiscovery(name, provider),
  };
}
