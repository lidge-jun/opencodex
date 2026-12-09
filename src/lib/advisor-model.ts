import type { OcxAdvisorConfig } from "../types/config";

/** The routed worker a sidecar plan serves: the route's provider name and upstream model id. */
export interface AdvisorWorkerRoute {
  providerName?: string;
  modelId: string;
}

const normalizeModelRef = (value: string): string => value.trim().toLowerCase();

/**
 * Literal fallback when the worker provider is unavailable or router preview cannot resolve
 * the selector. A whole-string model id or a matching `provider/model` counts, trimmed and
 * case-insensitive. Runtime and native eligibility prefer the router's concrete destination,
 * including aliases; resolved combo and policy selectors never count as the worker.
 */
export function advisorModelMatchesWorker(ref: string, worker: AdvisorWorkerRoute): boolean {
  const advisor = normalizeModelRef(ref);
  const modelId = normalizeModelRef(worker.modelId);
  if (advisor === "" || modelId === "") return false;
  if (advisor === modelId) return true;
  const provider = normalizeModelRef(worker.providerName ?? "");
  const slash = advisor.indexOf("/");
  if (provider === "" || slash <= 0) return false;
  return advisor.slice(0, slash) === provider && advisor.slice(slash + 1) === modelId;
}

/**
 * Select the primary, or a different fallback when the primary names the worker. Null means
 * neither can supply an independent consultation. Routing-aware callers supply their matcher;
 * settings-only callers retain the literal fallback without loading the router or Advisor runtime.
 */
export function resolveEffectiveAdvisorModel(
  settings: Pick<OcxAdvisorConfig, "model" | "fallbackModel">,
  worker: AdvisorWorkerRoute,
  isWorkerModel: (ref: string) => boolean = ref => advisorModelMatchesWorker(ref, worker),
): string | null {
  const primary = typeof settings.model === "string" ? settings.model.trim() : "";
  if (primary === "") return null;
  if (!isWorkerModel(primary)) return primary;
  const fallback = typeof settings.fallbackModel === "string" ? settings.fallbackModel.trim() : "";
  if (fallback === "" || isWorkerModel(fallback)) return null;
  return fallback;
}
