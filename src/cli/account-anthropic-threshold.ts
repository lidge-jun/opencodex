import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { apiError, apiJson, proxyUnreachable, resolveBaseUrl, type AccountDeps } from "./account-api";
import { accountJsonFailure, accountUsage, reportAccountSelectorError } from "./account-usage";

const THRESHOLD_USAGE = "Usage: ocx account auto-switch <anthropic|anthropic2> <status|inherit|on|off|threshold <0-100>> --account <id> [--json]";

/** A 200 that names another pool is refused locally; there is no upstream status to forward. */
export function anthropicProviderIdentityError(json: Record<string, unknown>, provider: AnthropicInstanceId, label: string): number | undefined {
  return json.provider === provider ? undefined : apiError({}, `invalid ${label} identity`, 400);
}

/** A separate account selector prevents accidentally changing the whole Anthropic pool. */
export async function cmdAnthropicAccountThreshold(args: string[], action: string, wantsJson: boolean, deps: AccountDeps, provider: AnthropicInstanceId = "anthropic"): Promise<number> {
  const usage = accountUsage("auto-switch", wantsJson ? ["--json"] : [], THRESHOLD_USAGE);
  const selector = args.indexOf("--account");
  const accountId = selector >= 0 ? args[selector + 1] : undefined;
  if (selector >= 0) args.splice(selector, 2);
  let threshold: number | null | undefined;
  if (action === "inherit" && args.length === 0) threshold = null;
  else if (action === "off" && args.length === 0) threshold = 0;
  else if (action === "on" && args.length === 0) threshold = 80;
  else if (action === "threshold" && args.length === 1 && /^\d+$/.test(args[0]!)) threshold = Number(args[0]);
  else if (action !== "status" || args.length !== 0) return usage();
  if (!accountId?.trim() || accountId.startsWith("--") || (threshold !== undefined && threshold !== null && threshold > 100)) return usage();
  const base = await resolveBaseUrl(deps);
  if (!base) return wantsJson ? accountJsonFailure(null) : proxyUnreachable();
  const response = action === "status"
    ? await apiJson(deps, base, "GET", `/api/oauth/accounts?provider=${provider}`)
    : await apiJson(deps, base, "PUT", "/api/oauth/accounts/auto-switch", { provider, accountId, threshold });
  if (response.status === 0) return wantsJson ? accountJsonFailure(null) : proxyUnreachable(response.transportError);
  if (response.status !== 200) return wantsJson ? accountJsonFailure(response.status) : apiError(response.json, "failed to update account threshold", response.status);
  if (!response.json || typeof response.json !== "object" || Array.isArray(response.json)) return wantsJson ? accountJsonFailure(null) : apiError({}, "invalid account threshold response", 400);
  const result = action === "status"
    ? (Array.isArray(response.json.accounts) ? response.json.accounts : []).find((row: { id?: string } | null) => row?.id === accountId)
    : response.json;
  if (!result || typeof result !== "object") return reportAccountSelectorError("not_found", "account not found", wantsJson);
  if (!Object.hasOwn(result, "autoSwitchThresholdOverride")) return wantsJson ? accountJsonFailure(null) : apiError({}, "proxy does not support Anthropic account thresholds; upgrade and restart it", 400);
  const validPercent = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
  if ((result.autoSwitchThresholdOverride !== null && !validPercent(result.autoSwitchThresholdOverride))
    || !validPercent(result.effectiveAutoSwitchThreshold)) return wantsJson ? accountJsonFailure(null) : apiError({}, "invalid account threshold response", 400);
  const responseProvider = action === "status" ? response.json.provider : result.provider;
  if ((provider === "anthropic2" || responseProvider !== undefined) && responseProvider !== provider) return wantsJson ? accountJsonFailure(null) : apiError({}, "invalid account threshold identity", 400);
  if (action !== "status" && (provider === "anthropic2" || result.accountId !== undefined) && result.accountId !== accountId) return wantsJson ? accountJsonFailure(null) : apiError({}, "invalid account threshold identity", 400);
  const payload = { provider, accountId, autoSwitchThresholdOverride: result.autoSwitchThresholdOverride,
    effectiveAutoSwitchThreshold: result.effectiveAutoSwitchThreshold };
  if (wantsJson) console.log(JSON.stringify(payload, null, 2));
  else console.log(`auto-switch: ${payload.autoSwitchThresholdOverride === null ? "inherited" : "custom"} (${payload.effectiveAutoSwitchThreshold === 0 ? "usage-based switching disabled" : `${payload.effectiveAutoSwitchThreshold}%`})`);
  return 0;
}
