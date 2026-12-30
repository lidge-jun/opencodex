/** Matches a request against the tables in src/protocols/management-write-compatibility.ts. */
import {
  CLEANUP_WRITES, FIELDS_MISSING_FROM_LEGACY, READ_ONLY_POSTS, SESSION_WRITES, WRITES_MISSING_FROM_LEGACY, type RouteRow,
} from "../../src/protocols/management-write-compatibility";

import type { ApiPlane } from "./api-targets";

/** A management request about to be sent, described for the version guard. */
export interface ManagementWrite {
  plane: ApiPlane;
  method: string;
  /** Path below the plane's base URL. */
  path: string;
  /** Only the provider selector is needed. Keep the rest of the query private. */
  queryProvider?: string;
  /** The JSON text of the request, when it has one. */
  body?: string;
  signal?: AbortSignal;
  /** False for Desktop operations: checking the server must not renew their session. */
  renewSession?: boolean;
}

function bodyFields(body: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body ?? "null");
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function pathMatches(pattern: string, path: string): boolean {
  const expected = pattern.split("/");
  const actual = path.replace(/\/+$/, "").split("/");
  return expected.length === actual.length
    && expected.every((part, index) => part.startsWith("{") ? actual[index] !== "" : part === actual[index]);
}

function listed(rows: readonly RouteRow[], method: string, path: string): boolean {
  return rows.some(([rowMethod, pattern]) => rowMethod === method && pathMatches(pattern, path));
}

/** True for a request that changes something on the server and so depends on its version. */
export function isVersionedWrite(method: string, path: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  return !listed(READ_ONLY_POSTS, method, path) && !listed(SESSION_WRITES, method, path);
}

/** True for a write a closing page may send with the build it was checked against instead of a session. */
export function isCleanupWrite(method: string, path: string): boolean {
  return listed(CLEANUP_WRITES, method, path);
}

/** The route, provider, or JSON body value came after v2.100.38. */
export function isMissingFromLegacy(method: string, path: string, body?: string, queryProvider?: string): boolean {
  if (listed(WRITES_MISSING_FROM_LEGACY, method, path)) return true;
  const limits = FIELDS_MISSING_FROM_LEGACY.filter(([rowMethod, pattern]) => rowMethod === method && pathMatches(pattern, path));
  if (limits.length === 0) return false;
  const fields = bodyFields(body);
  return limits.some(([, , field, values]) =>
    (field === "provider" && queryProvider !== undefined && values?.includes(queryProvider)) ||
    Object.hasOwn(fields, field) && (values === undefined || values.includes(fields[field] as string)));
}
