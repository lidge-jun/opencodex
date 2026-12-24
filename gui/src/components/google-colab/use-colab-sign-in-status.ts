/** The proxy's own state of the sign-in, shared by the row in the provider list and the open card. */
import { useKeyedClientResource } from "../../client-resource";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import { GOOGLE_COLAB_PROVIDER_ID, readColab, type ColabSignInStatus } from "./colab-api";

/** Shows a short message on the page; `ok` false marks a failure. */
export type ColabNotify = (message: string, ok?: boolean) => void;

export function useColabSignInStatus(apiBase: string, targetKey?: string) {
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const key = `google-colab-sign-in:${targetKey ?? apiBase}`;
  const load = (signal: AbortSignal) => readColab<ColabSignInStatus>(capture, `/api/oauth/status?provider=${GOOGLE_COLAB_PROVIDER_ID}`, signal);
  const resource = useKeyedClientResource(key, [capture], load);
  const pending = resource.data?.status === "pending";
  // A second subscriber of the same key: it polls only while a browser sign-in runs.
  useKeyedClientResource(key, [capture], load, { enabled: pending, pollMs: 2_000, pauseWhenHidden: false });
  return { ...resource, key, capture };
}
