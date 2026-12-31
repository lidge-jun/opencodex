/**
 * How the dashboard treats each management write when the server is another version. This is
 * reference data: a route listed here is not necessarily one the dashboard calls. It lives outside
 * gui/src because the CLI parity tests read every /api path there as a dashboard request.
 *
 * Paths use the pattern spelling of src/server/management/route-registry.ts.
 * gui/tests/management-write-routes.test.ts compares the route tables with that registry and with the
 * writes v2.100.38 had, so a new write route fails the test until it is listed in
 * WRITES_MISSING_FROM_LEGACY.
 */
export type RouteRow = readonly [method: string, path: string];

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
 * Writes that only end something the server process keeps in memory. A server started since has
 * nothing of this page's to end, so a closing page may send them even when no session proves that the
 * process is the one that was checked.
 */
export const CLEANUP_WRITES: readonly RouteRow[] = [
  ["POST", "/api/oauth/login/cancel"],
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
  ["POST", "/api/combos/verify"],
  ["POST", "/api/client-integrations/recover"],
  ["POST", "/api/client-integrations/aside/profiles/{profileId}/recover"],
  ["PUT", "/api/colab/client"],
  ["DELETE", "/api/colab/client"],
  ["PUT", "/api/colab/settings"],
  ["POST", "/api/colab/run"],
  ["POST", "/api/colab/runtimes"],
  ["DELETE", "/api/colab/runtimes/{id}"],
  ["DELETE", "/api/colab/agent/runtimes/{id}"],
  ["PUT", "/api/colab/runtimes/{id}/files"],
  ["POST", "/api/colab/jobs/{id}"],
  ["PUT", "/api/colab/clients/{client}"],
  ["DELETE", "/api/colab/clients/{client}"],
];

/**
 * Fields and values that v2.100.38 does not know on routes it does have. It ignores or rejects them,
 * and either way the change the user asked for is lost. Without values the field itself is new.
 */
export const FIELDS_MISSING_FROM_LEGACY: readonly (readonly [method: string, path: string, field: string, values?: readonly string[]])[] = [
  ["PATCH", "/api/providers", "restrictToLocalInteractive"],
  ["PATCH", "/api/providers", "quotaPolling"],
  ["PATCH", "/api/providers", "accountPoolStrategy"],
  ["PUT", "/api/pool/settings", "strategy", ["sticky-cache"]],
  ["POST", "/api/antigravity-acp/accounts", "action", ["relogin", "cancel_relogin"]],
  ["POST", "/api/oauth/login", "provider", ["google-colab"]],
  ["POST", "/api/oauth/login/code", "provider", ["google-colab"]],
  ["PUT", "/api/oauth/accounts/active", "provider", ["google-colab"]],
  ["DELETE", "/api/oauth/accounts", "provider", ["google-colab"]],
  ["POST", "/api/oauth/logout", "provider", ["google-colab"]],
];
