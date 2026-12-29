/**
 * Server projection of the OpenAI API prepaid balance (#10201).
 *
 * OpenAI documents no endpoint or header that reports a remaining prepaid balance. The documented
 * organization cost and spend-limit endpoints need an Admin key and report spend, and the
 * dashboard's own billing paths are undocumented. No request is made to any of them, so the normal
 * state is `unavailable` with `no_balance_source`. An amount appears only when a quota reader
 * publishes a `creditsUsd` reading for this provider at the official OpenAI origin.
 */
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { providerHasStoredApiKey } from "../api-keys";
import { listPassiveKeyOrganizations } from "../passive-key-observation";
import { resolveProviderHeaderValue } from "../provider-header-resolve";
import type { ProviderQuotaReport } from "../quota/report-cache";
import {
  OPENAI_BILLING_OVERVIEW_URL,
  OPENAI_PREPAID_PROVIDER_ID,
  parseOpenAiOrganizationId,
  type OpenAiPrepaidBalance,
} from "./openai-prepaid-balance";

/** A gateway configured under this provider id bills elsewhere, so OpenAI billing does not describe it. */
function billsOpenAiOrganization(provider: OcxProviderConfig | undefined): provider is OcxProviderConfig {
  if (!provider || provider.disabled === true || (provider.authMode ?? "key") !== "key") return false;
  try {
    const url = new URL(provider.baseUrl);
    return url.origin === "https://api.openai.com" && !url.username && !url.password && providerHasStoredApiKey(provider);
  } catch {
    return false;
  }
}

/**
 * The organization an explicit `OpenAI-Organization` request header asks OpenAI to bill.
 *
 * The header can name any environment variable by mistake and the identifier is displayed, so only
 * OpenAI's own `org-` form is accepted here. An identifier OpenAI returned itself needs no such check.
 */
function configuredOrganization(provider: OcxProviderConfig): string | undefined {
  const entry = Object.entries(provider.headers ?? {}).find(([name]) => name.toLowerCase() === "openai-organization");
  // Resolve `${NAME}` as the transport does, so both spellings name the organization actually billed.
  const value = typeof entry?.[1] === "string" ? parseOpenAiOrganizationId(resolveProviderHeaderValue(entry[1])) : undefined;
  return value && /^org-[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
}

function organizationIdentity(
  config: OcxConfig,
  provider: OcxProviderConfig,
): Pick<OpenAiPrepaidBalance, "organizationId" | "organizationKeyCount"> {
  const keys = listPassiveKeyOrganizations(config, OPENAI_PREPAID_PROVIDER_ID);
  const observed = keys.find(key => key.active)?.organizationId;
  if (observed) {
    return { organizationId: observed, organizationKeyCount: keys.filter(key => key.organizationId === observed).length };
  }
  // The header names an organization but does not prove which keys share it, so it carries no count.
  const configured = configuredOrganization(provider);
  return configured ? { organizationId: configured } : {};
}

/**
 * The balance row for `openai-apikey`, or undefined when OpenAI does not bill this provider.
 * `withholdOrganization` is for reads from another device (Remote Link Child, Hub client): they may
 * see the balance state but not which organization owns it.
 */
export function projectOpenAiPrepaidBalance(
  config: OcxConfig,
  reports: readonly ProviderQuotaReport[],
  options: { withholdOrganization?: boolean } = {},
): OpenAiPrepaidBalance | undefined {
  const provider = config.providers[OPENAI_PREPAID_PROVIDER_ID];
  if (!billsOpenAiOrganization(provider)) return undefined;
  const base = {
    provider: OPENAI_PREPAID_PROVIDER_ID,
    billingUrl: OPENAI_BILLING_OVERVIEW_URL,
    ...(options.withholdOrganization ? {} : organizationIdentity(config, provider)),
  } as const;
  const report = reports.find(item => item.provider === OPENAI_PREPAID_PROVIDER_ID);
  if (!report) return { ...base, status: "unavailable", reason: "no_balance_source" };
  const credits = report.quota.creditsUsd;
  const updatedAt = report.quota.updatedAt;
  // An unlimited entitlement carries a filler zero, which is not a measured prepaid balance.
  if (!credits || credits.unlimited === true || !Number.isFinite(credits.remaining)
    || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return { ...base, status: "unavailable", reason: "not_reported" };
  }
  return { ...base, status: "available", currency: "USD", remaining: credits.remaining, updatedAt };
}
