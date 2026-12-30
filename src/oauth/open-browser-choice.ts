import type { OcxConfig } from "../types";

export function shouldOpenBrowserForLogin(
  requested: unknown,
  config: Pick<OcxConfig, "oauthOpenBrowser">,
): boolean {
  if (typeof requested === "boolean") return requested;
  return config.oauthOpenBrowser !== false;
}
