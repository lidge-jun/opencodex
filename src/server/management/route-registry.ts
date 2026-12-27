/**
 * Declared inventory of every reachable management route.
 *
 * DECLARED, not harvested. A grep cannot see this surface: some routes are registered
 * through a regex, an `endsWith`, a `pathname.slice`, a prefix decode, a path constant, or a
 * negated `pathname !== "…"` guard, and two of those are live routes whose only textual
 * trace is the negated form. For `GET /api/storage` an equality scan finds solely the dead
 * shadowed copy in `logs-usage-routes.ts` and never the live one.
 *
 * This module is pure DATA and must stay that way. It is imported by
 * `src/server/management-api.ts`, which `tests/lab/core-lab-boundary.test.ts` protects: a user
 * with one provider and no Lab must execute no Lab code. Route paths are strings, so
 * declaring `/api/lab/status` here creates no module edge. Never import a handler, and
 * never import anything from `src/lab/`. The `module` field names the owning file as text
 * for exactly this reason.
 *
 * Reconciliation lives in `tests/server/management-route-registry.test.ts`, which resolves
 * `(method, path)` pairs from source and fails loudly on a route whose method it cannot
 * determine. Adding a route without declaring it here fails that test.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

/**
 * Why a route has no CLI verb. Every value is a claim about the route that a reviewer
 * can check, not a way to quiet the parity test.
 */
export type ExemptionReason =
  /** Invalidates dashboard state; the CLI reads the underlying resource directly. */
  | "gui-invalidation"
  /** Requires a dashboard browser session. Includes the user-consent star boundary. */
  | "session-only"
  /** Opens a browser view; data operations remain independently CLI-addressable. */
  | "browser-navigation"
  /** Always answers a fixed refusal, such as 405 or a retired workflow's 403; there is nothing to drive. */
  | "disabled"
  /** Gated on a process-scoped capability principal, not an operator action. */
  | "capability-principal"
  /** A test seam, not an operator capability. */
  | "test-seam"
  /** The CLI reaches the same data through a local transport instead of HTTP. */
  | "local-transport"
  /** Machine scrape target whose HTTP exposition is the operator contract. */
  | "scrape-target"
  /** Older clients use this alias; the current CLI drives its declared replacement. */
  | "compatibility-alias"
  /**
   * An interactive-only preview that lacks a supported terminal confirmation workflow.
   * Named CLI preview/commit workflows are operational capabilities, not this exemption.
   */
  | "interactive-preview"
  /** Unreachable in the live dispatch order; delete rather than expose. */
  | "dead"
  /** Desktop shell internal display-state POST; the CLI has no app updater state to publish. */
  | "desktop-internal"
  /** Dashboard-only discovery for an interaction the CLI does not expose. */
  | "gui-only"
  /**
   * A verb is owed but belongs to a later work-phase. BOUNDED: requires `owner` and
   * `ownerDoc`, and the parity test asserts that tracked doc exists and names the route.
   * The doc is deliberately a repository file rather than the goalplan, which is
   * gitignored -- a test reading machine-local state passes here and finds nothing in CI.
   */
  | "deferred-verb";

export interface RouteExemption {
  readonly reason: ExemptionReason;
  /** Free text; required, because an exemption nobody justified is how a gate erodes. */
  readonly why: string;
  /** Work-phase that owes the verb. Required for `deferred-verb`. */
  readonly owner?: string;
  /** Tracked doc naming the route. Required for `deferred-verb`. */
  readonly ownerDoc?: string;
}

/** How a route is registered, for routes an equality scan cannot see. */
export type NonLiteralMechanism =
  | "negated-guard"
  | "path-constant"
  | "prefix-decode"
  | "slice"
  | "ends-with"
  | "regex";

export interface ManagementRoute {
  readonly method: HttpMethod;
  readonly path: string;
  /** Owning source file, repo-relative without the `src/` prefix or `.ts` suffix. */
  readonly module: string;
  readonly mutates: boolean;
  /** Set when the route is not recoverable from an equality scan of its own file. */
  readonly mechanism?: NonLiteralMechanism;
  readonly exempt?: RouteExemption;
}


