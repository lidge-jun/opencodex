import type { OcxConfig } from "../types";
import { JEV_PROVIDER_ID } from "../combos/jev";

export function independentJevDecisionProvider(
  config: OcxConfig,
  preferredProvider?: string,
): string | undefined {
  const providers = config.providers ?? {};
  const candidates = [preferredProvider, JEV_PROVIDER_ID];
  for (const name of candidates) {
    if (!name) continue;
    const row = Object.hasOwn(providers, name) ? providers[name] : undefined;
    if (!row || row.disabled === true || row.adapter !== "jev-decision") continue;
    if (name === JEV_PROVIDER_ID) {
      const hasKey = (typeof row.apiKey === "string" && row.apiKey.trim().length > 0)
        || !!process.env.TYPESAFE_API_KEY?.trim() || !!process.env.JEV_API_KEY?.trim();
      if (!hasKey) continue;
    }
    return name;
  }
  return undefined;
}
