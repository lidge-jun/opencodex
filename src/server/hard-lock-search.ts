import { getMainAccountHardLockStatus } from "../codex/main-account-hard-lock";
import { MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS, mainCreditsRefusalReadNeeded } from "../codex/auth-api/main-hard-lock-refusal-read";
import { getMainPolicyWindowObservedAt } from "../codex/quota";
import type { OcxConfig } from "../types";
import type { DataPlaneAdmission } from "./auth-cors";
import type { HandleResponsesOptions } from "./responses/core-options";
import { captureSessionProvenance, sessionSelectionFor } from "./responses/hard-lock-session-provenance";
import { alphaSearchBackendScopeDenial, handleAlphaSearchSidecarFallback, resolveAlphaSearchSidecar } from "../web-search/alpha-search";

export function mayVerifySearchHardLock(req: Request, config: OcxConfig, body: unknown, admission?: DataPlaneAdmission): boolean {
  const backend = resolveAlphaSearchSidecar(config);
  if (backend.status !== "ready" || alphaSearchBackendScopeDenial(config, admission, body, backend.sidecar)) return false;
  const provenance = captureSessionProvenance(req, config, { ...(admission ? { admission } : {}) } as HandleResponsesOptions, body);
  return sessionSelectionFor(provenance, config, "own").kind === "routed";
}

export async function hardLockSearchAlternative(
  req: Request,
  config: OcxConfig,
  body: unknown,
  logCtx: { provider: string },
  admission: DataPlaneAdmission | undefined,
  accountQualified: boolean,
  verifyCurrentLock = false,
): Promise<Response | undefined> {
  if (accountQualified || resolveAlphaSearchSidecar(config).status !== "ready") return undefined;
  const provenance = captureSessionProvenance(req, config, { ...(admission ? { admission } : {}) } as HandleResponsesOptions, body);
  if (sessionSelectionFor(provenance, config, "own").kind !== "routed") return undefined;
  const now = Date.now();
  const status = getMainAccountHardLockStatus(config, now);
  if (status.state !== "blocked") return undefined;
  if (verifyCurrentLock) {
    const confirmed = status.windows.some(window => {
      const observed = getMainPolicyWindowObservedAt(window.period);
      return window.state === "blocked" && observed !== undefined && observed <= now && now - observed < MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS;
    });
    if (!confirmed || mainCreditsRefusalReadNeeded(config, now)) return undefined;
  }
  return handleAlphaSearchSidecarFallback(body, config, req.signal, logCtx, admission);
}
