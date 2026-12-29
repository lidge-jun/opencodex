export const REQUEST_OWNED_AFFINITY_KEY_PREFIX = "request-owned:v1:";

/** Identify namespace keys that must remain process-local. */
export function isRequestOwnedAffinityKey(value: string): boolean {
  return value.startsWith(REQUEST_OWNED_AFFINITY_KEY_PREFIX);
}
