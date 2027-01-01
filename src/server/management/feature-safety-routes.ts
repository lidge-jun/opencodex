/** The feature kill switches (src/features/kill-switches.ts) as this proxy sees them. */
import { ConfigMutationLockError } from "../../config/mutation-lock";
import { setFeaturesDisabled } from "../../features/feature-safety-store";
import { FEATURE_IDS, featureSafetyStatus, isFeatureId } from "../../features/kill-switches";
import { jsonResponse } from "../auth-cors";
import { isJsonObject, readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";

export async function handleFeatureSafetyRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  if (url.pathname === "/api/feature-safety" && req.method === "GET") {
    return jsonResponse(featureSafetyStatus(), 200, req, config);
  }
  if (url.pathname === "/api/feature-safety" && req.method === "PUT") {
    const body = await readManagementJsonBodyOr(req, null);
    if (!isJsonObject(body) || !isFeatureId(body.feature) || typeof body.disabled !== "boolean") {
      return jsonResponse({
        error: `Send {"feature": "<id>", "disabled": true or false}. Features: ${FEATURE_IDS.join(", ")}.`, code: "invalid_feature_switch",
      }, 400, req, config);
    }
    try {
      const edit = setFeaturesDisabled([body.feature], body.disabled);
      return jsonResponse({ ok: true, ...edit, ...featureSafetyStatus() }, 200, req, config);
    } catch (error) {
      const busy = error instanceof ConfigMutationLockError;
      return jsonResponse({
        error: busy ? "Another process is changing the configuration. Try again." : "feature-safety.json could not be saved.",
        code: busy ? "config_busy" : "write_failed",
      }, busy ? 409 : 500, req, config);
    }
  }
  return null;
}
