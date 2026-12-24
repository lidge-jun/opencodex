/** The proxy's own state of the sign-in, shared by the row in the provider list and the open card. */
import { targetFetch } from "../../api";
import { useKeyedClientResource } from "../../client-resource";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import { GOOGLE_COLAB_PROVIDER_ID, type ColabSignInStatus } from "./colab-api";

class UnsupportedColab extends Error {}

/** Shows a short message on the page; `ok` false marks a failure. */
export type ColabNotify = (message: string, ok?: boolean) => void;

export function useColabSignInStatus(apiBase: string, targetKey?: string) {
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const key = `google-colab-sign-in:${targetKey ?? apiBase}`;
  const load = async (signal: AbortSignal): Promise<ColabSignInStatus> => {
    const response = await targetFetch(capture, `${capture.apiBase}/api/oauth/status?provider=${GOOGLE_COLAB_PROVIDER_ID}`, { signal, cache: "no-store" });
    const status = await response.json() as ColabSignInStatus;
    if (response.status === 400 && status?.error === "unknown oauth provider") throw new UnsupportedColab();
    if (!response.ok || typeof status?.loggedIn !== "boolean") throw new Error(String(response.status));
    return status;
  };
  const resource = useKeyedClientResource(key, [capture], load);
  const pending = resource.data?.status === "pending";
  // A second subscriber of the same key: it polls only while a browser sign-in runs.
  useKeyedClientResource(key, [capture], load, { enabled: pending, pollMs: 2_000, pauseWhenHidden: false });
  return { ...resource, key, capture, unsupported: resource.error instanceof UnsupportedColab };
}
