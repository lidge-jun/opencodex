import { DEPRECATED_OAUTH_PROVIDER_ALIASES } from "./deprecated-provider-aliases";
import { unavailableProviders } from "../providers/registry";
import type { OAuthController, OAuthCredentials } from "./types";
import type { OcxConfig, OcxProviderConfig, RefreshPolicy } from "../types";
import type { LoginOpts } from "./index";
import type { ReportRotatedToken } from "./credential-protocol/exchange";
import { loginKiro, refreshKiroToken } from "./kiro";
import { loginXai, refreshXaiToken } from "./xai";
import {
  acquireGrokLegacyOAuthToken,
  refreshGrokLegacyOAuthToken,
} from "../providers/grok-legacy-oauth";
import { anthropicOAuthDefinition } from "./anthropic-oauth-definitions";
import { loginKimi, refreshKimiToken } from "./kimi";
import { loginNous, refreshNousToken } from "./nous";
import { loginChatGPT, refreshChatGPTToken } from "./chatgpt";
import { loginAntigravity, refreshAntigravityToken } from "./google-antigravity";
import { loginCursor, refreshCursorToken } from "./cursor";
import { loginZed, refreshZedToken } from "./zed";
import { loginDevin, refreshDevinToken } from "./devin";
import { loginGithubCopilot, refreshGithubCopilotToken } from "./github-copilot";
import { loginM365Copilot, refreshM365CopilotToken } from "./m365-copilot";
import { loginCommandCode, refreshCommandCodeToken } from "./command-code";
import { loginMetaMuse, refreshMetaMuseToken } from "./meta-muse";
import { loginWorkBuddy, refreshWorkBuddyToken } from "./workbuddy";
import { DSH_ACCOUNT_AUTH } from "./dsh";
import { loginOrcaRouter, orcaRouterInferenceBaseUrl, refreshOrcaRouterKey } from "./orcarouter";
import { deriveOAuthDefaultModel, deriveOAuthProviderConfig } from "../providers/derive";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";

interface OAuthLoginDef {
  login(ctrl: OAuthController, opts?: LoginOpts, providerConfig?: OcxProviderConfig): Promise<OAuthCredentials>;
  refresh(
    refreshToken: string,
    signal?: AbortSignal,
    credential?: OAuthCredentials,
    /** Store row being refreshed; passed by the generic lock only. */
    accountId?: string,
    onRotated?: ReportRotatedToken,
  ): Promise<OAuthCredentials>;
  defaultRefreshPolicy?: RefreshPolicy;
  /** Provider-hosted page that DISPLAYS the code; its presence enables `codeMode`. */
  codeRedirectUri?: string;
  /** Has an RFC 8628 device grant besides its browser login; `flow: "device"` selects it. */
  deviceLogin?: true;
}

/** A sign-in that serves models: its first login writes a `config.providers` row. */
interface OAuthModelProviderDef extends OAuthLoginDef {
  loginOnly?: undefined;
  signedIn?: undefined;
  endSignIn?: undefined;
  /** provider entry written into config.json on first login. */
  providerConfig: OcxProviderConfig;
  /** Resolve login-owned config from the latest disk state (for configurable OAuth origins). */
  resolveProviderConfig?: (config: OcxConfig) => OcxProviderConfig;
  defaultModel: string;
}

/** A sign-in that serves no models. It owns no row, preset or default model. */
interface OAuthLoginOnlyProviderDef extends OAuthLoginDef {
  loginOnly: true;
  /** A login has saved or renewed an account. */
  signedIn?(): Promise<void>;
  /**
   * Runs `commit`, which removes the credential of one account. It is the last chance to use that
   * credential, for example to give back what the feature holds in the account.
   */
  endSignIn?<T>(accountId: string, commit: () => Promise<T>): Promise<{ value: T; warning?: string; cleanupIncomplete?: true }>;
  providerConfig?: undefined;
  resolveProviderConfig?: undefined;
  defaultModel?: undefined;
}

