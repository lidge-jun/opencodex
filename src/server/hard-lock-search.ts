/**
 * Codex's built-in web search while the main-account hard lock blocks native traffic.
 *
 * The `/v1/alpha/search` relay copies bytes to the ChatGPT search endpoint whenever a forward
 * provider exists, so a hard-locked main account refuses the search even inside a conversation
 * the user moved to a routed model. The operator may have named a non-OpenAI web-search backend
 * (`webSearchSidecar.backend`), which the relay already serves when no forward provider exists.
 * When the relay is refused by the lock, the search belongs to a thread PROVEN routed for the
 * same caller (hard-lock-session-provenance.ts), and that named backend is ready, the search is
 * served there instead. An account-qualified search model is an explicit choice and keeps the
 * refusal; so does a thread whose user selected a native model, or a missing record. The search
 * request carries a copy of its turn's metadata, so this path only reads provenance; it never
 * records a selection.
 */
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
