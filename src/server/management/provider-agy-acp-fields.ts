/**
 * Management fields that exist only on an Antigravity CLI (ACP) provider row.
 *
 * PATCH does not run the config schema, so each value is checked here. Turning the restriction on
 * is also checked against the saved combos and automatic selectors: a later load would drop the
 * ones that name this provider, so the save is refused while they are still in place.
 */
import { agyAcpConfigIssues, isAgyAcpProvider } from "../../config/schema/agy-acp-references";
import { ACCOUNT_POOL_STRATEGIES, DEFAULT_ACCOUNT_POOL_STRATEGY, isAccountPoolStrategy } from "../../providers/account-pool/selector";
import type { OcxConfig, OcxProviderConfig } from "../../types";

const BOOLEAN_FIELDS = ["restrictToLocalInteractive", "quotaPolling"] as const satisfies readonly (keyof OcxProviderConfig)[];

/** Operator settings a same-name provider save keeps when the request omits them. */
export const AGY_ACP_CARRY_FIELDS = [...BOOLEAN_FIELDS, "accountPoolStrategy"] as const satisfies readonly (keyof OcxProviderConfig)[];

export function applyAgyAcpPatchFields(
  name: string, next: OcxProviderConfig, rawBody: Record<string, unknown>, config: OcxConfig,
): { touched: boolean } | { error: string } {
  const submitted = AGY_ACP_CARRY_FIELDS.filter(field => Object.hasOwn(rawBody, field));
  if (submitted.length === 0) return { touched: false };
  if (!isAgyAcpProvider(name, next)) return { error: `${submitted[0]} is valid only for an Antigravity CLI (ACP) provider` };
  for (const field of BOOLEAN_FIELDS) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) delete next[field];
    else if (typeof value === "boolean") next[field] = value;
    else return { error: `${field} must be a boolean or null` };
  }
  if (Object.hasOwn(rawBody, "accountPoolStrategy")) {
    const value = rawBody.accountPoolStrategy;
    if (value === null) delete next.accountPoolStrategy;
    else if (isAccountPoolStrategy(value)) next.accountPoolStrategy = value;
    else return { error: `accountPoolStrategy must be one of: ${ACCOUNT_POOL_STRATEGIES.join(", ")}, or null` };
  }
  if (rawBody.restrictToLocalInteractive === true) {
    const issue = agyAcpConfigIssues({ ...config, providers: { ...config.providers, [name]: next } })
      .find(({ path }) => path[0] !== "providers" && path[0] !== "customModels");
    if (issue) return { error: `${issue.path.join(".")}: ${issue.message} Remove it before restricting the provider.` };
  }
  return { touched: true };
}

/** The effective values the provider list reports; empty for every other adapter. */
export function agyAcpProviderFields(name: string, provider: OcxProviderConfig) {
  return isAgyAcpProvider(name, provider)
    ? {
        restrictToLocalInteractive: provider.restrictToLocalInteractive === true, quotaPolling: provider.quotaPolling !== false,
        accountPoolStrategy: provider.accountPoolStrategy ?? DEFAULT_ACCOUNT_POOL_STRATEGY,
      }
    : {};
}
