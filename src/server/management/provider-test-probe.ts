import { probeJevDecisionProvider } from "../../combos/jev";
import { fetchCursorUsableModels } from "../../adapters/cursor/live-models";
import { fetchDevinUsableModels } from "../../adapters/devin/live-models";
import { resolveDevinApiBaseUrl } from "../../oauth/devin/api-base";
import { mayResolveModelsOAuth, modelsOAuthTargetMatches } from "../../oauth/model-discovery-auth";
import { parseAntigravityAvailableModels } from "../../providers/antigravity-models";
import { ProviderOutboundPolicyError, providerOutboundGet, providerOutboundPost, providerRedirectError } from "../../lib/provider-outbound";
import { invalidModelDiscoveryHint } from "../../providers/model-discovery-diagnostic";
import {
  extractModelEnvelopeRows,
  extractProviderModelItems,
  isRegistryModelDiscoveryUrl,
  readBoundedDiscoveryJson,
} from "../../providers/model-discovery";
import {
  collectVertexPublisherModelPages,
  countDiscoveryResponseBytes,
  extractGoogleNativeModelItems,
  vertexDiscoveryAuthIsCurrent,
} from "../../providers/google-vertex-model-discovery";
import { isXaiGrokOAuth, readXaiLegacyPrivacyError, XAI_LEGACY_PRIVACY_MESSAGE } from "../../providers/xai-privacy-mode";
import { getProviderRegistryEntry, providerMatchesRegistryTransport } from "../../providers/registry";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import {
  prepareProviderTestProbe,
  resolveProviderTestProbe,
  validateProviderTestTarget,
  type ProviderTestAuth,
  type ProviderTestProbe,
  type ProviderTestTarget,
} from "./provider-test-validation";

async function handleProviderTestSpecialCase(
  ctx: ManagementContext,
  target: ProviderTestTarget,
): Promise<Response | null> {
  const { req, config, convergeCodexCatalog } = ctx;
  const { name, provider } = target;
  if (provider.adapter === "jev-decision") {
    if (name === "jev" && !providerMatchesRegistryTransport(name, provider)) {
      return jsonResponse({ applicable: false, reason: "retargeted_decision_service", latencyMs: 0 });
    }
    return jsonResponse(await probeJevDecisionProvider(config, name, { signal: req.signal }));
  }
  if (provider.adapter === "codex-app-server") {
    const {
      resolveCodexAppServerBinary,
      readCodexAppServerExecutable,
      getSelectedCodexAppServerProfile,
      listCodexAppServerProfiles,
      CODEX_APP_SERVER_INSTALL_HINT,
    } = await import("../../adapters/codex-app-server/index");
    const binary = resolveCodexAppServerBinary();
    const executable = binary ? readCodexAppServerExecutable(binary) : undefined;
    if (!executable) return jsonResponse({ ok: false, latencyMs: 0, error: CODEX_APP_SERVER_INSTALL_HINT });
    const selected = getSelectedCodexAppServerProfile();
    const profiles = listCodexAppServerProfiles();
    if (!selected) {
      return jsonResponse({ ok: false, latencyMs: 0, error: "Select a named isolated Codex (App Server) profile before sending turns.", profiles: profiles.length });
    }
    return jsonResponse({ ok: true, latencyMs: 0, selectedProfile: selected, profiles: profiles.length });
  }
  if (provider.adapter === "grok-acp") {
    const { resolveGrokBinary, readGrokExecutable, grokProfileStore, GROK_ACP_INSTALL_HINT } = await import("../../adapters/grok-acp/index");
    const binary = resolveGrokBinary();
    const executable = binary ? readGrokExecutable(binary) : undefined;
    if (!executable) return jsonResponse({ ok: false, latencyMs: 0, error: GROK_ACP_INSTALL_HINT });
    const selected = grokProfileStore.selectedName();
    return jsonResponse({ ok: true, latencyMs: 0, selectedProfile: selected, profiles: grokProfileStore.listProfiles().length + 1 });
  }
  if (provider.liveModels === false || provider.adapter === "vibe-acp") {
    const { staticCatalogConnectionTest } = await import("./static-catalog-probe");
    return jsonResponse(await staticCatalogConnectionTest(name, provider, req.signal));
  }
  if (name === "kiro" && provider.adapter === "kiro" && provider.liveModels === true) {
    const started = Date.now();
    const { refreshKiroRoster } = await import("../../providers/kiro-model-catalog");
    const models = await refreshKiroRoster(provider, true);
    return jsonResponse({ ok: models > 0, models, latencyMs: Date.now() - started,
      ...(models ? {} : { error: "Kiro model discovery unavailable" }) });
  }
  if (provider.adapter === "agy-acp") return jsonResponse(await (await import("../../adapters/agy-acp/live-models")).testAgyProvider(provider));
  if (provider.adapter === "cursor-acp") return jsonResponse(await (await import("../../adapters/cursor-acp/probe")).testCursorAcpProvider(provider));
  return null;
}

