import { quotaUnknownReasonText } from "./account-key-quota";
import { parseOpenAiPrepaidBalance } from "../providers/quota-unified/openai-prepaid-balance";

/** One human line for the OpenAI API balance in `ocx provider quota`; undefined when the proxy sent none. */
export function openAiPrepaidBalanceLine(raw: unknown): string | undefined {
  const balance = parseOpenAiPrepaidBalance(raw);
  if (!balance) return undefined;
  const keys = balance.organizationKeyCount;
  const organization = balance.organizationId
    ? `; organization ${balance.organizationId}${keys !== undefined && keys > 1 ? ` (shared by ${keys} keys)` : ""}`
    : "";
  const state = balance.status === "available"
    ? `${balance.remaining < 0 ? "-" : ""}$${Math.abs(balance.remaining).toFixed(2)} remaining; updated ${new Date(balance.updatedAt).toISOString()}`
    : `UNKNOWN (${quotaUnknownReasonText(balance.reason)})`;
  return `${balance.provider}: prepaid balance ${state}${organization}; billing: ${balance.billingUrl}`;
}
