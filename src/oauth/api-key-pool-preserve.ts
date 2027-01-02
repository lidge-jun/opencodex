import type { OcxProviderConfig } from "../types";
import { apiKeyPoolEntryId, sanitizeApiKeyValue } from "../providers/api-keys";
import { accountPauseDetailsSchema } from "../config/schema/account-auto-pause";

function preservableApiKeyPool(value: unknown): NonNullable<OcxProviderConfig["apiKeyPool"]> | undefined {
  if (!Array.isArray(value)) return undefined;
  const pool: NonNullable<OcxProviderConfig["apiKeyPool"]> = [];
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const candidate = entry as Record<string, unknown>;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const key = sanitizeApiKeyValue(candidate.key);
    if (!id || !key || ids.has(id) || keys.has(key)) continue;
    const label = typeof candidate.label === "string" ? candidate.label : undefined;
    const addedAt = typeof candidate.addedAt === "number" && Number.isFinite(candidate.addedAt)
      ? candidate.addedAt
      : undefined;
    const details = accountPauseDetailsSchema.safeParse(candidate.pauseDetails);
    ids.add(id);
    keys.add(key);
    pool.push({
      id,
      key,
      ...(label !== undefined ? { label } : {}),
      ...(addedAt !== undefined ? { addedAt } : {}),
      ...(typeof candidate.disabled === "boolean" ? { disabled: candidate.disabled } : {}),
      ...(typeof candidate.pauseRevision === "string" ? { pauseRevision: candidate.pauseRevision } : {}),
      ...(details.success ? { pauseDetails: details.data } : {}),
    });
  }
  // Retain paused slots too: their metadata and credentials are needed for explicit resume.
  return pool.length > 0 ? pool : undefined;
}

export function retainStoredApiKey(next: OcxProviderConfig, existing: OcxProviderConfig): void {
  // Retain stored key billing intent without resolving env references in the login process.
  // An explicit OAuth choice stays OAuth even when usable key material is retained.
  // Shared sanitizeApiKeyValue trim / no-CRLF checks from api-key pool writes.
  let storedApiKey = sanitizeApiKeyValue(existing.apiKey);
  const storedApiKeyPool = preservableApiKeyPool(existing.apiKeyPool);
  // Retain all-paused pools without activating any paused credential during login.
  if (storedApiKeyPool?.some(entry => entry.key === storedApiKey && entry.disabled)) storedApiKey = undefined;
  if (storedApiKey === undefined) storedApiKey = storedApiKeyPool?.find(entry => !entry.disabled)?.key;
  if (storedApiKeyPool) next.apiKeyPool = storedApiKeyPool;
  if (storedApiKey !== undefined) {
    const pool = storedApiKeyPool ? [...storedApiKeyPool] : [];
    // Keep routing and listProviderApiKeys in sync: never leave a hidden active key that
    // is absent from the pool (listing would fall back to pool[0] as "active").
    if (!pool.some(entry => entry.key === storedApiKey)) {
      pool.push({ id: apiKeyPoolEntryId(storedApiKey), key: storedApiKey });
    }
    next.apiKey = storedApiKey;
    next.apiKeyPool = pool;
    const previousModeAllowsKey = existing.authMode === "key" || existing.authMode === undefined;
    if (previousModeAllowsKey) next.authMode = "key";
  }
}
