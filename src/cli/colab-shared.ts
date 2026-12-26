/** What the parts of `ocx colab` have in common. */
import type { ColabPlan } from "../colab/google-api";
import { RuntimeApiError, runtimeRequest, type RuntimeApiDeps } from "./runtime-api";

export const PLAN_LABELS: Readonly<Record<ColabPlan, string>> = {
  free: "Free", pro: "Pro", pro_plus: "Pro+", unknown: "not reported by Google",
};

/**
 * The running proxy does the work when there is one. This process uses the same files itself when
 * none runs, when the listener of this machine leads to a hub or a Home and serves no management,
 * or when the proxy predates Colab: these routes give a 404 for no other reason that this process
 * would not find as well, and the shared sign-in routes of such a proxy do not know the name.
 */
export async function viaProxy<T>(deps: RuntimeApiDeps, path: string, init: RequestInit, locally: () => Promise<T>): Promise<T> {
  try {
    return await runtimeRequest<T>(path, init, deps);
  } catch (error) {
    // Every `code` says that no proxy here could take the request, so nothing was sent.
    if (!(error instanceof RuntimeApiError) || (!error.code && error.status !== 404 && error.message !== "unknown oauth provider")) throw error;
  }
  return locally();
}
