// A grant permits extra paid calls at one exact destination. The operator reads that destination and confirms it
// by its revision. Only this write derives a target from the live provider.
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { saveConfigPreservingClaudeCode } from "../../config/live-reconcile";
import { readConfigDiagnostics } from "../../config";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { assertPersistedConfigNotNewer } from "../../config/persisted-mutation";
import { persistentLimitChanges, providerPersistentEfforts } from "../../config/provider-persistent";
import { routedSlug } from "../../providers/slug-codec";
import { jsonResponse } from "../auth-cors";
import { isJsonObject, readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";
import { commitProviderPatch } from "./provider-patch-transaction";
import {
  persistentGrantBlock, persistentModeEligible, persistentModeView, persistentRevision, withPersistentGrant, withoutPersistentGrant,
} from "./provider-persistent-state";

const FIELDS = ["provider", "model", "enabled", "effort", "limits", "revision"];

export async function handleProviderPersistentRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog } = ctx;
  const refuse = (status: number, code: string, error: string, extra: Record<string, unknown> = {}) =>
    jsonResponse({ error, code, ...extra }, status, req, config);
  const unknownModel = () => refuse(404, "unknown_model", "this provider and model have no Persistent setting");
  const clientRole = () => config.runtimeRole !== "client" ? undefined
    : refuse(403, "runtime_role_client", "Persistent settings belong to the OpenCodex that serves this machine's models");

  if (url.pathname === "/api/provider-persistent" && req.method === "GET") {
    const refusal = clientRole();
    if (refusal) return refusal;
    const provider = url.searchParams.get("provider") ?? "";
    const model = url.searchParams.get("model") ?? "";
    if (!persistentModeEligible(config, provider, model)) return unknownModel();
    return jsonResponse(persistentModeView(config, provider, model), 200, req, config);
  }

  if (url.pathname === "/api/provider-persistent" && req.method === "PUT") {
    const refusal = clientRole();
    if (refusal) return refusal;
    const body = await readManagementJsonBodyOr(req, undefined);
    if (!isJsonObject(body)) return refuse(400, "invalid_request", "body must be a JSON object");
    const unknown = Object.keys(body).find(key => !FIELDS.includes(key));
    if (unknown !== undefined) return refuse(400, "invalid_request", "unknown Persistent setting field: " + unknown);
    const { provider, model, enabled, revision } = body;
    if (typeof provider !== "string" || typeof model !== "string" || typeof enabled !== "boolean" || typeof revision !== "string") {
      return refuse(400, "invalid_request", "provider, model, enabled and revision are required");
    }
    if (!persistentModeEligible(config, provider, model)) return unknownModel();
    const slug = routedSlug(provider, model);
    const choices = providerPersistentEfforts(config.providers[provider]!, model, provider);
    const effort = choices.find(value => value === body.effort);
    if (enabled ? !effort : body.effort !== undefined) {
      return refuse(400, "invalid_request", enabled ? "effort must be " + choices.join(", ") : "effort applies only when enabling");
    }
    const limits = body.limits === undefined ? {} : enabled ? persistentLimitChanges(body.limits) : "limits apply only when enabling";
    if (typeof limits === "string") return refuse(400, "invalid_request", limits);

    const save = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
    let receipt: ReturnType<typeof persistentModeView> | undefined;
    // Check and save under one lock. Another writer cannot move the destination in between.
    const outcome = await settleConfigRoot(configRoot(), () => withConfigMutationLockSync((): Response | boolean => {
      if (!persistentModeEligible(config, provider, model)) return unknownModel();
      const current = config.providers[provider]!;
      if (persistentRevision(config, provider, model) !== revision) {
        return refuse(409, "changed", "the provider destination or stored setting changed; read it again before saving");
      }
      // A hand edit that this process has not loaded is newer consent, or a newer refusal.
      const disk = deps.saveConfigPreservingClaudeCode ? undefined : readConfigDiagnostics();
      if (disk?.source === "file" && persistentRevision(disk.config, provider, model) !== revision) {
        return refuse(409, "config_not_loaded", "config.json holds a newer destination or setting that this process has not loaded");
      }
      const next = effort ? withPersistentGrant(provider, current, model, effort, limits) : withoutPersistentGrant(current, model);
      const reason = effort && persistentGrantBlock(config, provider, next, model);
      if (reason) {
        return refuse(400, "unavailable", reason === "cap"
          ? `effort ${effort} is above effortCap ${config.effortCap}` : "Codex would not offer Persistent with this setting", { reason });
      }
      if (Bun.deepEquals(next.modelPersistent, current.modelPersistent)) {
        receipt = persistentModeView(config, provider, model);
        return false;
      }
      assertPersistedConfigNotNewer();
      commitProviderPatch(config, () => { config.providers[provider] = next; }, save);
      receipt = persistentModeView(config, provider, model);
      return true;
    })).catch(async (error: unknown) => {
      // The grant is stored and live, but this request ends here. The next save still owes Codex the refresh.
      if (error instanceof ConfigWritePublishedError) (await import("../catalog-download")).oweOfferRefresh(config, [slug]);
      throw error;
    });
    if (outcome instanceof Response) return outcome;
    const refresh = await (await import("../catalog-download")).refreshOffers(config, outcome ? [slug] : [], async () => await convergeCodexCatalog());
    // Another request can delete the provider while the catalog refreshes. The save still happened.
    const view = persistentModeEligible(config, provider, model) ? persistentModeView(config, provider, model) : receipt;
    return jsonResponse({
      ok: true, changed: outcome, ...view, ...refresh,
    }, 200, req, config);
  }
  return null;
}
