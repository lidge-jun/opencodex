/**
 * Removed provider ids that still name a live successor.
 *
 * `devin-cli` was merged into `devin` (import-first login absorbed the CLI
 * credential import; devlog/_fin/260913_devin_provider_merge). The id can
 * still arrive here from a saved config row or a stored credential slot that
 * the startup migration has not rekeyed yet, and from a user typing the old
 * name at `ocx login`. It is deliberately NOT an OAUTH_PROVIDERS entry:
 * keeping one would re-expose it as a separate dashboard/login row, and its
 * `oauthConfig("devin-cli")` would throw at module load once the registry row
 * is gone. The alias map covers the paths that must keep working — refresh
 * policy resolution in `src/oauth/index.ts`, and the login-cli dispatch that warns and reroutes.
 * The map lives outside the vendor table so Devin login can read it without importing
 * the table that imports Devin.
 */
export const DEPRECATED_OAUTH_PROVIDER_ALIASES: Record<string, string> = {
  "devin-cli": "devin",
};
