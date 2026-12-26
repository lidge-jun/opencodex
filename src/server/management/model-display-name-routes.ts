/**
 * Per-provider model display name writes.
 */
import { clearModelCache } from "../../codex/model-cache";
import { hasOwnProvider, modelDisplayNamesConfigError, saveConfigPreservingClaudeCode } from "../../config";
import { routedSlug } from "../../providers/slug-codec";
import { isValidModelDiscoveryModelId } from "../../providers/model-discovery-limits";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { listManagementModelRows } from "./model-rows";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

export async function handleModelDisplayNameRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const persistConfig = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
    const displayNameMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/model-display-names$/);
    if (displayNameMatch && req.method === "PUT") {
      let name: string;
      try { name = decodeURIComponent(displayNameMatch[1]!); } catch { return jsonResponse({ error: "invalid provider encoding" }, 400); }
      if (name === "keys") return null;
      if (!hasOwnProvider(config.providers, name)) {
        return jsonResponse({ error: `provider '${name}' not found` }, 404, req, config);
      }
      let body: unknown;
      try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
      if (!isPlainRecord(body) || typeof body.modelId !== "string"
        || (body.displayName !== null && typeof body.displayName !== "string")) {
        return jsonResponse({ error: "modelId and displayName string or null are required" }, 400, req, config);
      }
      const modelId = body.modelId.trim();
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : null;
      if (!isValidModelDiscoveryModelId(modelId)) {
        return jsonResponse({ error: "modelId must be a valid model id" }, 400, req, config);
      }
      const validationError = displayName === null
        ? null
        : modelDisplayNamesConfigError({ [modelId]: displayName });
      if (validationError) return jsonResponse({ error: validationError }, 400, req, config);

      const provider = config.providers[name]!;
      const hadDisplayNames = Object.hasOwn(provider, "modelDisplayNames");
      const previousDisplayNames = provider.modelDisplayNames;
      const nextDisplayNames = Object.assign(
        Object.create(null) as Record<string, string>,
        previousDisplayNames ?? {},
      );
      if (displayName === null) delete nextDisplayNames[modelId];
      else nextDisplayNames[modelId] = displayName;
      const mergedValidationError = modelDisplayNamesConfigError(nextDisplayNames);
      if (mergedValidationError) return jsonResponse({ error: mergedValidationError }, 400, req, config);
      if (Object.keys(nextDisplayNames).length > 0) provider.modelDisplayNames = nextDisplayNames;
      else delete provider.modelDisplayNames;

      try {
        persistConfig(config);
      } catch (error) {
        if (hadDisplayNames) provider.modelDisplayNames = previousDisplayNames;
        else delete provider.modelDisplayNames;
        throw error;
      }
      clearModelCache(name);
      const catalogRefresh = await convergeCodexCatalog();
      const storedDisplayName = provider.modelDisplayNames?.[modelId] ?? null;
      if (catalogRefresh.status === "failed") {
        return jsonResponse({
          error: "model display name saved but catalog refresh failed",
          saved: true,
          provider: name,
          modelId,
          displayNameOverride: storedDisplayName,
          catalogRefresh,
        }, 503, req, config);
      }
      const row = (await listManagementModelRows(config)).find(candidate => (
        candidate.native !== true
        && candidate.custom !== true
        && candidate.provider === name
        && candidate.id === modelId
      ));
      return jsonResponse({
        ok: true,
        provider: name,
        modelId,
        displayName: row?.displayName ?? storedDisplayName ?? routedSlug(name, modelId),
        displayNameOverride: storedDisplayName,
        displayNameSource: row?.displayNameSource ?? (storedDisplayName ? "operator" : "fallback"),
        catalogRefresh,
      });
    }
  return null;
}
