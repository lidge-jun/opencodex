import { resolveZedModels } from "../../providers/zed";
import type { OcxProviderConfig } from "../../types";
import { jsonResponse } from "../auth-cors";

/** Connection test for the experimental Zed Hosted AI provider. */
export async function probeZedProvider(
  prov: OcxProviderConfig,
  apiKey: string | undefined,
  zedUserId: string | undefined,
): Promise<Response> {
  const started = Date.now();
  if (!zedUserId) {
    return jsonResponse({ ok: false, latencyMs: 0, error: "Zed account identity is unavailable — re-run `ocx login zed`" });
  }
  try {
    const zedFetch = (prov as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
    const live = await resolveZedModels(
      { userId: zedUserId, accessToken: apiKey ?? "" },
      { forceRefresh: true, signal: AbortSignal.timeout(8_000), ...(zedFetch ? { fetchFn: zedFetch } : {}) },
    );
    return jsonResponse({
      ok: true,
      latencyMs: Date.now() - started,
      models: live.models.length,
      message: `Connected. ${live.models.length} models.`,
    });
  } catch {
    return jsonResponse({ ok: false, latencyMs: Date.now() - started, error: "zed model discovery failed" });
  }
}
