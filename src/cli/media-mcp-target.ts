import { isLoopbackHostname } from "../codex/loopback-target";
import { readConfigFileSnapshot } from "../config/diagnostics";
import { findLiveProxy, proveLiveProxyOwnedByHome } from "../server/proxy-liveness";
import type { OcxConfig } from "../types";
import { selectTarget, type DataClientDeps, type SelectedDataTarget } from "./access-data-client";

export const failed = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

/**
 * The config a billable media tool may act on, or why there is none. Discovery normally falls
 * back to the default port on broken config; these tools must never send input to that fallback.
 */
export function mediaProxyConfig(): OcxConfig | string {
  const { diagnostics, raw } = readConfigFileSnapshot({ passive: true });
  if (diagnostics.source !== "file" || diagnostics.error || !raw) return "Valid local proxy configuration required.";
  const config = diagnostics.config;
  if (!config.port || JSON.parse(raw)?.port !== config.port) return "Set an explicit proxy port.";
  return config;
}

/** The loopback proxy this OpenCodex home provably owns. */
export async function mediaProxyTarget(config: OcxConfig, deps: DataClientDeps, signal: AbortSignal): Promise<SelectedDataTarget | string> {
  const discover = async () => {
    const live = await findLiveProxy({ signal, configFn: () => config });
    if (!live || live.port !== config.port) return null;
    const proof = await proveLiveProxyOwnedByHome(live, { signal });
    signal.throwIfAborted();
    return proof === "proven" ? live : null;
  };
  const target = await selectTarget({ ...deps, findLiveProxy: discover }, signal, true);
  if (!isLoopbackHostname(new URL(target.origin).hostname)) return "A local OpenCodex proxy is required.";
  await target.assertCurrent();
  signal.throwIfAborted();
  return target;
}
