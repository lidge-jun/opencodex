/**
 * POST /api/providers/reload. The local reload capability adopts one disk provider
 * into the live config. Other provider routes stay in provider-routes.ts.
 */
import { clearGatherRoutedModelsInflight } from "../../codex/catalog/provider-fetch";
import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";
import { clearModelCache } from "../../codex/model-cache";
import { clearThreadAccountMap } from "../../codex/routing";
import {
  adoptPersistedProviderIntoLiveConfig,
  hasOwnProvider,
  isValidProviderName,
  readConfigAdmissionSnapshot,
  withConfigMutationLockSync,
} from "../../config";
import { refreshConfigDerivedRegistries } from "../../config/derived-registries";
import { providerEmptyToolOutputConfigError } from "../../config/provider-validation";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { clearKeyCooldowns, forgetApiKeyRotationCursor } from "../../providers/key-failover";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { clearPassiveKeyLimits } from "../../providers/passive-key-observation";
import { clearAccountQuotaCache, clearProviderQuotaCache } from "../../providers/quota";
import type { OcxConfig } from "../../types";
import { jsonResponse, providerManagementConfigError } from "../auth-cors";
import { providerTransportValidationCandidate } from "./provider-alias-overlays";
import {
  LOCAL_PROVIDER_RELOAD_NAME_HEADER,
  LOCAL_PROVIDER_RELOAD_PATH,
} from "../../lib/local-provider-reload-contract";
import type { ManagementContext } from "./context";

export async function handleProviderReloadRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog } = ctx;
    if (url.pathname === LOCAL_PROVIDER_RELOAD_PATH && req.method === "POST") {
    if (principal !== "local-provider-reload-capability") {
      return jsonResponse({ error: "provider reload capability required" }, 403);
    }
    const name = req.headers.get(LOCAL_PROVIDER_RELOAD_NAME_HEADER) ?? "";
    if (!isValidProviderName(name)) return jsonResponse({ error: "invalid provider reload target" }, 400);

    const admitted = readConfigAdmissionSnapshot();
    if (
      admitted.kind !== "read"
      || admitted.diagnostics.source !== "file"
      || admitted.diagnostics.error !== null
    ) {
      return jsonResponse({ error: "provider reload source unavailable" }, 409);
    }
    const diskConfig = admitted.diagnostics.config;
    if (!hasOwnProvider(diskConfig.providers, name)) {
      return jsonResponse({ error: "provider reload target unavailable" }, 404);
    }
    const provider = diskConfig.providers[name]!;
    const providerError = providerManagementConfigError(
      name,
      providerTransportValidationCandidate(provider as unknown as Record<string, unknown>),
      // Reload validates a row straight off disk, which legitimately carries stored
      // operator overlays; only the canonical transport/auth keys need to match the seed.
      { allowOperatorOverlays: true },
    )
      ?? providerEmptyToolOutputConfigError(name, provider);
    if (providerError) return jsonResponse({ error: "provider reload target invalid" }, 409);
    const namespaceCollision = codexAccountNamespaceProviderCollisionError(
      diskConfig.codexAccountNamespaces,
      name,
    );
    if (namespaceCollision) return jsonResponse({ error: "provider reload target conflicts with routing" }, 409);
    const allowBenchmarkAddresses = name === "openai" && isCanonicalOpenAiForwardProvider(provider);
    const resolvedError = await providerDestinationResolvedError(name, provider, { allowBenchmarkAddresses });
    if (resolvedError) return jsonResponse({ error: "provider reload target rejected" }, 409);

    // Destination validation awaits DNS. A cooperating writer holds the same SQLite
    // mutation lock, so the final exact-byte check and live adoption happen as one
    // synchronous authority decision. The route does not save or reserialize disk.
    let currentDiskConfig: OcxConfig | null = null;
    let sourceChanged = false;
    withConfigMutationLockSync(() => {
      const current = readConfigAdmissionSnapshot();
      if (
        current.kind !== "read"
        || current.diagnostics.source !== "file"
        || current.diagnostics.error !== null
        || current.contentSha256 !== admitted.contentSha256
      ) {
        sourceChanged = true;
        return;
      }
      currentDiskConfig = current.diagnostics.config;
      adoptPersistedProviderIntoLiveConfig(
        config,
        name,
        current.diagnostics.config.providers[name]!,
        current.diagnostics.config,
      );
    });
    if (sourceChanged || currentDiskConfig === null) {
      return jsonResponse({ error: "provider reload source changed" }, 409);
    }
    clearPassiveKeyLimits(name);
    reconcileLiveStateStores();
    // The complete disk snapshot owns display overlays, including providers that this
    // live routing instance deliberately does not adopt.
    refreshConfigDerivedRegistries(currentDiskConfig);
    clearGatherRoutedModelsInflight();
    (deps.clearProviderQuotaCache ?? clearProviderQuotaCache)();
    clearAccountQuotaCache(name);
    clearKeyCooldowns(name);
    // The rotation cursor describes a pool this edit just changed; keeping it would let a
    // stale position steer the next proactive pick.
    forgetApiKeyRotationCursor(name);
    clearModelCache(name);
    if (name === "openai") (deps.clearThreadAccountMap ?? clearThreadAccountMap)();
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ success: true, name, catalogRefresh });
  }
  return null;
}