async function handleProviderTestAuthenticatedSpecialCase(
  ctx: ManagementContext,
  auth: ProviderTestAuth,
): Promise<Response | null> {
  const { convergeCodexCatalog } = ctx;
  const { name, provider } = auth.target;
  const { snapshot, apiKey } = auth;
  if (provider.adapter === "m365-copilot") return (await import("./m365-copilot-provider-probe")).probeM365CopilotProvider(name, provider, snapshot, ctx.req.signal);
  if (provider.adapter === "zed") return (await import("./zed-provider-probe")).probeZedProvider(provider, apiKey, snapshot?.providerUserId);
  if (provider.adapter === "cursor") {
    const started = Date.now();
    const live = await fetchCursorUsableModels({ apiKey: apiKey ?? "", baseUrl: provider.baseUrl });
    const latencyMs = Date.now() - started;
    if (!live.ok) return jsonResponse({ ok: false, latencyMs, error: `cursor discovery ${live.error}${live.detail ? `: ${live.detail}` : ""}` });
    return jsonResponse({ ok: true, latencyMs, models: live.models.length, message: `Connected. ${live.models.length} models.` });
  }
  if (provider.adapter === "devin") {
    const started = Date.now();
    const configuredBase = name === "devin" ? getProviderRegistryEntry(name)?.baseUrl ?? provider.baseUrl : provider.baseUrl;
    const destination = resolveDevinApiBaseUrl(snapshot?.apiBaseUrl ?? configuredBase);
    const liveResult = await fetchDevinUsableModels({ apiKey: apiKey ?? "", baseUrl: destination });
    const latencyMs = Date.now() - started;
    if (!liveResult.ok) return jsonResponse({ ok: false, latencyMs, error: `devin discovery ${liveResult.error}${liveResult.detail ? `: ${liveResult.detail}` : ""}` });
    return jsonResponse({ ok: true, latencyMs, models: liveResult.models.length, message: `Connected. ${liveResult.models.length} models.` });
  }
  if (provider.adapter === "qoder") return (await import("./qoder-provider-probe")).probeQoderProvider(name, provider, apiKey, convergeCodexCatalog);
  return null;
}

function extractProbeModels({ target, discovery }: ProviderTestProbe, value: unknown) {
  const native = extractGoogleNativeModelItems(target.name, target.provider, value, discovery.maxModels);
  if (native) return native;
  const record = value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
  return discovery.profile || Array.isArray(value) || Array.isArray(record?.data)
    ? extractProviderModelItems(value, discovery)
    : extractModelEnvelopeRows(value, discovery.maxModels, ["models"]);
}

