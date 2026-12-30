import type { ResetNearQuota } from "../../routing/machine-weighted-routing";
import type { AnthropicInstanceId } from "../anthropic-instance-id";
import type { ProviderQuota } from "../quota-types";

interface QuotaState {
  readonly getCachedProviderAccountQuota: (provider: string, accountId: string) => ProviderQuota | null;
  readonly getAnthropicResetNearQuota: (instance: AnthropicInstanceId, accountId: string, now: number) => ResetNearQuota | null;
}

let state: QuotaState | undefined;

export function registerQuotaState(readers: QuotaState): void {
  state = readers;
}

export function getCachedProviderAccountQuota(provider: string, accountId: string): ProviderQuota | null {
  return state?.getCachedProviderAccountQuota(provider, accountId) ?? null;
}

export function getAnthropicResetNearQuota(instance: AnthropicInstanceId, accountId: string, now: number): ResetNearQuota | null {
  return state?.getAnthropicResetNearQuota(instance, accountId, now) ?? null;
}