export type OAuthProviderDef = OAuthModelProviderDef | OAuthLoginOnlyProviderDef;

export function oauthConfig(id: string): OcxProviderConfig {
  const config = deriveOAuthProviderConfig(id);
  if (!config) throw new Error(`OAuth provider missing from registry: ${id}`);
  return config;
}

function oauthDefaultModel(id: string): string {
  const model = deriveOAuthDefaultModel(id);
  if (!model) throw new Error(`OAuth provider missing default model in registry: ${id}`);
  return model;
}

const definitions: Record<string, () => OAuthProviderDef> = {
  "m365-copilot": () => ({
    login: loginM365Copilot, refresh: refreshM365CopilotToken,
    providerConfig: oauthConfig("m365-copilot"), defaultModel: oauthDefaultModel("m365-copilot"),
    defaultRefreshPolicy: "lazy-only",
  }),
  "workbuddy-ai": () => ({
    login: loginWorkBuddy, refresh: refreshWorkBuddyToken,
    providerConfig: oauthConfig("workbuddy-ai"), defaultModel: oauthDefaultModel("workbuddy-ai"),
    defaultRefreshPolicy: "lazy-only",
  }),
  "dsh-account": () => ({
    ...DSH_ACCOUNT_AUTH,
    providerConfig: oauthConfig("dsh-account"),
    defaultModel: oauthDefaultModel("dsh-account"),
  }),
  "command-code": () => ({
    // Add-account/reauth must not reimport the current local CLI credential.
    login: (ctrl, opts) => loginCommandCode(ctrl, { importLocal: opts?.forceLogin ? "off" : "fallback" }),
    refresh: refreshCommandCodeToken,
    providerConfig: oauthConfig("command-code"),
    defaultModel: oauthDefaultModel("command-code"),
    defaultRefreshPolicy: "disabled",
  }),
  "orcarouter-oauth": () => ({
    login: (ctrl, _opts, providerConfig) => loginOrcaRouter(ctrl, {
      baseUrl: process.env.ORCAROUTER_API_BASE_URL
        ?? process.env.ORCAROUTER_BASE_URL
        ?? providerConfig?.baseUrl,
      authBaseUrl: process.env.ORCAROUTER_AUTH_BASE_URL,
    }),
    refresh: refreshOrcaRouterKey,
    providerConfig: oauthConfig("orcarouter-oauth"),
    resolveProviderConfig: config => ({
      ...oauthConfig("orcarouter-oauth"),
      baseUrl: orcaRouterInferenceBaseUrl(
        process.env.ORCAROUTER_API_BASE_URL
          ?? process.env.ORCAROUTER_BASE_URL
          ?? config.providers["orcarouter-oauth"]?.baseUrl,
      ),
    }),
    defaultModel: oauthDefaultModel("orcarouter-oauth"),
    // The credential is a durable API key. There is no refresh endpoint.
    defaultRefreshPolicy: "disabled",
  }),
  xai: () => ({
    // forceLogin skips the local grok-cli import so a SECOND account can be chosen in the browser.
    login: (ctrl, opts) => loginXai(ctrl, { importLocal: opts?.forceLogin ? "off" : "fallback", device: opts?.flow === "device" }),
    deviceLogin: true,
    refresh: refreshXaiToken,
    providerConfig: oauthConfig("xai"),
    defaultModel: oauthDefaultModel("xai"),
  }),
  "grok-legacy-oauth": () => ({
    // Standalone legacy xAI Grok OAuth provider (RFC 8628 device flow against auth.x.ai).
    // Owns its own isolated `grok-legacy-oauth` credential slot; never imports ~/.grok/auth.json
    // and never shares credentials with `xai`, `grok-acp`, or `cursor`.
    login: ctrl => acquireGrokLegacyOAuthToken(ctrl),
    deviceLogin: true,
    refresh: (rt, signal, _credential, _accountId, onRotated) => refreshGrokLegacyOAuthToken(rt, { signal, onRotated }),
    providerConfig: oauthConfig("grok-legacy-oauth"),
    defaultModel: oauthDefaultModel("grok-legacy-oauth"),
    defaultRefreshPolicy: "lazy-only",
  }),
  anthropic: () => anthropicOAuthDefinition("anthropic"),
  anthropic2: () => anthropicOAuthDefinition("anthropic2"),
  kimi: () => ({
    login: (ctrl) => loginKimi(ctrl),
    refresh: (rt, signal, _credential, _accountId, onRotated) => refreshKimiToken(rt, { signal, onRotated }),
    providerConfig: oauthConfig("kimi"),
    defaultModel: oauthDefaultModel("kimi"),
  }),
  "meta-muse": () => ({
    // Add-account/reauth must not reimport the credential already on disk; it starts the
    // device grant instead, the same mapping command-code uses above.
    login: (ctrl, opts) => loginMetaMuse(ctrl, {}, { importLocal: opts?.forceLogin ? "off" : "fallback" }),
    refresh: refreshMetaMuseToken,
    providerConfig: oauthConfig("meta-muse"),
    defaultModel: oauthDefaultModel("meta-muse"),
    // Static API key that Meta scopes to its own CLI. Never generate unattended traffic
    // on it — same posture as anthropic, for the same reason: the vendor restricts use
    // outside its own client, so every exchange stays attributable to a user action.
    defaultRefreshPolicy: "disabled",
  }),
  nous: () => ({
    // Nous Portal device-grant login (RFC 8628) against portal.nousresearch.com.
    // The access token is the per-request inference JWT (scope inference:invoke).
    // Refresh tokens are single-use and rotated server-side on every refresh:
    // keep background refresh lazy-only (the default) so concurrent refreshes
    // cannot trip the Portal's token-reuse revocation.
    login: (ctrl) => loginNous(ctrl),
    refresh: refreshNousToken,
    providerConfig: oauthConfig("nous"),
    defaultModel: oauthDefaultModel("nous"),
    // Single-use rotating refresh tokens must never be background-refreshed
    // proactively: concurrent refreshes would trip the Portal's reuse
    // revocation. Anchor the lazy-only default explicitly so it cannot be
    // silently overridden to proactive.
    defaultRefreshPolicy: "lazy-only",
  }),
  kiro: () => ({
    login: (ctrl, opts) => loginKiro(ctrl, { forceLogin: opts?.forceLogin }),
    refresh: refreshKiroToken,
    providerConfig: oauthConfig("kiro"),
    defaultModel: oauthDefaultModel("kiro"),
  }),
  "google-antigravity": () => ({
    login: (ctrl, opts) => loginAntigravity(ctrl, { forceAccountSelect: opts?.forceLogin === true }),
    refresh: refreshAntigravityToken,
    providerConfig: oauthConfig("google-antigravity"),
    defaultModel: oauthDefaultModel("google-antigravity"),
  }),
  cursor: () => ({
    login: (ctrl, opts) => loginCursor(ctrl, undefined, { forceLogin: opts?.forceLogin }),
    refresh: refreshCursorToken,
    providerConfig: oauthConfig("cursor"),
    defaultModel: oauthDefaultModel("cursor"),
  }),
  zed: () => ({
    login: ctrl => loginZed(ctrl),
    refresh: refreshZedToken,
    providerConfig: oauthConfig("zed"),
    defaultModel: oauthDefaultModel("zed"),
    defaultRefreshPolicy: "disabled",
  }),
  devin: () => ({
    // Import-first: adopts a signed-in Devin CLI credential when one exists and
    // only then falls back to the Auth0 browser flow. forceLogin skips the
    // import so reauth/add-account can reach a different account than the CLI's.
    login: (ctrl, opts) => loginDevin(ctrl, opts),
    refresh: refreshDevinToken,
    providerConfig: oauthConfig("devin"),
    defaultModel: oauthDefaultModel("devin"),
    defaultRefreshPolicy: "disabled",
  }),
  "github-copilot": () => ({
    login: (ctrl, _opts, providerConfig) => loginGithubCopilot(ctrl, providerConfig),
    refresh: refreshGithubCopilotToken,
    providerConfig: oauthConfig("github-copilot"),
    defaultModel: oauthDefaultModel("github-copilot"),
    // Unofficial Copilot bridge — keep proactive traffic lazy-only (no background guardian spam).
    defaultRefreshPolicy: "lazy-only",
  }),
  chatgpt: () => ({
    login: (ctrl, opts) => loginChatGPT(ctrl, { forceLogin: opts?.forceLogin, flow: opts?.flow }),
    refresh: (rt, signal, _credential, _accountId, onRotated) => refreshChatGPTToken(rt, { signal, onRotated }),
    providerConfig: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" as const },
    defaultModel: "gpt-5.6-luna",
  }),
  [GOOGLE_COLAB_PROVIDER_ID]: () => ({
    loginOnly: true,
    // Loaded on use: the login asks the optional Colab state for an imported Google client.
    login: async ctrl => (await import("./google-colab")).loginGoogleColab(ctrl),
    refresh: async (rt, signal, _credential, _accountId, onRotated) =>
      (await import("./google-colab")).refreshGoogleColabToken(rt, signal, onRotated),
    signedIn: async () => (await import("../colab/service")).cleanUpColabRuntimes(),
    endSignIn: async (accountId, commit) => (await import("../colab/service")).endColabSignIn(accountId, commit),
    defaultRefreshPolicy: "lazy-only",
  }),
};

