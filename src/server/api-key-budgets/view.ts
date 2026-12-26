/**
 * The policy part of an API key as management and the key holder read it: status, scope,
 * lifecycle and live budget state. Never includes key material.
 */
import type { OcxApiKeyEntry } from "../../types";
import { apiKeyStatus, type ApiKeyStatus } from "./policy";
import { apiKeyBudgetStatuses, type ApiKeyBudgetStatus } from "./runtime";

export interface ApiKeyPolicyView {
  status: ApiKeyStatus;
  allowedProviders?: string[];
  allowedModels?: string[];
  allowMeteredComboTargets?: true;
  disabled?: true;
  expiresAt?: string;
  budgets?: ApiKeyBudgetStatus[];
}

export function apiKeyPolicyView(entry: OcxApiKeyEntry, now = Date.now()): ApiKeyPolicyView {
  return {
    status: apiKeyStatus(entry, now),
    // Scope is metadata, not secret: an operator has to be able to read what a key may reach
    // without minting a replacement to find out.
    ...(entry.allowedProviders ? { allowedProviders: [...entry.allowedProviders] } : {}),
    ...(entry.allowedModels ? { allowedModels: [...entry.allowedModels] } : {}),
    ...(entry.allowMeteredComboTargets === true ? { allowMeteredComboTargets: true as const } : {}),
    ...(entry.disabled === true ? { disabled: true as const } : {}),
    ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
    ...(entry.budgets?.length ? { budgets: apiKeyBudgetStatuses(entry, now) } : {}),
  };
}