/** Every reachable management route. */
export const MANAGEMENT_ROUTES: readonly ManagementRoute[] = [
  // server/management-api
  { method: "GET", path: "/api/stop", module: "server/management-api", mutates: false },
  { method: "POST", path: "/api/stop", module: "server/management-api", mutates: true },
  // codex/auth-api
  { method: "GET", path: "/api/codex-auth/preserve-signed-in", module: "codex/auth-api/routes", mutates: false },
  { method: "PUT", path: "/api/codex-auth/preserve-signed-in", module: "codex/auth-api/routes", mutates: true },
  { method: "DELETE", path: "/api/codex-auth/accounts", module: "codex/auth-api/routes", mutates: true },
  { method: "GET", path: "/api/codex-auth/accounts", module: "codex/auth-api/routes", mutates: false },
  { method: "GET", path: "/api/codex-auth/accounts/use-remaining", module: "codex/auth-api/routes", mutates: false },
  { method: "PUT", path: "/api/codex-auth/accounts/use-remaining", module: "codex/auth-api/routes", mutates: true },
  { method: "GET", path: "/api/codex-auth/active", module: "codex/auth-api/routes", mutates: false },
  { method: "GET", path: "/api/codex-auth/login-status", module: "codex/auth-api/routes", mutates: false },
  { method: "GET", path: "/api/codex-auth/quota", module: "codex/auth-api/routes", mutates: false, exempt: { reason: "deferred-verb", why: "Returns the raw stored quota snapshot by account id with no upstream call. ocx account list shows a filtered projection for configured accounts, and no command prints the snapshot.", owner: "CLI parity slices 2-10", ownerDoc: "devlog/_plan/261227_cli_gui_parity/020_followups.md" } },
  { method: "GET", path: "/api/codex-auth/quota/history", module: "codex/auth-api/routes", mutates: false },
  { method: "GET", path: "/api/codex-auth/quota/pool-windows", module: "codex/auth-api/routes", mutates: false },
  { method: "GET", path: "/api/codex-auth/low-quota-events", module: "server/management/low-quota-routes", mutates: false, exempt: { reason: "deferred-verb", why: "The authenticated event history is an operator diagnostic with no CLI verb yet.", owner: "rt5 low-quota", ownerDoc: "structure/gui-and-management-api.md" } },
  { method: "GET", path: "/api/codex-auth/reset-credits", module: "codex/auth-api/routes", mutates: false },
  { method: "PATCH", path: "/api/codex-auth/pool-strategy", module: "codex/auth-api/routes", mutates: true, exempt: { reason: "compatibility-alias", why: "Handled by the same branch as PUT on this path, which PUT /api/pool/settings replaced. The CLI strategy and sticky commands send PUT /api/pool/settings." } },
  { method: "POST", path: "/api/codex-auth/accounts", module: "codex/auth-api/routes", mutates: true, exempt: { reason: "disabled", why: "Manual account import is retired: the handler always answers 403 manual_import_disabled. ocx account login adds a pool account." } },
  { method: "POST", path: "/api/codex-auth/accounts/clear-cooldown", module: "codex/auth-api/routes", mutates: true },
  { method: "POST", path: "/api/codex-auth/accounts/refresh", module: "codex/auth-api/routes", mutates: true },
  // codex/main-device-reauth-api (#3898): the native-main device reauth namespace;
  // /api/codex-auth/login stays pool-only and keeps rejecting __main__.
  { method: "POST", path: "/api/codex-auth/main/reauth-device", module: "codex/main-device-reauth-api", mutates: true },
  { method: "GET", path: "/api/codex-auth/main/reauth-device", module: "codex/main-device-reauth-api", mutates: false },
  { method: "DELETE", path: "/api/codex-auth/main/reauth-device", module: "codex/main-device-reauth-api", mutates: true },
  { method: "POST", path: "/api/codex-auth/login", module: "codex/auth-api/routes", mutates: true },
  { method: "POST", path: "/api/codex-auth/login/cancel", module: "codex/auth-api/routes", mutates: true },
  { method: "POST", path: "/api/codex-auth/login/code", module: "codex/auth-api/routes", mutates: true },
  { method: "POST", path: "/api/codex-auth/reset-credits/consume", module: "codex/auth-api/routes", mutates: true, exempt: { reason: "session-only", why: "Spending a ChatGPT reset credit requires a human dashboard session (codex/auth-api/routes.ts consumeResetCreditRoute); the admin token is refused." } },
  { method: "POST", path: "/api/codex-auth/reset-credits/consume-confirmed", module: "codex/auth-api/routes", mutates: true, exempt: { reason: "session-only", why: "Spending a ChatGPT reset credit requires a human dashboard session (codex/auth-api/routes.ts consumeResetCreditRoute); the admin token is refused." } },
  { method: "POST", path: "/api/codex-auth/reset-credits/consume-selected", module: "codex/auth-api/routes", mutates: true, exempt: { reason: "session-only", why: "Spending a ChatGPT reset credit requires a human dashboard session (codex/auth-api/routes.ts consumeResetCreditRoute); the admin token is refused." } },
  { method: "PUT", path: "/api/codex-auth/accounts/alias", module: "codex/auth-api/routes", mutates: true },
  { method: "PUT", path: "/api/codex-auth/accounts/pause", module: "codex/auth-api/routes", mutates: true },
  { method: "PUT", path: "/api/codex-auth/accounts/pause-exhausted", module: "codex/auth-api/routes", mutates: true },
  { method: "PUT", path: "/api/codex-auth/accounts/credits", module: "codex/auth-api/routes", mutates: true },
  { method: "PUT", path: "/api/codex-auth/accounts/priority", module: "codex/auth-api/routes", mutates: true },
  { method: "PUT", path: "/api/codex-auth/active", module: "codex/auth-api/routes", mutates: true },
  { method: "PUT", path: "/api/codex-auth/auto-switch", module: "codex/auth-api/routes", mutates: true },
  { method: "PUT", path: "/api/codex-auth/failover", module: "codex/auth-api/routes", mutates: true, exempt: { reason: "deferred-verb", why: "Sets upstreamFailoverThreshold on the running proxy. Neither the dashboard nor a command sends it yet.", owner: "CLI parity slices 2-10", ownerDoc: "devlog/_plan/261227_cli_gui_parity/020_followups.md" } },
  { method: "PUT", path: "/api/codex-auth/pool-strategy", module: "codex/auth-api/routes", mutates: true, exempt: { reason: "compatibility-alias", why: "Superseded by PUT /api/pool/settings, which the CLI now drives. Kept working for existing clients and pinned by exact-body goldens in tests/server/account-pool-management-api.test.ts; no CLI verb targets it any more." } },
  // codex/native-profile-api
  { method: "GET", path: "/api/native-main-profiles", module: "codex/native-profile-api", mutates: false },
  { method: "GET", path: "/api/native-main-profiles/admission", module: "codex/native-profile-api", mutates: false, exempt: { reason: "deferred-verb", why: "Read by `ocx doctor` over its single-use local read capability; ocx doctor is not a registry verb, and no operator verb reports admission on its own yet.", owner: "native-main admission", ownerDoc: "structure/codex-home.md" } },
  { method: "GET", path: "/api/native-main-profiles/doctor", module: "codex/native-profile-api", mutates: false },
  { method: "POST", path: "/api/native-main-profiles/recover", module: "codex/native-profile-api", mutates: true },
  { method: "POST", path: "/api/native-main-profiles/register", module: "codex/native-profile-api", mutates: true },
  { method: "POST", path: "/api/native-main-profiles/stage", module: "codex/native-profile-api", mutates: true },
  { method: "POST", path: "/api/native-main-profiles/stage/cancel", module: "codex/native-profile-api", mutates: true },
  { method: "POST", path: "/api/native-main-profiles/stage/finish", module: "codex/native-profile-api", mutates: true },
  { method: "POST", path: "/api/native-main-profiles/stage/heartbeat", module: "codex/native-profile-api", mutates: true },
  { method: "POST", path: "/api/native-main-profiles/switch", module: "codex/native-profile-api", mutates: true },
  // server/management/agent-settings-routes
  { method: "GET", path: "/api/claude-code", module: "server/management/agent-settings-routes", mutates: false },
  // server/management/claude-first-party-preview-routes (catch-up 010, G-002)
  { method: "GET", path: "/api/claude-code/first-party/preview", module: "server/management/claude-first-party-preview-routes", mutates: false, exempt: { reason: "interactive-preview", why: "Preview half of the dashboard's CLI first-party switch: the dashboard shows the settings.json keys and asks before the PUT. ocx claude config set --first-party has no confirmation step to attach it to." } },
  // server/management/connection-status-routes (catch-up 010, G-001)
  { method: "GET", path: "/api/connections", module: "server/management/connection-status-routes", mutates: false, exempt: { reason: "deferred-verb", why: "The read-only Connections view is dashboard-only for now; a CLI verb that prints the same projection is owed by the client-connection follow-up.", owner: "proxy catch-up 020 (client connections CLI)", ownerDoc: "structure/clients/connections.md" } },
  { method: "GET", path: "/api/claude-code/model-defaults", module: "server/management/agent-settings-routes", mutates: false, exempt: { reason: "interactive-preview", why: "Preview half of the GUI-only Claude Code tier-default apply; the fingerprint it returns is the only input POST accepts, and no terminal confirmation workflow exists yet." } },
  { method: "POST", path: "/api/claude-code/model-defaults", module: "server/management/agent-settings-routes", mutates: true, exempt: { reason: "interactive-preview", why: "Apply half of the GUI-only Claude Code tier-default preview; it writes the shared Claude settings only for a fingerprint the dashboard preview produced." } },
  { method: "GET", path: "/api/claude-desktop", module: "server/management/agent-settings-routes", mutates: false },
  { method: "GET", path: "/api/claude-desktop/status", module: "server/management/agent-settings-routes", mutates: false },
  { method: "GET", path: "/api/codex-auth/features/default-mode-request-user-input", module: "server/management/agent-feature-routes", mutates: false },
  { method: "GET", path: "/api/effort-caps", module: "server/management/agent-settings-routes", mutates: false },
  { method: "GET", path: "/api/grok", module: "server/management/agent-settings-routes", mutates: false },
  { method: "GET", path: "/api/injection-model", module: "server/management/agent-settings-routes", mutates: false },
  { method: "POST", path: "/api/injection-model/suggest", module: "server/management/agent-settings-routes", mutates: false },
  { method: "GET", path: "/api/subagent-model-fallback", module: "server/management/agent-settings-routes", mutates: false },
  { method: "GET", path: "/api/v2", module: "server/management/agent-feature-routes", mutates: false },
  { method: "POST", path: "/api/claude-desktop/apply", module: "server/management/agent-settings-routes", mutates: true },
  { method: "POST", path: "/api/grok/apply", module: "server/management/agent-settings-routes", mutates: true },
  { method: "GET", path: "/api/grok/reset-coupons", module: "server/management/grok-coupon-routes", mutates: false },
  { method: "POST", path: "/api/grok/reset-coupons/consume", module: "server/management/grok-coupon-routes", mutates: true, exempt: { reason: "session-only", why: "Spending a Grok reset coupon requires a human dashboard session (grok-coupon-routes.ts handleGrokCouponRoutes); the admin token is refused." } },
  { method: "GET", path: "/api/anthropic/reset-grants", module: "server/management/anthropic-reset-grant-routes", mutates: false },
  { method: "POST", path: "/api/anthropic/reset-grants/consume", module: "server/management/anthropic-reset-grant-routes", mutates: true, exempt: { reason: "session-only", why: "Spending a Claude reset grant requires the gui-session principal (anthropic-reset-grant-routes.ts handleConsume); the admin token is refused." } },
  { method: "PUT", path: "/api/claude-code", module: "server/management/agent-settings-routes", mutates: true },
  { method: "PUT", path: "/api/claude-desktop", module: "server/management/agent-settings-routes", mutates: true },
  { method: "PUT", path: "/api/claude-desktop/first-party-bindings", module: "server/management/agent-settings-routes", mutates: true },
  // server/management/claude-intercept-routes
  { method: "POST", path: "/api/claude-intercept/start", module: "server/management/claude-intercept-routes", mutates: true },

  // server/management/claude-remote-routes
  { method: "GET", path: "/api/claude-remote", module: "server/management/claude-remote-routes", mutates: false, mechanism: "path-constant" },
  { method: "GET", path: "/api/claude-remote/status", module: "server/management/claude-remote-routes", mutates: false, mechanism: "path-constant" },
  { method: "POST", path: "/api/claude-remote", module: "server/management/claude-remote-routes", mutates: true, mechanism: "path-constant" },
  { method: "DELETE", path: "/api/claude-remote/{host}", module: "server/management/claude-remote-routes", mutates: true, mechanism: "prefix-decode" },

  // server/management/claude-desktop-picker-routes
  { method: "GET", path: "/api/claude-desktop/picker", module: "server/management/claude-desktop-picker-routes", mutates: false },
  { method: "PUT", path: "/api/claude-desktop/picker", module: "server/management/claude-desktop-picker-routes", mutates: true },
  { method: "GET", path: "/api/codex/desktop-compatibility/authorization", module: "server/management/desktop-authorization", mutates: false, mechanism: "path-constant", exempt: { reason: "session-only", why: "Reports Desktop scope for the current local GUI session. The credential is the browser session itself, so no CLI caller can observe it; the path constant is imported from gui-desktop-authorization.ts rather than written literally in this route file." } },
  { method: "POST", path: "/api/codex/desktop-compatibility/authorization", module: "server/management/desktop-authorization", mutates: true, mechanism: "path-constant", exempt: { reason: "session-only", why: "Spends one Desktop-purpose grant on the current local GUI session, which is consent a CLI cannot give for a browser session it does not own. The handler mints only Desktop scope and never issues pairing credentials or data keys." } },
  { method: "GET", path: "/api/codex/desktop-compatibility/certificate", module: "server/management/desktop-compatibility-routes", mutates: false, mechanism: "path-constant", exempt: { reason: "deferred-verb", owner: "codex-desktop-compatibility", ownerDoc: "structure/clients/codex-desktop.md", why: "Certificate status is available over authenticated HTTP while the desktop compatibility runtime/CLI status contract is integrated." } },
  { method: "POST", path: "/api/codex/desktop-compatibility/certificate", module: "server/management/desktop-compatibility-routes", mutates: true, mechanism: "path-constant", exempt: { reason: "session-only", why: "Certificate setup needs a local GUI session that has already consumed a Desktop-purpose grant, so a raw admin token cannot enroll or remove OS trust. A loopback session refuses every trust mutation until that step-up completes; the grant is the part no CLI verb can supply, and it widens neither pairing nor key disclosure." } },
  { method: "GET", path: "/api/codex/desktop-compatibility/runtime", module: "server/management/desktop-compatibility-runtime-routes", mutates: false, mechanism: "path-constant", exempt: { reason: "deferred-verb", owner: "codex-desktop-compatibility", ownerDoc: "structure/clients/codex-desktop.md", why: "Experimental runtime status is authenticated HTTP while the native compatibility UI and CLI contract are integrated." } },
  { method: "POST", path: "/api/codex/desktop-compatibility/runtime", module: "server/management/desktop-compatibility-runtime-routes", mutates: true, mechanism: "path-constant", exempt: { reason: "session-only", why: "Native app launch and the account-wide UI trial act on the operator's machine state and require a local GUI session with a consumed Desktop-purpose grant plus explicit confirmation; a raw admin token is refused." } },
  { method: "GET", path: "/api/codex/desktop-compatibility/settings", module: "server/management/desktop-compatibility-settings-routes", mutates: false, mechanism: "path-constant", exempt: { reason: "deferred-verb", owner: "codex-desktop-compatibility", ownerDoc: "structure/clients/codex-desktop.md", why: "The persisted startup preference is currently owned by the local desktop compatibility panel." } },
  { method: "POST", path: "/api/codex/desktop-compatibility/settings", module: "server/management/desktop-compatibility-settings-routes", mutates: true, mechanism: "path-constant", exempt: { reason: "session-only", why: "Saving native observation intent is a dashboard action bound to the current startup revision and needs a local GUI session with a consumed Desktop-purpose grant; a raw admin token is refused." } },
  // server/management/codex-cli-update-routes
  { method: "GET", path: "/api/codex/cli-update/plan", module: "server/management/codex-cli-update-routes", mutates: false, exempt: { reason: "local-transport", why: "The CLI runs the same proof-bound plan builder locally; the authenticated route also supplies the dashboard plan." } },
  { method: "POST", path: "/api/codex/cli-update/apply", module: "server/management/codex-cli-update-routes", mutates: true, exempt: { reason: "session-only", why: "HTTP apply requires a current paired dashboard session on trusted loopback ingress, matching origin, CSRF and confirmed: true; the local CLI uses --yes independently." } },
  { method: "GET", path: "/api/codex/cli-update/jobs/{jobId}", module: "server/management/codex-cli-update-routes", mutates: false, mechanism: "regex", exempt: { reason: "local-transport", why: "The CLI status command reads the same protected job record directly and does not use job IDs as authorization." } },
  { method: "PUT", path: "/api/codex-auth/features/default-mode-request-user-input", module: "server/management/agent-feature-routes", mutates: true },
  { method: "PUT", path: "/api/effort-caps", module: "server/management/agent-settings-routes", mutates: true },
  { method: "PUT", path: "/api/grok/selection", module: "server/management/agent-settings-routes", mutates: true },
  { method: "PUT", path: "/api/injection-model", module: "server/management/agent-settings-routes", mutates: true },
  { method: "PUT", path: "/api/subagent-model-fallback", module: "server/management/agent-settings-routes", mutates: true },
  { method: "PUT", path: "/api/v2", module: "server/management/agent-feature-routes", mutates: true },
  // server/management/subagent-model-routes
  { method: "GET", path: "/api/subagent-models", module: "server/management/subagent-model-routes", mutates: false },
  { method: "PUT", path: "/api/subagent-models", module: "server/management/subagent-model-routes", mutates: true },
  // server/management/codex-agent-role-routes
  { method: "GET", path: "/api/codex-agent-roles", module: "server/management/codex-agent-role-routes", mutates: false },
  { method: "POST", path: "/api/codex-agent-roles/auto-assign", module: "server/management/codex-agent-role-routes", mutates: false, mechanism: "path-constant" },
  { method: "PUT", path: "/api/codex-agent-roles/{role}", module: "server/management/codex-agent-role-routes", mutates: true, mechanism: "prefix-decode" },
  { method: "GET", path: "/api/codex-agent-roles/history", module: "server/management/codex-role-history-routes", mutates: false },
  { method: "DELETE", path: "/api/codex-agent-roles/history", module: "server/management/codex-role-history-routes", mutates: true },
  { method: "POST", path: "/api/codex-agent-roles/history/restore/preview", module: "server/management/codex-role-history-routes", mutates: false },
  { method: "POST", path: "/api/codex-agent-roles/history/restore", module: "server/management/codex-role-history-routes", mutates: true },
  // server/management/orca-routes
  { method: "GET", path: "/api/orca/route", module: "server/management/orca-routes", mutates: false, exempt: { reason: "session-only", why: "Orca launch preferences belong to the local dashboard session." } },
  { method: "PUT", path: "/api/orca/route", module: "server/management/orca-routes", mutates: true, exempt: { reason: "session-only", why: "Changing the next Orca launch requires the local dashboard session." } },
  { method: "POST", path: "/api/orca/launch", module: "server/management/orca-routes", mutates: true, exempt: { reason: "session-only", why: "Starting the installed Orca app requires an explicit action in a local dashboard session." } },
  // server/management/aside-profile-routes
  { method: "GET", path: "/api/client-integrations/aside", module: "server/management/aside-profile-routes", mutates: false, mechanism: "path-constant", exempt: { reason: "compatibility-alias", why: "Legacy Aside status alias; the current CLI reads the same aggregate through GET /api/client-integrations/aside/profiles." } },
  { method: "PUT", path: "/api/client-integrations/aside", module: "server/management/aside-profile-routes", mutates: true, mechanism: "path-constant", exempt: { reason: "compatibility-alias", why: "Legacy Aside toggle alias; the current CLI uses PUT /api/client-integrations/aside/profiles so older servers cannot mistake a bulk request for a current-account toggle." } },
  { method: "GET", path: "/api/client-integrations/aside/profiles", module: "server/management/aside-profile-routes", mutates: false, mechanism: "path-constant" },
  { method: "PUT", path: "/api/client-integrations/aside/profiles", module: "server/management/aside-profile-routes", mutates: true, mechanism: "path-constant" },
  { method: "POST", path: "/api/client-integrations/aside/sync", module: "server/management/aside-profile-routes", mutates: true },
  { method: "GET", path: "/api/client-integrations/aside/profiles/{profileId}", module: "server/management/aside-profile-routes", mutates: false, mechanism: "prefix-decode" },
  { method: "PUT", path: "/api/client-integrations/aside/profiles/{profileId}", module: "server/management/aside-profile-routes", mutates: true, mechanism: "prefix-decode" },
  { method: "GET", path: "/api/client-integrations/aside/profiles/journal", module: "server/management/aside-profile-routes", mutates: false, mechanism: "prefix-decode" },
  { method: "DELETE", path: "/api/client-integrations/aside/profiles/journal", module: "server/management/aside-profile-routes", mutates: true, mechanism: "prefix-decode" },
  { method: "GET", path: "/api/client-integrations/aside/profiles/{profileId}/journal", module: "server/management/aside-profile-routes", mutates: false, mechanism: "prefix-decode" },
  { method: "POST", path: "/api/client-integrations/aside/profiles/{profileId}/preview", module: "server/management/aside-profile-routes", mutates: false, mechanism: "prefix-decode" },
  { method: "DELETE", path: "/api/client-integrations/aside/profiles/{profileId}/journal", module: "server/management/aside-profile-routes", mutates: true, mechanism: "prefix-decode" },
  { method: "POST", path: "/api/client-integrations/aside/profiles/{profileId}/restore", module: "server/management/aside-profile-routes", mutates: true, mechanism: "prefix-decode" },
  // server/management/codex-prompt-routes
  { method: "GET", path: "/api/codex-prompt", module: "server/management/codex-prompt-routes", mutates: false },
  { method: "GET", path: "/api/codex-prompt/text", module: "server/management/codex-prompt-routes", mutates: false },
  { method: "POST", path: "/api/codex-prompt/adopt", module: "server/management/codex-prompt-routes", mutates: true, exempt: { reason: "session-only", why: "Prompt adoption requires the gui-session principal (codex-prompt-routes.ts:298)." } },
  { method: "POST", path: "/api/codex-prompt/repair", module: "server/management/codex-prompt-routes", mutates: true, exempt: { reason: "session-only", why: "Prompt repair requires the gui-session principal (codex-prompt-routes.ts:298)." } },
  { method: "PUT", path: "/api/codex-prompt/base", module: "server/management/codex-prompt-routes", mutates: true, exempt: { reason: "session-only", why: "Base prompt write requires the gui-session principal (codex-prompt-routes.ts:298)." } },
  { method: "PUT", path: "/api/codex-prompt/base/select", module: "server/management/codex-prompt-routes", mutates: true, exempt: { reason: "session-only", why: "Base prompt selection requires the gui-session principal (codex-prompt-routes.ts:298)." } },
  { method: "POST", path: "/api/codex-prompt/base/import", module: "server/management/codex-prompt-routes", mutates: true, exempt: { reason: "session-only", why: "Base prompt import requires the gui-session principal (codex-prompt-routes.ts:298)." } },
  { method: "PUT", path: "/api/codex-prompt/custom", module: "server/management/codex-prompt-routes", mutates: true, exempt: { reason: "session-only", why: "Custom prompt write requires the gui-session principal (codex-prompt-routes.ts:298)." } },
  { method: "PUT", path: "/api/codex-prompt/toggle", module: "server/management/codex-prompt-routes", mutates: true, exempt: { reason: "session-only", why: "Prompt toggle requires the gui-session principal (codex-prompt-routes.ts:298)." } },
  // server/management/combo-routes
  { method: "DELETE", path: "/api/combos", module: "server/management/combo-routes", mutates: true },
  { method: "GET", path: "/api/combos", module: "server/management/combo-routes", mutates: false },
  { method: "PUT", path: "/api/combos", module: "server/management/combo-routes", mutates: true },
  // server/management/combo-suggestion-routes
  { method: "GET", path: "/api/combo-suggestions", module: "server/management/combo-suggestion-routes", mutates: false, exempt: { reason: "gui-only", why: "Combo suggestions exist only on the dashboard's Combos page; the CLI has no suggestion view to filter." } },
  { method: "PUT", path: "/api/combo-suggestions", module: "server/management/combo-suggestion-routes", mutates: true, exempt: { reason: "gui-only", why: "Combo suggestions exist only on the dashboard's Combos page; the CLI has no suggestion view to filter." } },
  { method: "POST", path: "/api/combo-suggestions/save", module: "server/management/combo-suggestion-routes", mutates: true, exempt: { reason: "gui-only", why: "Saves additions from dashboard suggestions against current config policy." } },
  // server/management/decision-routes
  { method: "GET", path: "/api/combos/decision-discovery", module: "server/management/decision-routes", mutates: false },
  { method: "POST", path: "/api/combos/decision-test", module: "server/management/decision-routes", mutates: true },
  // server/management/config-routes
  { method: "GET", path: "/api/config", module: "server/management/config-routes", mutates: false },
  { method: "GET", path: "/api/auto-review-settings", module: "server/management/config-routes", mutates: false },
  { method: "GET", path: "/api/auto-review-settings/effective", module: "server/management/config-routes", mutates: false, exempt: { reason: "gui-only", why: "Feeds the dashboard's provider auto-review panel with each catalog row's resolved reviewer and its source; the CLI writes the same autoReviewModel and autoReviewModelOverrides fields through ocx config set or ocx provider apply." } },
  { method: "GET", path: "/api/diagnostics/project-config", module: "server/management/config-routes", mutates: false },
  { method: "GET", path: "/api/settings", module: "server/management/config-routes", mutates: false },
  { method: "GET", path: "/api/native-reasoning-retention", module: "server/management/native-reasoning-retention-routes", mutates: false, exempt: { reason: "local-transport", why: "The CLI reads the same nativeReasoningRetention policy through ocx config get; no separate HTTP-specific settings verb is required." } },
  { method: "PUT", path: "/api/native-reasoning-retention", module: "server/management/native-reasoning-retention-routes", mutates: true, exempt: { reason: "deferred-verb", why: "A dedicated live CLI verb for this policy is deferred to native-reasoning-retention-live-cli; ocx config set/unset currently edits the same block on disk without live convergence.", owner: "native-reasoning-retention-live-cli", ownerDoc: "structure/transports/native-reasoning-retention.md" } },
  { method: "GET", path: "/api/shadow-call-settings", module: "server/management/config-routes", mutates: false },
  { method: "GET", path: "/api/sidecar-settings", module: "server/management/sidecar-settings-routes", mutates: false },
  { method: "GET", path: "/api/startup-health", module: "server/management/config-routes", mutates: false },
  { method: "GET", path: "/api/update/check", module: "server/management/config-routes", mutates: false },
  { method: "GET", path: "/api/update/status", module: "server/management/config-routes", mutates: false },
  { method: "GET", path: "/api/windows-tray", module: "server/management/config-routes", mutates: false },
  { method: "POST", path: "/api/startup-action", module: "server/management/config-routes", mutates: true },
  { method: "POST", path: "/api/sync", module: "server/management/config-routes", mutates: true },
  { method: "POST", path: "/api/update/run", module: "server/management/config-routes", mutates: true },
  { method: "POST", path: "/api/windows-tray", module: "server/management/config-routes", mutates: true, exempt: { reason: "local-transport", why: "ocx tray install, start, stop and uninstall run the same Windows tray actions in process and never fetch this route." } },
  { method: "PUT", path: "/api/config", module: "server/management/config-routes", mutates: true, exempt: { reason: "disabled", why: "Returns 405 by design; provider changes go through POST /api/providers." } },
  { method: "PUT", path: "/api/settings", module: "server/management/config-routes", mutates: true },
  { method: "PUT", path: "/api/auto-review-settings", module: "server/management/config-routes", mutates: true },
  { method: "PUT", path: "/api/shadow-call-settings", module: "server/management/config-routes", mutates: true },
  { method: "PUT", path: "/api/sidecar-settings", module: "server/management/sidecar-settings-routes", mutates: true },
  // server/management/integration-routes
  { method: "GET", path: "/api/client-integrations", module: "server/management/integration-routes", mutates: false },
  { method: "GET", path: "/api/client-integrations/journal", module: "server/management/integration-routes", mutates: false },
  { method: "DELETE", path: "/api/client-integrations/journal", module: "server/management/integration-routes", mutates: true },
  { method: "POST", path: "/api/client-integrations/restore", module: "server/management/integration-routes", mutates: true },
  { method: "POST", path: "/api/client-integrations/preview", module: "server/management/integration-routes", mutates: false },
  { method: "POST", path: "/api/client-integrations/restore/preview", module: "server/management/integration-routes", mutates: false },
  { method: "POST", path: "/api/client-integrations/commandcode/restore", module: "server/management/integration-routes", mutates: true },
  { method: "POST", path: "/api/client-integrations/commandcode/restore/preview", module: "server/management/integration-routes", mutates: false },
  { method: "POST", path: "/api/client-integrations/pi/sync", module: "server/management/integration-routes", mutates: true, mechanism: "path-constant" },
  // server/management/lab-automation-routes
  { method: "GET", path: "/api/lab/automation", module: "server/management/lab-automation-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/automation/runs", module: "server/management/lab-automation-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "POST", path: "/api/lab/automation/run", module: "server/management/lab-automation-routes", mutates: true, exempt: { reason: "deferred-verb", why: "ocx lab run explicitly executes a local scenario. The local invocation does not control the selected running proxy; this HTTP operation remains deferred.", owner: "wp7", ownerDoc: "devlog/_plan/260828_ocx_agentic_control/060_phase_gui_parity.md" } },
  { method: "PUT", path: "/api/lab/automation", module: "server/management/lab-automation-routes", mutates: true, exempt: { reason: "deferred-verb", why: "ocx lab automation enable/disable updates local policy. The local invocation does not control the selected running proxy; this HTTP operation remains deferred.", owner: "wp7", ownerDoc: "devlog/_plan/260828_ocx_agentic_control/060_phase_gui_parity.md" } },
  // server/management/lab-routes
  { method: "GET", path: "/api/lab/artifacts", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/catalog", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/events", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/observations", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/production-signals", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/public/community", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/status", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/subjects", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/verdicts", module: "server/management/lab-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "POST", path: "/api/lab/public/community/import", module: "server/management/lab-routes", mutates: true, exempt: { reason: "deferred-verb", why: "ocx lab public import reads a local bundle file. The local invocation does not control the selected running proxy; this HTTP operation remains deferred.", owner: "wp7", ownerDoc: "devlog/_plan/260828_ocx_agentic_control/060_phase_gui_parity.md" } },
  { method: "POST", path: "/api/lab/public/export", module: "server/management/lab-routes", mutates: true, exempt: { reason: "deferred-verb", why: "ocx lab public export uses local evidence. The local invocation does not control the selected running proxy; this HTTP operation remains deferred.", owner: "wp7", ownerDoc: "devlog/_plan/260828_ocx_agentic_control/060_phase_gui_parity.md" } },
  { method: "POST", path: "/api/lab/public/preview", module: "server/management/lab-routes", mutates: true, exempt: { reason: "deferred-verb", why: "ocx lab public preview uses local evidence. The local invocation does not control the selected running proxy; this HTTP operation remains deferred.", owner: "wp7", ownerDoc: "devlog/_plan/260828_ocx_agentic_control/060_phase_gui_parity.md" } },
  { method: "POST", path: "/api/lab/public/verify", module: "server/management/lab-routes", mutates: true, exempt: { reason: "deferred-verb", why: "ocx lab public verify reads a local bundle file. The local invocation does not control the selected running proxy; this HTTP operation remains deferred.", owner: "wp7", ownerDoc: "devlog/_plan/260828_ocx_agentic_control/060_phase_gui_parity.md" } },
  // server/management/logs-usage-routes
  { method: "GET", path: "/api/claude/inbound-debug", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/debug", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/debug/injection-logs", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/debug/logs", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/debug/usage-logs", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/logs", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/storage/cleanup-policy", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/storage/cleanup-policy/test-stream", module: "server/management/logs-usage-routes", mutates: false, exempt: { reason: "test-seam", why: "Opt-in streaming seam declared at src/storage/policy-job.ts:71." } },
  { method: "GET", path: "/api/storage/ledger", module: "server/management/logs-usage-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx storage ledger status reads the same usage history compression status directly from the OpenCodex home without management HTTP." } },
  { method: "GET", path: "/api/storage/trash", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/storage/trash/restore/test-stream", module: "server/management/logs-usage-routes", mutates: false, exempt: { reason: "test-seam", why: "Opt-in streaming seam declared at src/storage/restore-job.ts:34." } },
  { method: "GET", path: "/api/usage", module: "server/management/logs-usage-routes", mutates: false },
  { method: "GET", path: "/api/usage/devices", module: "server/management/logs-usage-routes", mutates: false, exempt: { reason: "session-only", why: "Device inventory requires a current dashboard session and refuses raw admin and data keys." } },
  { method: "GET", path: "/api/usage/source-facets", module: "server/management/logs-usage-routes", mutates: false, exempt: { reason: "session-only", why: "Usage source facets require a current dashboard session and refuse raw admin and data keys." } },
  // server/management/usage-timeline-routes
  { method: "GET", path: "/api/usage/timeline", module: "server/management/usage-timeline-routes", mutates: false },
  // server/management/advisor-routes
  { method: "GET", path: "/api/advisor/settings", module: "server/management/advisor-routes", mutates: false },
  { method: "GET", path: "/api/advisor/activity", module: "server/management/advisor-routes", mutates: false },
  { method: "POST", path: "/api/advisor/consult", module: "server/management/advisor-routes", mutates: true },
  { method: "PUT", path: "/api/advisor/settings", module: "server/management/advisor-routes", mutates: true },
  // server/management/companion-routes
  { method: "POST", path: "/api/companion/open-in-browser", module: "server/management/companion-routes", mutates: true, exempt: { reason: "browser-navigation", why: "Opens the companion's current view in the system browser under normal management admission; the CLI reads the underlying settings and usage directly." } },
  { method: "GET", path: "/api/companion/settings", module: "server/management/companion-routes", mutates: false },
  { method: "PUT", path: "/api/companion/settings", module: "server/management/companion-routes", mutates: true },
  { method: "POST", path: "/api/storage/cleanup", module: "server/management/logs-usage-routes", mutates: true },
  { method: "POST", path: "/api/storage/cleanup-policy/run", module: "server/management/logs-usage-routes", mutates: true },
  { method: "POST", path: "/api/storage/cleanup/preview", module: "server/management/logs-usage-routes", mutates: true },
  { method: "POST", path: "/api/storage/trash/restore", module: "server/management/logs-usage-routes", mutates: true },
  { method: "PUT", path: "/api/debug", module: "server/management/logs-usage-routes", mutates: true },
  { method: "PUT", path: "/api/storage/cleanup-policy", module: "server/management/logs-usage-routes", mutates: true },
  // server/management/metrics-routes
  { method: "GET", path: "/api/metrics", module: "server/management/metrics-routes", mutates: false, exempt: { reason: "scrape-target", why: "This machine scrape target exposes authenticated text exposition for monitoring systems; a CLI JSON verb would be a different contract." } },
  // server/management/model-routes
  { method: "GET", path: "/api/aliases", module: "server/management/model-routes", mutates: false },
  { method: "GET", path: "/api/catalog", module: "server/management/model-routes", mutates: false },
  { method: "GET", path: "/api/client-config", module: "server/management/model-routes", mutates: false },
  { method: "GET", path: "/api/custom-models", module: "server/management/model-routes", mutates: false },
  { method: "GET", path: "/api/model-discovery", module: "server/management/model-routes", mutates: false },
  { method: "GET", path: "/api/model-presets", module: "server/management/model-routes", mutates: false },
  { method: "GET", path: "/api/models", module: "server/management/model-routes", mutates: false },
  { method: "GET", path: "/api/selected-models", module: "server/management/model-routes", mutates: false },
  { method: "POST", path: "/api/custom-models", module: "server/management/model-routes", mutates: true },
  { method: "POST", path: "/api/model-discovery/acknowledge", module: "server/management/model-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Clears chosen ids from a provider's recent arrivals. ocx models new-arrivals reads the list, and no command clears it.", owner: "CLI parity slices 2-10", ownerDoc: "devlog/_plan/261227_cli_gui_parity/020_followups.md" } },
  { method: "POST", path: "/api/model-discovery/refresh", module: "server/management/model-routes", mutates: true },
  { method: "PUT", path: "/api/default-aliases", module: "server/management/model-routes", mutates: true },
  { method: "PUT", path: "/api/disabled-models", module: "server/management/model-routes", mutates: true, exempt: { reason: "compatibility-alias", why: "Replaces the whole hidden-model list. The dashboard and ocx models enable and disable change named models through PUT /api/model-visibility instead." } },
  { method: "PUT", path: "/api/model-discovery", module: "server/management/model-routes", mutates: true },
  { method: "PUT", path: "/api/model-presets", module: "server/management/model-routes", mutates: true },
  { method: "PUT", path: "/api/model-settings", module: "server/management/model-routes", mutates: true },
  { method: "PUT", path: "/api/model-visibility", module: "server/management/model-routes", mutates: true },
  { method: "PUT", path: "/api/selected-models", module: "server/management/model-routes", mutates: true },
  // server/management/native-integration-routes
  { method: "GET", path: "/api/native-integrations", module: "server/management/native-integration-routes", mutates: false },
  { method: "PUT", path: "/api/native-integrations/claude", module: "server/management/native-integration-routes", mutates: true },
  { method: "PUT", path: "/api/native-integrations/claude-desktop", module: "server/management/native-integration-routes", mutates: true },
  { method: "PUT", path: "/api/native-integrations/codex", module: "server/management/native-integration-routes", mutates: true },
  { method: "PUT", path: "/api/native-integrations/grok", module: "server/management/native-integration-routes", mutates: true },
  // server/management/cursor-integration-routes
  { method: "GET", path: "/api/native-integrations/cursor", module: "server/management/cursor-integration-routes", mutates: false },
  { method: "GET", path: "/api/native-integrations/cursor/local-installer", module: "server/management/cursor-integration-routes", mutates: false },
  // server/management/gateway-client-routes
  { method: "GET", path: "/api/gateway-clients", module: "server/management/gateway-client-routes", mutates: false },
  { method: "POST", path: "/api/gateway-clients/{id}/connect", module: "server/management/gateway-client-routes", mutates: true, mechanism: "regex" },
  { method: "POST", path: "/api/gateway-clients/{id}/disconnect", module: "server/management/gateway-client-routes", mutates: true, mechanism: "regex" },
  // server/management/oauth-account-routes
  { method: "DELETE", path: "/api/keys", module: "server/management/provider-key-routes", mutates: true },
  { method: "DELETE", path: "/api/keys/rotate", module: "server/management/provider-key-routes", mutates: true },
  { method: "DELETE", path: "/api/oauth/accounts", module: "server/management/oauth-account-routes", mutates: true },
  { method: "DELETE", path: "/api/providers/keys", module: "server/management/provider-key-routes", mutates: true },
  { method: "GET", path: "/api/key-providers", module: "server/management/oauth-account-routes", mutates: false },
  { method: "GET", path: "/api/keys", module: "server/management/provider-key-routes", mutates: false },
  { method: "GET", path: "/api/oauth/accounts", module: "server/management/oauth-account-routes", mutates: false },
  { method: "GET", path: "/api/accounts/events", module: "server/management/oauth-account-routes", mutates: false, exempt: { reason: "gui-invalidation", why: "Dashboard selection invalidation stream; CLI account commands read the authoritative account/key resources directly rather than subscribing to browser refresh notifications." } },
  { method: "GET", path: "/api/oauth/accounts/pool", module: "server/management/oauth-account-routes", mutates: false },
  { method: "GET", path: "/api/pool/settings", module: "server/management/oauth-account-routes", mutates: false },
  { method: "PUT", path: "/api/pool/settings", module: "server/management/oauth-account-routes", mutates: true },
  { method: "PATCH", path: "/api/pool/settings", module: "server/management/oauth-account-routes", mutates: true, exempt: { reason: "compatibility-alias", why: "Handled by the same partial settings branch as PUT /api/pool/settings; current CLI strategy, sticky and routes commands use PUT, not PATCH." } },
  { method: "GET", path: "/api/oauth/providers", module: "server/management/oauth-account-routes", mutates: false },
  { method: "GET", path: "/api/oauth/status", module: "server/management/oauth-account-routes", mutates: false },
  { method: "GET", path: "/api/providers/keys", module: "server/management/provider-key-routes", mutates: false },
  { method: "GET", path: "/api/providers/keychain", module: "server/management/provider-key-routes", mutates: false },
  { method: "POST", path: "/api/providers/keychain", module: "server/management/provider-key-routes", mutates: true },
  { method: "PATCH", path: "/api/keys", module: "server/management/provider-key-routes", mutates: true },
  { method: "PATCH", path: "/api/oauth/accounts/pool", module: "server/management/oauth-account-routes", mutates: true, exempt: { reason: "compatibility-alias", why: "Handled by the same branch as PUT /api/oauth/accounts/pool, which is the method the CLI threshold command sends." } },
  { method: "POST", path: "/api/keys", module: "server/management/provider-key-routes", mutates: true },
  { method: "POST", path: "/api/keys/reveal", module: "server/management/provider-key-routes", mutates: false, exempt: { reason: "session-only", why: "Stored-key reads require a current pairing or trusted Tailscale-identity session; automatic loopback sessions and admin tokens are refused." } },
  { method: "POST", path: "/api/keys/rotate", module: "server/management/provider-key-routes", mutates: true },
  { method: "POST", path: "/api/keys/rotate/commit", module: "server/management/provider-key-routes", mutates: true },
  { method: "POST", path: "/api/oauth/accounts/clear-cooldown", module: "server/management/oauth-account-routes", mutates: true },
  { method: "POST", path: "/api/oauth/accounts/import", module: "server/management/oauth-account-routes", mutates: true },
  { method: "POST", path: "/api/oauth/accounts/probe", module: "server/management/oauth-account-routes", mutates: false },
  { method: "POST", path: "/api/oauth/login", module: "server/management/oauth-account-routes", mutates: true },
  { method: "POST", path: "/api/oauth/login/cancel", module: "server/management/oauth-account-routes", mutates: true },
  { method: "POST", path: "/api/oauth/login/code", module: "server/management/oauth-account-routes", mutates: true },
  { method: "POST", path: "/api/oauth/logout", module: "server/management/oauth-account-routes", mutates: true },
  { method: "POST", path: "/api/providers/keys", module: "server/management/provider-key-routes", mutates: true },
  { method: "PUT", path: "/api/oauth/accounts/active", module: "server/management/oauth-account-routes", mutates: true },
  { method: "PUT", path: "/api/oauth/accounts/affinity-reset", module: "server/management/oauth-account-routes", mutates: true },
  { method: "PUT", path: "/api/oauth/accounts/alias", module: "server/management/oauth-account-routes", mutates: true },
  { method: "PUT", path: "/api/oauth/accounts/pause", module: "server/management/oauth-account-routes", mutates: true },
  { method: "PUT", path: "/api/oauth/accounts/auto-switch", module: "server/management/oauth-account-routes", mutates: true },
  { method: "PUT", path: "/api/oauth/accounts/priority", module: "server/management/oauth-account-routes", mutates: true },
  { method: "PUT", path: "/api/oauth/accounts/pool", module: "server/management/oauth-account-routes", mutates: true },
  { method: "PUT", path: "/api/providers/keys/active", module: "server/management/provider-key-routes", mutates: true },
  { method: "PUT", path: "/api/providers/keys/alias", module: "server/management/provider-key-routes", mutates: true },
  { method: "PUT", path: "/api/providers/keys/pause", module: "server/management/provider-key-routes", mutates: true },
  // server/management/provider-routes
  { method: "GET", path: "/api/antigravity-acp/accounts", module: "server/management/agy-account-routes", mutates: false, exempt: { reason: "deferred-verb", why: "Returns quota, strategy, accounts in use and cooldowns held by the running proxy. ocx account agy list reads local profile names only.", owner: "CLI parity slices 2-10", ownerDoc: "devlog/_plan/261227_cli_gui_parity/020_followups.md" } },
  { method: "POST", path: "/api/antigravity-acp/accounts", module: "server/management/agy-account-routes", mutates: true, exempt: { reason: "local-transport", why: "ocx account agy add, login, use and remove run the same profile operations on this machine and never fetch this route." } },
  { method: "GET", path: "/api/codex-app-server/accounts", module: "server/management/codex-app-server-routes", mutates: false, exempt: { reason: "deferred-verb", why: "Isolated Codex (App Server) profile listing with D18 labels and account/read email metadata is wired for management/UI consumers; dedicated CLI verbs land in a follow-up.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/codex-app-server.md" } },
  { method: "POST", path: "/api/codex-app-server/accounts", module: "server/management/codex-app-server-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Isolated Codex (App Server) profile add/use/label/remove with D8 SIWC no-rotation enforcement is wired for management/UI consumers; dedicated CLI verbs land in a follow-up.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/codex-app-server.md" } },
  { method: "GET", path: "/api/codex-app-server/quota", module: "server/management/codex-app-server-routes", mutates: false, exempt: { reason: "deferred-verb", why: "0-turn Codex (App Server) account/read and account/rateLimits/read quota inspection is wired for management/UI consumers; dedicated CLI verbs land in a follow-up.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/codex-app-server.md" } },
  { method: "GET", path: "/api/grok-acp/accounts", module: "server/management/grok-acp-routes", mutates: false, exempt: { reason: "deferred-verb", why: "Grok Build (ACP) multi-profile listing with D18 optional labels and cursor-acp migration metadata is wired for management/UI consumers; dedicated CLI verbs land in a follow-up.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/grok-acp.md" } },
  { method: "POST", path: "/api/grok-acp/accounts", module: "server/management/grok-acp-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Grok Build (ACP) isolated GROK_HOME profile add/use/label/remove is wired for management/UI consumers; dedicated CLI verbs land in a follow-up.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/grok-acp.md" } },
  { method: "GET", path: "/api/grok-acp/quota", module: "server/management/grok-acp-routes", mutates: false, exempt: { reason: "deferred-verb", why: "0-turn Grok Build (ACP) grok usage --json quota inspection is wired for management/UI consumers; dedicated CLI verbs land in a follow-up.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/grok-acp.md" } },
  { method: "GET", path: "/api/grok-legacy-oauth/login", module: "server/management/grok-legacy-oauth-routes", mutates: false, exempt: { reason: "deferred-verb", why: "xAI Grok (Legacy OAuth) RFC 8628 device-flow status endpoint mirrors /api/oauth/status for the standalone grok-legacy-oauth UI tab; ocx login grok-legacy-oauth already covers CLI login.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/grok-acp.md" } },
  { method: "POST", path: "/api/grok-legacy-oauth/login", module: "server/management/grok-legacy-oauth-routes", mutates: true, exempt: { reason: "deferred-verb", why: "xAI Grok (Legacy OAuth) RFC 8628 device-flow start and cancel endpoint backs the standalone grok-legacy-oauth UI tab; ocx login grok-legacy-oauth already covers CLI login.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/grok-acp.md" } },
  { method: "GET", path: "/api/grok-legacy-oauth/quota", module: "server/management/grok-legacy-oauth-routes", mutates: false, exempt: { reason: "deferred-verb", why: "0-turn xAI Grok (Legacy OAuth) cli-chat-proxy.grok.com billing credits quota inspection with Legacy Privacy Mode detection is wired for management/UI consumers; CLI quota verbs land in a follow-up.", owner: "phase2-wire-foundations", ownerDoc: "structure/providers/grok-acp.md" } },
  // server/management/claude-cli-account-routes
  { method: "GET", path: "/api/claude-cli/accounts", module: "server/management/claude-cli-account-routes", mutates: false, exempt: { reason: "deferred-verb", why: "Claude Code (SDK) multi-account profile listing, quota summary, and pool/delegation settings are exposed over authenticated local management HTTP. The consumer is an operator following the account pool section of docs-site/src/content/docs/guides/api-key-catalog.md; dedicated CLI verbs land in a follow-up.", owner: "claude-code-sdk", ownerDoc: "structure/providers/claude-cli-replay.md" } },
  { method: "POST", path: "/api/claude-cli/accounts", module: "server/management/claude-cli-account-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Claude Code (SDK) multi-account creation (with an optional label), selection, deletion, quota refresh, and settings updates are exposed over authenticated local management HTTP. The consumer is an operator following the account pool section of docs-site/src/content/docs/guides/api-key-catalog.md; dedicated CLI verbs land in a follow-up.", owner: "claude-code-sdk", ownerDoc: "structure/providers/claude-cli-replay.md" } },
  { method: "DELETE", path: "/api/claude-cli/accounts", module: "server/management/claude-cli-account-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Deleting an isolated Claude Code (SDK) CLAUDE_CONFIG_DIR profile is exposed over authenticated local management HTTP. The consumer is an operator following the account pool section of docs-site/src/content/docs/guides/api-key-catalog.md; dedicated CLI verbs land in a follow-up.", owner: "claude-code-sdk", ownerDoc: "structure/providers/claude-cli-replay.md" } },
  { method: "PUT", path: "/api/claude-cli/accounts/settings", module: "server/management/claude-cli-account-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Updating Claude Code (SDK) pool strategy, delegation opt-out mode, and auto-quota-probe settings is exposed over authenticated local management HTTP. The consumer is an operator following the account pool section of docs-site/src/content/docs/guides/api-key-catalog.md; dedicated CLI verbs land in a follow-up.", owner: "claude-code-sdk", ownerDoc: "structure/providers/claude-cli-replay.md" } },
  { method: "POST", path: "/api/claude-cli/accounts/refresh-quota", module: "server/management/claude-cli-account-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Triggering a 0-turn Claude Code (SDK) profile quota and identity probe is exposed over authenticated local management HTTP. The consumer is an operator following the account pool section of docs-site/src/content/docs/guides/api-key-catalog.md; dedicated CLI verbs land in a follow-up.", owner: "claude-code-sdk", ownerDoc: "structure/providers/claude-cli-replay.md" } },
  { method: "DELETE", path: "/api/providers", module: "server/management/provider-routes", mutates: true },
  { method: "GET", path: "/api/provider-context-caps", module: "server/management/provider-routes", mutates: false },
  { method: "GET", path: "/api/provider-presets", module: "server/management/provider-routes", mutates: false },
  { method: "GET", path: "/api/provider-quotas", module: "server/management/provider-routes", mutates: false },
  { method: "GET", path: "/api/quota-pool", module: "server/management/quota-pool-routes", mutates: false, exempt: { reason: "deferred-verb", why: "The ocx.quota-pool/1 read is a machine contract GOAT consumes over management and the link relay; the CLI shows the same caches through ocx provider quota and ocx account.", owner: "ocx-1 quota pool", ownerDoc: "structure/quota-pool.md" } },
  { method: "GET", path: "/api/unified-quotas", module: "server/management/unified-quota-routes", mutates: false, exempt: { reason: "deferred-verb", why: "The ocx.unified-quotas/1 projection combines existing quota stores for dashboard cards and summary surfaces; the CLI reads the same caches through ocx provider quota and ocx account.", owner: "phase1-1 unified quota", ownerDoc: "structure/unified-quota.md" } },
  { method: "GET", path: "/api/fallback", module: "server/management/fallback-routes", mutates: false },
  { method: "GET", path: "/api/oauth/accounts/diagnostics", module: "server/management/account-diagnostics-routes", mutates: false, exempt: { reason: "deferred-verb", why: "Per-account eligibility, refresh, cooldown and lease diagnostics are a read-only operator view with no CLI verb yet; ocx account shows the account list.", owner: "catch-up 040a account diagnostics", ownerDoc: "structure/providers/generic-account-pool.md" } },
  { method: "GET", path: "/api/route-to", module: "server/management/route-to-routes", mutates: false },
  { method: "PUT", path: "/api/route-to", module: "server/management/route-to-routes", mutates: true },
  { method: "POST", path: "/api/route-to/sync", module: "server/management/route-to-routes", mutates: true },
  { method: "PUT", path: "/api/fallback", module: "server/management/fallback-routes", mutates: true },
  { method: "GET", path: "/api/provider-request-pacing", module: "server/management/provider-key-pacing-routes", mutates: false },
  { method: "GET", path: "/api/providers", module: "server/management/provider-routes", mutates: false },
  { method: "GET", path: "/api/providers/daybreak-models", module: "server/management/provider-routes", mutates: false },
  { method: "PATCH", path: "/api/providers", module: "server/management/provider-routes", mutates: true },
  { method: "POST", path: "/api/providers", module: "server/management/provider-routes", mutates: true },
  { method: "POST", path: "/api/providers/test-completion", module: "server/management/provider-routes", mutates: true },
  { method: "GET", path: "/api/providers/openrouter-endpoints", module: "server/management/provider-routes", mutates: false, exempt: { reason: "gui-only", why: "Feeds the dashboard's OpenRouter routing picker with each endpoint's prices; the CLI writes the same openRouterRouting fields through ocx config set or ocx provider apply, and OpenRouter publishes the list itself at /api/v1/models/{id}/endpoints." } },
  { method: "POST", path: "/api/providers/probe-capabilities", module: "server/management/provider-routes", mutates: true, exempt: { reason: "deferred-verb", why: "HTTP only: neither the dashboard nor a command calls it. The request body names the model, and a metered provider sends nothing until confirmMetered is true.", owner: "provider capability probe", ownerDoc: "structure/provider-completion-diagnostic.md" } },
  { method: "POST", path: "/api/providers/test", module: "server/management/provider-routes", mutates: true },
  { method: "PUT", path: "/api/providers", module: "server/management/provider-routes", mutates: true },
  { method: "PUT", path: "/api/provider-context-caps", module: "server/management/provider-routes", mutates: true },
  // server/management/quota-reset-routes
  { method: "GET", path: "/api/quota-resets", module: "server/management/quota-reset-routes", mutates: false, mechanism: "negated-guard" },
  // server/management/workflow-budget-routes
  { method: "GET", path: "/api/protocols", module: "server/management/protocol-routes", mutates: false },
  { method: "POST", path: "/api/protocols/plan", module: "server/management/protocol-routes", mutates: false },
  { method: "PATCH", path: "/api/protocols/settings", module: "server/management/protocol-routes", mutates: true },
  { method: "GET", path: "/api/workflow-budget", module: "server/management/workflow-budget-routes", mutates: false, exempt: { reason: "deferred-verb", why: "Reading a root's live budget is owed a CLI verb -- an operator staring at a 429 is usually already in a terminal -- but the ledger is process memory with no local transport to read it through, so the verb has to be an HTTP call the CLI does not yet make.", owner: "260915_workflow_budget_window wfc", ownerDoc: "devlog/_fin/260915_workflow_budget_window/030_wfc_diff_plan.md" } },
  { method: "POST", path: "/api/workflow-budget/clear", module: "server/management/workflow-budget-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Clearing one root is owed the same verb as the read above and for the same reason. It is deliberately not shipped as a verb in this work-phase: the read comes first, because an operator who cannot see which ceiling fired has no basis for deciding to forgive it.", owner: "260915_workflow_budget_window wfc", ownerDoc: "devlog/_fin/260915_workflow_budget_window/030_wfc_diff_plan.md" } },
  { method: "GET", path: "/api/workflow-budget/settings", module: "server/management/workflow-budget-routes", mutates: false, exempt: { reason: "local-transport", why: "The CLI reads the same workflowBudget block through ocx config get; the route only adds the built-in defaults and bounds the dashboard draws." } },
  { method: "PUT", path: "/api/workflow-budget/settings", module: "server/management/workflow-budget-routes", mutates: true, exempt: { reason: "deferred-verb", why: "A dedicated live CLI verb for the ceilings is deferred with the other workflow-budget verbs; ocx config set/unset edits the same block on disk and the running proxy picks it up on restart.", owner: "260915_workflow_budget_window wfc", ownerDoc: "devlog/_fin/260915_workflow_budget_window/030_wfc_diff_plan.md" } },
  // server/management/request-history-routes
  { method: "GET", path: "/api/request-history", module: "server/management/request-history-routes", mutates: false },
  // server/management/routing-analytics-routes
  // server/management/routing-profile-routes
  { method: "DELETE", path: "/api/routing-profiles", module: "server/management/routing-profile-routes", mutates: true },
  { method: "GET", path: "/api/routing-profiles", module: "server/management/routing-profile-routes", mutates: false },
  { method: "POST", path: "/api/routing-profiles/dry-run", module: "server/management/routing-profile-routes", mutates: true },
  { method: "PUT", path: "/api/routing-profiles", module: "server/management/routing-profile-routes", mutates: true },
  // server/management/session-routes
  { method: "POST", path: "/api/session/remember", module: "server/management/session-routes", mutates: true, exempt: { reason: "session-only", why: "Explicit admin-token exchange for a revocable HttpOnly device cookie, restricted to a same-origin HTTPS dashboard or loopback. The CLI does not own a browser cookie jar." } },
  { method: "POST", path: "/api/session/logout", module: "server/management/session-routes", mutates: true, exempt: { reason: "session-only", why: "Logs out the CURRENT gui-session and requires its own Origin and CSRF. There is nothing for a CLI verb to log out of: the CLI holds an admin token, and the admin token is refused here precisely so it cannot end a consent session it never established." } },
  // server/management/sidebar-routes
  { method: "GET", path: "/api/github/star", module: "server/management/sidebar-routes", mutates: false },
  { method: "GET", path: "/api/update/badge", module: "server/management/sidebar-routes", mutates: false, exempt: { reason: "local-transport", why: "The hidden ocx __update-badge command reads the same cached package badge in process. With surface=desktop the route returns updater state the desktop app publishes for its own dashboard session." } },
  { method: "POST", path: "/api/update/desktop-snapshot",
    module: "server/management/sidebar-routes", mutates: true,
    exempt: { reason: "desktop-internal",
      why: "Only the Tauri shell has signed-updater state to publish; a CLI verb could only forge that state and would not create an operator action." } },
  { method: "POST", path: "/api/github/star", module: "server/management/sidebar-routes", mutates: true, exempt: { reason: "session-only", why: "User-consent boundary in AGENTS_INSTALL.md: starring spends the user's identity. Must never gain a CLI verb." } },
  // server/management/storage-log-guard-routes
  { method: "GET", path: "/api/storage/codex-logs", module: "server/management/storage-log-guard-routes", mutates: false },
  { method: "POST", path: "/api/storage/codex-logs/compact", module: "server/management/storage-log-guard-routes", mutates: true },
  { method: "POST", path: "/api/storage/codex-logs/protect", module: "server/management/storage-log-guard-routes", mutates: true },
  { method: "POST", path: "/api/storage/codex-logs/repair", module: "server/management/storage-log-guard-routes", mutates: true },
  { method: "POST", path: "/api/storage/codex-logs/unprotect", module: "server/management/storage-log-guard-routes", mutates: true },
  // server/management/link-routes
  { method: "GET", path: "/api/link/status", module: "server/management/link-routes", mutates: false },
  { method: "GET", path: "/api/link/diagnostics", module: "server/management/link-routes", mutates: false, exempt: { reason: "local-transport", why: "ocx link diagnostics reads the same bounded diagnostics file directly through src/link/diagnostics-read.ts and needs no running proxy; the route serves the dashboard's read-only view of it." } },
  { method: "GET", path: "/api/link/candidates", module: "server/management/link-routes", mutates: false, exempt: { reason: "session-only", why: "SSH candidates are a dashboard surface: a paired session, or on a standalone runtime the current loopback dashboard session on trusted loopback ingress; admin-token and Tailscale identity sessions are refused." } },
  { method: "POST", path: "/api/link/probe", module: "server/management/link-routes", mutates: true },
  { method: "POST", path: "/api/link/confirm-host", module: "server/management/link-routes", mutates: true },
  { method: "POST", path: "/api/link/join", module: "server/management/link-routes", mutates: true, exempt: { reason: "session-only", why: "Joining a confirmed Home issues a link credential and restarts this standalone runtime as a client on its configured port, which briefly interrupts running Codex turns. It requires an operator-paired dashboard session and a pre-join notice; unpaired standalone loopback, admin-token and Tailscale identity sessions are refused." } },
  { method: "POST", path: "/api/link/apply", module: "server/management/link-routes", mutates: true },
  { method: "DELETE", path: "/api/link/{id}", module: "server/management/link-routes", mutates: true, mechanism: "regex" },
  { method: "POST", path: "/api/link/{id}/reconnect", module: "server/management/link-routes", mutates: true, mechanism: "regex" },
  { method: "GET", path: "/api/link/{id}/routes", module: "server/management/link-routes", mutates: false, mechanism: "regex" },
  { method: "POST", path: "/api/link/{id}/routes", module: "server/management/link-routes", mutates: true, mechanism: "regex" },
  { method: "PUT", path: "/api/link/{id}/overrides", module: "server/management/link-routes", mutates: true, mechanism: "regex" },
  // server/management/link-operation (reached through link-routes)
  { method: "GET", path: "/api/link/operations", module: "server/management/link-operation", mutates: false },
  { method: "GET", path: "/api/link/operations/{id}", module: "server/management/link-operation", mutates: false, mechanism: "regex" },
  { method: "POST", path: "/api/link/operations/{id}/resolve", module: "server/management/link-operation", mutates: true, mechanism: "regex" },
  { method: "POST", path: "/api/link/issue", module: "server/management/link-routes", mutates: true },
  { method: "POST", path: "/api/link/ephemeral", module: "server/management/link-routes", mutates: true },
  { method: "POST", path: "/api/link/ephemeral/renew", module: "server/management/link-routes", mutates: true },
  { method: "POST", path: "/api/link/recover", module: "server/management/link-routes", mutates: true },
  { method: "GET", path: "/api/link/recover", module: "server/management/link-routes", mutates: false },
  // server/management/link-child-ops-routes (reached through link-routes)
  { method: "POST", path: "/api/link/children/operations", module: "server/management/link-child-ops-routes", mutates: true },
  { method: "GET", path: "/api/link/children/jobs/{jobId}", module: "server/management/link-child-ops-routes", mutates: false, mechanism: "regex" },
  { method: "GET", path: "/api/link/children/policy", module: "server/management/link-child-ops-routes", mutates: false },
  { method: "PUT", path: "/api/link/children/policy", module: "server/management/link-child-ops-routes", mutates: true },
  { method: "POST", path: "/api/link/children/activity/clear", module: "server/management/link-child-ops-routes", mutates: true },
  // server/management/remote-workspace-routes
  { method: "GET", path: "/api/remote-workspace", module: "server/management/remote-workspace-routes", mutates: false },
  { method: "GET", path: "/api/remote-workspace/runtimes", module: "server/management/remote-workspace-routes", mutates: false },
  { method: "GET", path: "/api/remote-workspace/sessions", module: "server/management/remote-workspace-routes", mutates: false },
  { method: "POST", path: "/api/remote-workspace/pairing", module: "server/management/remote-workspace-routes", mutates: true, exempt: { reason: "session-only", why: "Creating a device enrollment grant authorizes another computer, so only a dashboard consent session may request one." } },
  { method: "POST", path: "/api/remote-workspace/sessions", module: "server/management/remote-workspace-routes", mutates: true, exempt: { reason: "session-only", why: "Starting a Hub-authenticated model session against a remote computer requires an interactive dashboard consent session." } },
  { method: "POST", path: "/api/remote-workspace/sessions/{id}/prompt", module: "server/management/remote-workspace-routes", mutates: true, mechanism: "regex", exempt: { reason: "session-only", why: "A prompt can execute tools on the selected remote computer and therefore requires an interactive dashboard consent session." } },
  { method: "DELETE", path: "/api/remote-workspace/devices/{id}", module: "server/management/remote-workspace-routes", mutates: true, mechanism: "regex", exempt: { reason: "session-only", why: "Revoking a Remote Workspace computer is an interactive dashboard identity action, not an admin-token automation verb." } },
  { method: "DELETE", path: "/api/remote-workspace/sessions/{id}", module: "server/management/remote-workspace-routes", mutates: true, mechanism: "regex", exempt: { reason: "session-only", why: "Stopping an interactive Remote Workspace model session belongs to the dashboard session that controls it." } },
  // server/management/system-routes
  { method: "GET", path: "/api/system/health", module: "server/management/system-routes", mutates: false },
  { method: "GET", path: "/api/system/memory", module: "server/management/system-routes", mutates: false },
  { method: "GET", path: "/api/system/windows-replace-retries", module: "server/management/system-routes", mutates: false, exempt: { reason: "deferred-verb", why: "Windows atomic-replace retry counters are an operator diagnostic held by the running proxy, with no command yet.", owner: "CLI parity slices 2-10", ownerDoc: "devlog/_plan/261227_cli_gui_parity/020_followups.md" } },
  { method: "POST", path: "/api/system/restart", module: "server/management/system-routes", mutates: true },
  // server/management/telemetry-routes
  { method: "GET", path: "/api/telemetry", module: "server/management/telemetry-routes", mutates: false },
  { method: "PUT", path: "/api/telemetry", module: "server/management/telemetry-routes", mutates: true, exempt: { reason: "session-only", why: "User-consent boundary in AGENTS_INSTALL.md: changing telemetry consent over HTTP requires a human dashboard session; CLI callers use ocx telemetry enable/disable." } },
  { method: "GET", path: "/api/telemetry/profile", module: "server/management/telemetry-routes", mutates: false },
  { method: "POST", path: "/api/telemetry/profile", module: "server/management/telemetry-routes", mutates: true, exempt: { reason: "session-only", why: "User-consent boundary in AGENTS_INSTALL.md: connecting a public profile over HTTP requires a human dashboard session; CLI callers use ocx telemetry profile connect in an interactive terminal." } },
  { method: "DELETE", path: "/api/telemetry/profile", module: "server/management/telemetry-routes", mutates: true },
  { method: "GET", path: "/api/telemetry/profile/rank", module: "server/management/telemetry-routes", mutates: false },
  // --- Further routes an equality scan of their own file cannot see. ---
  // Each carries `mechanism`; the reconciliation test counts these separately.
  { method: "GET", path: "/api/storage", module: "server/management/storage-log-guard-routes", mutates: false, mechanism: "negated-guard" },
  { method: "GET", path: "/api/routing-analytics", module: "server/management/routing-analytics-routes", mutates: false, mechanism: "negated-guard" },
  { method: "GET", path: "/api/system/codex-app-server", module: "server/management/system-routes", mutates: false, mechanism: "path-constant" },
  { method: "POST", path: "/api/system/codex-restart", module: "server/management/system-routes", mutates: true, mechanism: "path-constant" },
  { method: "POST", path: "/api/providers/reload", module: "server/management/provider-routes", mutates: true, mechanism: "path-constant", exempt: { reason: "capability-principal", why: "Gated on the local-provider-reload-capability principal (provider-routes.ts:467), not an operator action." } },
  { method: "GET", path: "/api/client-integrations/hermes/profiles", module: "server/management/hermes-profile-routes", mutates: false, mechanism: "path-constant", exempt: { reason: "gui-only", why: "The dashboard discovers selectable Hermes profiles; the CLI intentionally has no Hermes profile selector." } },
  { method: "GET", path: "/api/client-integrations/{clientId}", module: "server/management/integration-routes", mutates: false, mechanism: "prefix-decode" },
  { method: "PUT", path: "/api/client-integrations/{clientId}", module: "server/management/integration-routes", mutates: true, mechanism: "prefix-decode" },
  { method: "GET", path: "/api/request-history/{id}", module: "server/management/request-history-routes", mutates: false, mechanism: "slice" },
  { method: "GET", path: "/api/request-history/{id}/route-decision", module: "server/management/request-history-routes", mutates: false, mechanism: "ends-with" },
  { method: "PUT", path: "/api/providers/{provider}/alias", module: "server/management/model-routes", mutates: true, mechanism: "regex" },
  { method: "PUT", path: "/api/providers/{provider}/model-aliases", module: "server/management/model-routes", mutates: true, mechanism: "regex" },
  { method: "PUT", path: "/api/providers/{provider}/alias-template", module: "server/management/model-routes", mutates: true, mechanism: "regex" },
  { method: "GET", path: "/api/providers/{provider}/model-costs", module: "server/management/model-routes", mutates: false, mechanism: "regex" },
  { method: "PUT", path: "/api/providers/{provider}/model-costs", module: "server/management/model-routes", mutates: true, mechanism: "regex" },
  { method: "PUT", path: "/api/providers/{provider}/price-multiplier", module: "server/management/model-routes", mutates: true, mechanism: "regex", exempt: { reason: "deferred-verb", why: "The relay price multiplier is dashboard-edited; a CLI verb is not built yet.", owner: "price-catalog", ownerDoc: "structure/pricing.md" } },
  { method: "POST", path: "/api/pricing/refresh", module: "server/management/model-routes", mutates: true, exempt: { reason: "deferred-verb", why: "Forcing a public price-list refresh is a dashboard button; a CLI verb is not built yet.", owner: "price-catalog", ownerDoc: "structure/pricing.md" } },
  { method: "PUT", path: "/api/providers/{provider}/model-display-names", module: "server/management/model-routes", mutates: true, mechanism: "regex" },
  { method: "PUT", path: "/api/custom-models/{id}", module: "server/management/model-routes", mutates: true, mechanism: "regex" },
  { method: "DELETE", path: "/api/custom-models/{id}", module: "server/management/model-routes", mutates: true, mechanism: "regex" },
  { method: "GET", path: "/api/lab/subjects/{id}", module: "server/management/lab-routes", mutates: false, mechanism: "regex", exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  // server/management/session-inspector-routes
  { method: "GET", path: "/api/session-inspector/settings", module: "server/management/session-inspector-routes", mutates: false, exempt: { reason: "gui-only", why: "Session Inspector capture settings are driven interactively from the dashboard Session Manager tab." } },
  { method: "PUT", path: "/api/session-inspector/settings", module: "server/management/session-inspector-routes", mutates: true, exempt: { reason: "gui-only", why: "Session Inspector capture settings are toggled interactively from the dashboard Session Manager tab." } },
  { method: "GET", path: "/api/session-inspector/sessions", module: "server/management/session-inspector-routes", mutates: false, exempt: { reason: "gui-only", why: "The Session Manager session list backs the interactive prompt and cache inspector in the dashboard." } },
  { method: "POST", path: "/api/session-inspector/clear", module: "server/management/session-inspector-routes", mutates: true, exempt: { reason: "gui-only", why: "Clearing captured Session Inspector snapshots is an interactive dashboard action." } },
  { method: "GET", path: "/api/session-inspector/sessions/{id}", module: "server/management/session-inspector-routes", mutates: false, mechanism: "regex", exempt: { reason: "gui-only", why: "Inspecting a captured session tree and structured prompt view is a dashboard-only surface." } },
  { method: "DELETE", path: "/api/session-inspector/sessions/{id}", module: "server/management/session-inspector-routes", mutates: true, mechanism: "regex", exempt: { reason: "gui-only", why: "Deleting an individual captured Session Inspector entry is an interactive dashboard action." } },
  { method: "GET", path: "/api/session-inspector/sessions/{id}/turns/{turnId}", module: "server/management/session-inspector-routes", mutates: false, mechanism: "regex", exempt: { reason: "gui-only", why: "Inspecting an individual captured turn payload is a dashboard-only surface." } },
  { method: "GET", path: "/api/lab/events/{id}", module: "server/management/lab-routes", mutates: false, mechanism: "regex", exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "GET", path: "/api/lab/artifacts/{digest}", module: "server/management/lab-routes", mutates: false, mechanism: "regex", exempt: { reason: "local-transport", why: "ocx lab reads the same rows from the local SQLite projection; src/cli/lab.ts imports ../lab/query directly and never fetches /api/lab." } },
  { method: "POST", path: "/api/lab/automation/runs/{id}/cancel", module: "server/management/lab-automation-routes", mutates: true, mechanism: "regex", exempt: { reason: "deferred-verb", why: "Lab automation run cancellation has no CLI verb yet. A local SQLite read cannot drive it, so local-transport does not apply.", owner: "wp7", ownerDoc: "devlog/_plan/260828_ocx_agentic_control/060_phase_gui_parity.md" } },
];
