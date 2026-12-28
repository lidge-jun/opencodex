/**
 * Contract for the OpenAI API prepaid credit balance (#10201).
 *
 * Shared by the proxy, the CLI and the dashboard, so it holds no server imports. It describes the
 * platform.openai.com organization balance that funds `openai-apikey`, and never ChatGPT or Codex
 * credits, rate limits, or an amount derived from local usage.
 *
 * The two states are separate shapes: an unavailable balance has no amount field, so a consumer
 * cannot read a missing balance as $0.
 */
import { parseQuotaUnknownReason, type QuotaUnknownReason } from "../quota-types";

export const OPENAI_PREPAID_PROVIDER_ID = "openai-apikey";
export const OPENAI_BILLING_OVERVIEW_URL = "https://platform.openai.com/settings/organization/billing/overview";

interface OpenAiPrepaidBalanceBase {
  provider: typeof OPENAI_PREPAID_PROVIDER_ID;
  billingUrl: typeof OPENAI_BILLING_OVERVIEW_URL;
  /** Organization that owns the balance of the active key, when known. Keys that share it share the funds. */
  organizationId?: string;
  /** Unpaused keys whose own responses named `organizationId`, including the active key. */
  organizationKeyCount?: number;
}

export interface OpenAiPrepaidBalanceAvailable extends OpenAiPrepaidBalanceBase {
  status: "available";
  currency: "USD";
  /** Remaining USD exactly as the balance source reported it. */
  remaining: number;
  /** Last successful balance read (epoch ms). Rate-limit observations never move it. */
  updatedAt: number;
}

export interface OpenAiPrepaidBalanceUnavailable extends OpenAiPrepaidBalanceBase {
  status: "unavailable";
  reason: QuotaUnknownReason;
}

export type OpenAiPrepaidBalance = OpenAiPrepaidBalanceAvailable | OpenAiPrepaidBalanceUnavailable;

/** Accept one bounded organization identifier; anything else is unknown. */
export function parseOpenAiOrganizationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) ? id : undefined;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
/** The largest epoch ms a Date can represent; formatting anything later throws. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** Narrow a wire value. A malformed amount or timestamp is rejected, never repaired to zero. */
export function parseOpenAiPrepaidBalance(raw: unknown): OpenAiPrepaidBalance | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (row.provider !== OPENAI_PREPAID_PROVIDER_ID) return undefined;
  const organizationId = parseOpenAiOrganizationId(row.organizationId);
  const keyCount = row.organizationKeyCount;
  const base: OpenAiPrepaidBalanceBase = {
    provider: OPENAI_PREPAID_PROVIDER_ID,
    // A link target is never taken from the wire.
    billingUrl: OPENAI_BILLING_OVERVIEW_URL,
    ...(organizationId ? { organizationId } : {}),
    ...(organizationId && Number.isSafeInteger(keyCount) && (keyCount as number) > 0
      ? { organizationKeyCount: keyCount as number } : {}),
  };
  if (row.status === "available") {
    if (row.currency !== "USD" || !finite(row.remaining) || !finite(row.updatedAt)
      || row.updatedAt <= 0 || row.updatedAt > MAX_DATE_MS) return undefined;
    return { ...base, status: "available", currency: "USD", remaining: row.remaining, updatedAt: row.updatedAt };
  }
  if (row.status !== "unavailable") return undefined;
  return { ...base, status: "unavailable", reason: parseQuotaUnknownReason(row.reason) ?? "not_reported" };
}