async function processProviderTestResponse(
  ctx: ManagementContext,
  probe: ProviderTestProbe,
  res: Response,
  started: number,
): Promise<Response> {
  const { config } = ctx;
  const { target, antigravity, vertexDeadline, vertexAuth, headers, discovery, modelsUrl } = probe;
  const { name, provider, authorizedTarget } = target;
  const outboundDependencies = (requestUrl: string) => ({ isCanonicalUrl: isRegistryModelDiscoveryUrl,
    beforeSend: () => (!vertexAuth || vertexDiscoveryAuthIsCurrent(provider, vertexAuth, headers, requestUrl))
      && (provider.authMode !== "oauth" || (mayResolveModelsOAuth(name, config.providers[name])
      && modelsOAuthTargetMatches(name, config.providers[name], authorizedTarget)
      && (name !== "anthropic2" || new URL(requestUrl).href === authorizedTarget))) });
  const latencyMs = Date.now() - started;
  const redirectError = await providerRedirectError(res, modelsUrl);
  if (redirectError) return jsonResponse({ ok: false, latencyMs, error: redirectError });
  if (!res.ok) {
    if (isXaiGrokOAuth(name, provider) && await readXaiLegacyPrivacyError(res)) {
      return jsonResponse({ ok: false, latencyMs, error: XAI_LEGACY_PRIVACY_MESSAGE });
    }
    try {
      void res.body?.cancel().catch(() => undefined);
    } catch (error) {
      void error;
    }
    return jsonResponse({ ok: false, latencyMs, error: `upstream model discovery returned ${res.status}` });
  }
  const vertexFirstPage = vertexDeadline ? countDiscoveryResponseBytes(res) : undefined;
  const bounded = await readBoundedDiscoveryJson(vertexFirstPage?.response ?? res, discovery.maxResponseBytes);
  if (!bounded.ok) {
    return jsonResponse({
      ok: false,
      latencyMs,
      error: bounded.reason === "response_too_large"
        ? `upstream model discovery exceeded the ${discovery.maxResponseBytes}-byte response limit`
        : "upstream model discovery returned invalid JSON",
    });
  }
  const ccaModels = antigravity ? parseAntigravityAvailableModels(bounded.value, discovery.maxModels) : undefined;
  if (antigravity && !ccaModels) {
    return jsonResponse({ ok: false, latencyMs, error: "upstream CCA model discovery returned an unexpected shape" });
  }
  const listing = !ccaModels && vertexDeadline
    ? await collectVertexPublisherModelPages(modelsUrl, bounded.value,
      { ...discovery, firstPageBytes: vertexFirstPage?.bytes(), signal: vertexDeadline },
      (pageUrl, signal) => providerOutboundGet(name, provider, pageUrl, { headers, signal }, outboundDependencies(pageUrl)))
    : { ok: true as const, value: bounded.value };
  if (!listing.ok) return jsonResponse({ ok: false, latencyMs, error: `upstream Vertex model listing is incomplete: ${listing.diagnostic}` });
  const extracted = ccaModels ? undefined : extractProbeModels(probe, listing.value);
  if (extracted && !extracted.ok) {
    return jsonResponse({
      ok: false,
      latencyMs,
      error: extracted.reason === "too_many_models"
        ? `upstream /models exceeded the ${discovery.maxModels}-row model limit`
        : `upstream /models returned an unexpected shape${invalidModelDiscoveryHint("diagnostic" in extracted && typeof extracted.diagnostic === "string" ? extracted.diagnostic : undefined, discovery.skipInvalidRows === true)}`,
    });
  }
  const models = ccaModels?.length ?? ("items" in extracted! ? extracted!.items.length : extracted!.rows.length);
  return jsonResponse({
    ok: true,
    latencyMs,
    models,
    message: `Connected — ${models} model${models === 1 ? "" : "s"} available${extracted && "skippedInvalidRows" in extracted && extracted.skippedInvalidRows ? ` (${extracted.skippedInvalidRows} invalid row${extracted.skippedInvalidRows === 1 ? "" : "s"} skipped)` : ""}.`,
  });
}

async function probeProviderTestModels(ctx: ManagementContext, probe: ProviderTestProbe): Promise<Response> {
  const { config } = ctx;
  const { target, antigravity, snapshot, vertexDeadline, vertexAuth, project, method, modelsUrl, headers, discovery } = probe;
  const { name, provider, authorizedTarget } = target;
  const started = Date.now();
  try {
    const outboundDependencies = (requestUrl: string) => ({ isCanonicalUrl: isRegistryModelDiscoveryUrl,
      beforeSend: () => (!vertexAuth || vertexDiscoveryAuthIsCurrent(provider, vertexAuth, headers, requestUrl))
        && (provider.authMode !== "oauth" || (mayResolveModelsOAuth(name, config.providers[name])
        && modelsOAuthTargetMatches(name, config.providers[name], authorizedTarget)
        && (name !== "anthropic2" || new URL(requestUrl).href === authorizedTarget))) });
    const res = method === "POST"
      ? await providerOutboundPost(name, provider, modelsUrl, {
        headers,
        body: JSON.stringify({ project }),
        signal: AbortSignal.timeout(8000),
      }, outboundDependencies(modelsUrl))
      : await providerOutboundGet(name, provider, modelsUrl, {
        headers,
        signal: vertexDeadline ?? AbortSignal.timeout(8000),
      }, outboundDependencies(modelsUrl));
    return processProviderTestResponse(ctx, probe, res, started);
  } catch (err) {
    return jsonResponse({
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof ProviderOutboundPolicyError
        ? `upstream /models blocked by destination policy: ${err.message}`
        : err instanceof Error ? err.message : "Connection test failed",
    });
  }
}

export async function handleProviderTestRoute(ctx: ManagementContext): Promise<Response> {
  const validated = validateProviderTestTarget(ctx);
  if (validated instanceof Response) return validated;
  const special = await handleProviderTestSpecialCase(ctx, validated);
  if (special) return special;
  const probe = await resolveProviderTestProbe(ctx, validated);
  if (probe instanceof Response) return probe;
  const authenticatedSpecial = await handleProviderTestAuthenticatedSpecialCase(ctx, probe);
  if (authenticatedSpecial) return authenticatedSpecial;
  if (probe.antigravity && !probe.project) {
    return jsonResponse({ ok: false, latencyMs: 0, error: "Antigravity project unavailable — re-run `ocx login google-antigravity`" });
  }
  return probeProviderTestModels(ctx, await prepareProviderTestProbe(probe));
}
