/**
 * Management routes whose request always means a write of config.json, as declared in
 * `route-registry.ts`. A file from a later build refuses them before the handler changes anything else,
 * such as a credential store, a client's file or a remote host.
 *
 * Add a new route here when it always saves the config. When some of its requests do not, because they
 * change nothing, cancel something or replay a recorded outcome, leave it out and call `assertPersistedConfigNotNewer` in the handler before the first change.
 */
export const CONFIG_WRITE_ROUTES: readonly string[] = [
  "PUT /api/advisor/settings",
  "PUT /api/auto-review-settings",
  "PUT /api/claude-code",
  "PUT /api/claude-desktop",
  "POST /api/claude-desktop/apply",
  "PUT /api/claude-desktop/first-party-bindings",
  "POST /api/claude-remote",
  "DELETE /api/claude-remote/{host}",
  "PUT /api/client-integrations/aside",
  "PUT /api/client-integrations/aside/profiles",
  "DELETE /api/client-integrations/aside/profiles/journal",
  "PUT /api/client-integrations/aside/profiles/{profileId}",
  "DELETE /api/client-integrations/aside/profiles/{profileId}/journal",
  "POST /api/client-integrations/aside/profiles/{profileId}/restore",
  "DELETE /api/codex-auth/accounts",
  "PUT /api/codex-auth/accounts/alias",
  "PUT /api/codex-auth/accounts/credits",
  "PUT /api/codex-auth/accounts/priority",
  "PUT /api/codex-auth/accounts/use-remaining",
  "PUT /api/codex-auth/active",
  "PUT /api/codex-auth/auto-switch",
  "POST /api/codex-auth/login",
  "PUT /api/codex-auth/preserve-signed-in",
  "POST /api/codex/desktop-compatibility/settings",
  "PUT /api/combo-suggestions",
  "POST /api/combo-suggestions/save",
  "DELETE /api/combos",
  "PUT /api/combos",
  "POST /api/custom-models",
  "DELETE /api/custom-models/{id}",
  "PUT /api/custom-models/{id}",
  "PUT /api/default-aliases",
  "PUT /api/disabled-models",
  "PUT /api/effort-caps",
  "PUT /api/fallback",
  "PUT /api/grok/selection",
  "PUT /api/injection-model",
  "DELETE /api/keys",
  "POST /api/keys",
  "DELETE /api/keys/rotate",
  "POST /api/keys/rotate",
  "POST /api/keys/rotate/commit",
  "POST /api/link/issue",
  "POST /api/link/join",
  "PUT /api/model-discovery",
  "POST /api/model-discovery/acknowledge",
  "PUT /api/model-presets",
  "PUT /api/model-visibility",
  "PUT /api/native-integrations/claude-desktop",
  "PUT /api/native-integrations/codex",
  "PUT /api/native-integrations/grok",
  "PUT /api/native-reasoning-retention",
  "POST /api/oauth/login",
  "PUT /api/pool/settings",
  "PATCH /api/protocols/settings",
  "PUT /api/provider-context-caps",
  "DELETE /api/providers",
  "PATCH /api/providers",
  "POST /api/providers",
  "PUT /api/providers",
  "POST /api/providers/keychain",
  "DELETE /api/providers/keys",
  "POST /api/providers/keys",
  "PUT /api/providers/keys/active",
  "PUT /api/providers/keys/alias",
  "PUT /api/providers/keys/pause",
  "PUT /api/providers/{provider}/alias",
  "PUT /api/providers/{provider}/alias-template",
  "PUT /api/providers/{provider}/model-aliases",
  "PUT /api/providers/{provider}/model-costs",
  "PUT /api/providers/{provider}/model-display-names",
  "PUT /api/providers/{provider}/price-multiplier",
  "DELETE /api/routing-profiles",
  "PUT /api/routing-profiles",
  "PUT /api/selected-models",
  "PUT /api/shadow-call-settings",
  "PUT /api/sidecar-settings",
  "PUT /api/storage/cleanup-policy",
  "POST /api/storage/codex-logs/protect",
  "POST /api/storage/codex-logs/repair",
  "POST /api/storage/codex-logs/unprotect",
  "PUT /api/subagent-model-fallback",
  "PUT /api/subagent-models",
  "PUT /api/workflow-budget/settings",
];

const PATTERNS = CONFIG_WRITE_ROUTES.map(route => {
  const [method, path] = route.split(" ") as [string, string];
  return { method, segments: path.split("/") };
});

/** Whether this request is one of the declared config writes. */
export function writesConfigFile(method: string, pathname: string): boolean {
  const segments = pathname.split("/");
  return PATTERNS.some(route => route.method === method && route.segments.length === segments.length
    && route.segments.every((segment, index) => segment.startsWith("{") || segment === segments[index]));
}
