























import {
  ANTIGRAVITY_RISK_PROVIDER,
  ANTIGRAVITY_RISK_REFUSAL_CODE,
  antigravityRiskRefusalBody,
  hasAntigravityRiskAcknowledgement,
  requiresAntigravityRiskAcknowledgement,
} from "../../oauth/antigravity-risk";




import { reconcileLiveStateStores } from "../../lib/state-store-registrations";

























import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";

import { readManagementJsonBodyOr, readManagementJsonFields } from "./body";

import { ACCOUNT_IMPORT_DEADLINE_MS, ACCOUNT_IMPORT_MAX_REQUEST_BYTES } from "../../oauth/account-import";
import { readBoundedJsonRequestBody } from "../request-decompress";

import { dispatchManagementRoute } from "./route-dispatcher";
import type { ManagementContext } from "./context";
import { isDevinCloudDirectProvider, clearQuotaCachesAfterAccountMutation, clearDevinCloudDirectCaches, canStartManagementOAuth, metaMuseConsentRequired, genericOAuthProviderConfig } from "./oauth-account-routes-support";

let accountProbeRunning = false;

async function handleOauthaccountroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/probe" && req.method === "POST") {
    if (principal !== "admin-token" && principal !== "gui-session") {
      return jsonResponse({ error: "account probe requires management authorization" }, 403);
    }
    const body = await readManagementJsonBodyOr(req, {});
    if (!isPlainRecord(body)) return jsonResponse({ error: "body must be an object" }, 400);
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    if (provider !== "google-antigravity") return jsonResponse({ error: "account probe is not supported for this provider" }, 400);
    if (body.accountId !== undefined && (typeof body.accountId !== "string" || !body.accountId.trim())) {
      return jsonResponse({ error: "accountId must be a non-empty string" }, 400);
    }
    const accountId = typeof body.accountId === "string" ? body.accountId.trim() : undefined;
    if (accountProbeRunning) return jsonResponse({ error: "an account probe is already running" }, 409);
    accountProbeRunning = true;
    try {
      const { probeAntigravityAccounts } = await import("../../providers/quota/antigravity-account-probe");
      const results = await probeAntigravityAccounts({ accountId, signal: req.signal });
      if (!results) return jsonResponse({ error: "account not found" }, 404);
      return jsonResponse({ provider, probedAt: new Date().toISOString(), results });
    } finally {
      accountProbeRunning = false;
    }
  }
  return null;
}

async function handleOauthaccountroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/import" && req.method === "POST") {
    const controller = new AbortController();
    const abortRequest = () => controller.abort();
    if (req.signal.aborted) abortRequest();
    else req.signal.addEventListener("abort", abortRequest, { once: true });
    const deadline = setTimeout(abortRequest, ACCOUNT_IMPORT_DEADLINE_MS);
    try {
      let rawBody: unknown;
      try {
        rawBody = await readBoundedJsonRequestBody(
          req,
          ACCOUNT_IMPORT_MAX_REQUEST_BYTES,
          undefined,
          { signal: controller.signal },
        );
      } catch {
        if (controller.signal.aborted) return jsonResponse({ code: "import_cancelled" }, 408);
        return jsonResponse({ code: "invalid_document" }, 400);
      }
      if (!isPlainRecord(rawBody)) return jsonResponse({ code: "invalid_document" }, 400);
      const provider = typeof rawBody.provider === "string" ? rawBody.provider : "";
      const format = typeof rawBody.format === "string" ? rawBody.format : "";
      // An imported Antigravity credential carries the same account risk as a fresh login. Import
      // admits only the exact provider id, so the gate matches it exactly too; other spellings
      // keep their unsupported_provider answer.
      if (provider === ANTIGRAVITY_RISK_PROVIDER && !hasAntigravityRiskAcknowledgement(rawBody)) {
        return jsonResponse({ code: ANTIGRAVITY_RISK_REFUSAL_CODE }, 403);
      }
      const { importAccounts } = await import("../../oauth/account-import");
      const imported = await importAccounts({
        provider,
        format,
        document: rawBody.document,
        signal: controller.signal,
      });
      const changed = imported.ok
        ? imported.result.importedCount > 0 || imported.result.updatedCount > 0
        : imported.changed === true;
      if (changed) {
        reconcileLiveStateStores();
        const { clearModelCache } = await import("../../codex/model-cache");
        const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
        clearModelCache(provider);
        clearGatherRoutedModelsInflight();
        clearQuotaCachesAfterAccountMutation(provider, true);
      }
      if (!imported.ok) return jsonResponse({ code: imported.code }, imported.status);
      return jsonResponse(imported.result);
    } finally {
      clearTimeout(deadline);
      req.signal.removeEventListener("abort", abortRequest);
    }
  }
  return null;
}

const routes = [handleOauthaccountroutesRoute0, handleOauthaccountroutesRoute1] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/oauth\/accounts\/(?:probe|import)$/, handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^\/api\/oauth\/accounts\/(?:probe|import)$/, handle: (_ctx, _match) => routes[1](ctx) },
  ]);
}
