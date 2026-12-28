/**
 * How the dashboard treats each management write when the server is another version.
 *
 * Paths use the pattern spelling of src/server/management/route-registry.ts. A test compares both
 * tables with that registry and with the writes v2.100.38 had, so a new write route fails the test
 * until it is listed in WRITES_MISSING_FROM_LEGACY.
 */
type RouteRow = readonly [method: string, path: string];

/** POST routes that only compute or show something. They stay available on a read-only page. */
export const READ_ONLY_POSTS: readonly RouteRow[] = [
  ["POST", "/api/injection-model/suggest"],
  ["POST", "/api/codex-agent-roles/auto-assign"],
  ["POST", "/api/codex-agent-roles/history/restore/preview"],
  ["POST", "/api/client-integrations/aside/profiles/{profileId}/preview"],
  ["POST", "/api/client-integrations/preview"],
  ["POST", "/api/client-integrations/restore/preview"],
  ["POST", "/api/client-integrations/commandcode/restore/preview"],
  ["POST", "/api/keys/reveal"],
  ["POST", "/api/oauth/accounts/probe"],
  ["POST", "/api/protocols/plan"],
];

/** Signing in and out has to work on every version. Neither changes the configuration. */
export const SESSION_WRITES: readonly RouteRow[] = [
  ["POST", "/api/session/remember"],
  ["POST", "/api/session/logout"],
];

/**
 * Writes v2.100.38 does not have. That release is the last one without
 * GET /api/system/capabilities, so an older server is offered only what it had.
 */
export const WRITES_MISSING_FROM_LEGACY: readonly RouteRow[] = [
  ["POST", "/api/codex-app-server/accounts"],
  ["POST", "/api/grok-acp/accounts"],
  ["POST", "/api/grok-legacy-oauth/login"],
  ["POST", "/api/claude-cli/accounts"],
  ["DELETE", "/api/claude-cli/accounts"],
  ["PUT", "/api/claude-cli/accounts/settings"],
  ["POST", "/api/claude-cli/accounts/refresh-quota"],
  ["PUT", "/api/feature-safety"],
  ["POST", "/api/vibe-acp/accounts"],
  ["PUT", "/api/vibe-acp/settings"],
  ["POST", "/api/client-integrations/recover"],
  ["POST", "/api/client-integrations/aside/profiles/{profileId}/recover"],
];

/**
 * Fields and values that v2.100.38 does not know on routes it does have. It ignores or rejects them,
 * and either way the change the user asked for is lost. Without values the field itself is new.
 */
const FIELDS_MISSING_FROM_LEGACY: readonly (readonly [method: string, path: string, field: string, values?: readonly string[]])[] = [
  ["PATCH", "/api/providers", "restrictToLocalInteractive"],
  ["PATCH", "/api/providers", "quotaPolling"],
  ["PATCH", "/api/providers", "accountPoolStrategy"],
  ["PUT", "/api/pool/settings", "strategy", ["sticky-cache"]],
  ["POST", "/api/antigravity-acp/accounts", "action", ["relogin", "cancel_relogin"]],
];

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

/** The route, or something in the JSON body, came after v2.100.38. */
export function isMissingFromLegacy(method: string, path: string, body?: string): boolean {
  if (listed(WRITES_MISSING_FROM_LEGACY, method, path)) return true;
  const limits = FIELDS_MISSING_FROM_LEGACY.filter(([rowMethod, pattern]) => rowMethod === method && pathMatches(pattern, path));
  if (limits.length === 0) return false;
  const fields = bodyFields(body);
  return limits.some(([, , field, values]) =>
    Object.hasOwn(fields, field) && (values === undefined || values.includes(fields[field] as string)));
}
