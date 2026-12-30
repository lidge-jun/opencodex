import { isValidProviderName } from "../config/provider-name";
import type { OcxConfig } from "../types";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { apiError, apiJson, classifyAccount, proxyUnreachable, type AccountDeps, type AccountType } from "./account-api";
import { accountJsonFailure, reportAccountSelectorError } from "./account-usage";

type TargetProvenance = "live-oauth-list" | "config" | "codex";

export function candidateNames(config: OcxConfig): string {
  const names = new Set<string>(["openai"]);
  for (const n of Object.keys(config.providers ?? {})) names.add(n);
  return [...names].join(", ");
}

export async function listAccountTargets(
  deps: AccountDeps, config: OcxConfig, baseUrl: string, name: string | undefined, agent: boolean, wantsJson: boolean,
) {
  const targets: { name: string; type: AccountType; provenance: TargetProvenance }[] = [];
  if (name) {
    const c = classifyAccount(config, name);
    if ("error" in c) return reportAccountSelectorError("invalid", `${c.error}. Known candidates: ${candidateNames(config)}`, wantsJson);
    targets.push({ name, type: c.type, provenance: "config" });
  } else {
    const seen = new Set<string>();
    const push = (n: string, provenance: TargetProvenance) => {
      if (seen.has(n) || (agent && isLoginOnlyProviderId(n.trim().toLowerCase()))) return;
      seen.add(n);
      const c = classifyAccount(config, n);
      if ("error" in c) return; // fan-out silently skips no-credential providers
      targets.push({ name: n, type: c.type, provenance });
    };
    push("openai", "codex");
    const providersRes = await apiJson(deps, baseUrl, "GET", "/api/oauth/providers");
    if (providersRes.status === 0) return wantsJson ? accountJsonFailure(null) : proxyUnreachable(providersRes.transportError);
    if (providersRes.status !== 200) return wantsJson ? accountJsonFailure(providersRes.status) : apiError(providersRes.json, "failed to list OAuth providers", providersRes.status);
    const providers = providersRes.json?.providers;
    if (!Array.isArray(providers) || providers.some(p => typeof p !== "string" || !isValidProviderName(p))) {
      return wantsJson ? accountJsonFailure(null) : apiError({}, "Malformed OAuth provider list.", providersRes.status);
    }
    for (const p of providers) push(p, "live-oauth-list");
    for (const n of Object.keys(config.providers ?? {})) push(n, "config");
  }
  return targets;
}