// Do not construct seeds for future providers on this engine. Missing seeds
// for supported definitions still raise the original invariant errors.
export const OAUTH_PROVIDERS: Record<string, OAuthProviderDef> = Object.fromEntries(
  Object.entries(definitions)
    .filter(([id]) => !unavailableProviders.has(id === "chatgpt" ? "openai" : id))
    .map(([id, create]) => [id, create()]),
);

export function isOAuthProvider(name: string): boolean {
  return name in OAUTH_PROVIDERS;
}

export function isPublicOAuthProvider(name: string): boolean {
  return name !== "chatgpt" && isOAuthProvider(name);
}

/** Providers that can log in from a displayed code, with no inbound port and no browser here. */
export function supportsCodeLoginMode(name: string): boolean {
  return OAUTH_PROVIDERS[name]?.codeRedirectUri !== undefined;
}

/** Providers that can log in with a device grant: a URL and a short code, approved in any browser. */
export function supportsDeviceLoginMode(name: string): boolean {
  return OAUTH_PROVIDERS[name]?.deviceLogin === true;
}

function isRefreshPolicy(value: unknown): value is RefreshPolicy {
  return value === "proactive" || value === "lazy-only" || value === "disabled";
}

export function resolveRefreshPolicy(provider: string, config: OcxConfig): RefreshPolicy {
  const override = config.providers[provider]?.refreshPolicy;
  if (isRefreshPolicy(override)) return override;
  // Resolve through the alias map so a lingering `devin-cli` row inherits
  // devin's "disabled" policy. Without it the row would fall to "lazy-only"
  // and the guardian would attempt refreshes Cognition has no endpoint for,
  // marking the account needsReauth on a durable key that cannot refresh.
  const def = OAUTH_PROVIDERS[DEPRECATED_OAUTH_PROVIDER_ALIASES[provider] ?? provider];
  return def?.defaultRefreshPolicy ?? "lazy-only";
}

/** Provider ids that support real OAuth login (drives the GUI's "Log in with …" buttons). */
export function listOAuthProviders(): string[] {
  return Object.keys(OAUTH_PROVIDERS).filter(isPublicOAuthProvider);
}
