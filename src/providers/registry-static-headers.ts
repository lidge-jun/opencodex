import type { OcxProviderConfig } from "../types";
import type { ProviderRegistryEntry } from "./registry/types";

/**
 * A row's headers without its registry `staticHeaders`, for a row whose transport no longer matches
 * the registry entry.
 */
export function withoutRegistryStaticHeaderCopies(
  entry: Readonly<Pick<ProviderRegistryEntry, "staticHeaders" | "baseUrl">> | undefined,
  row: Readonly<Pick<OcxProviderConfig, "baseUrl" | "headers">>,
): Record<string, string> | undefined {
  const headers = row.headers;
  if (!entry?.staticHeaders || !headers) return headers;
  if (sameOrigin(entry.baseUrl, row.baseUrl || entry.baseUrl)) return headers;
  const owned = new Set(Object.keys(entry.staticHeaders).map(name => name.toLowerCase()));
  const kept = Object.entries(headers).filter(([name]) => !owned.has(name.toLowerCase()));
  if (kept.length === Object.keys(headers).length) return headers;
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

function sameOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.protocol === right.protocol && left.hostname === right.hostname && left.port === right.port;
  } catch {
    return false;
  }
}
