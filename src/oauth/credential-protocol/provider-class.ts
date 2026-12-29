/**
 * What each login provider allows after an exchange whose outcome is not known (OCP1, 5.6).
 *
 * A provider that is missing here is never replayed. An entry may be relaxed only with evidence that
 * the provider accepts the same refresh token twice.
 */
export interface CredentialProviderPolicy {
  /** durable: a long-lived key without an exchange, so no lease and no record. */
  class: "never-replay" | "durable";
  /** Fixed name of the token authority. Rows that can share a refresh token share it. */
  issuer: string;
  /** A success without a new refresh token: the old one stays valid (RFC 6749, 6), or the login is over. */
  omittedRefresh: "reusable" | "rejected";
  /** 429 normally refuses a request before any rotation. */
  rateLimited: "refused" | "uncertain";
  /** Status codes that this provider documents as a refusal even without an OAuth error code. */
  refusedStatuses?: readonly number[];
  /** Codes outside the OAuth vocabulary that end a login at this provider. */
  terminalCodes?: readonly string[];
}

const rotating = (issuer: string, extra: Partial<CredentialProviderPolicy> = {}): CredentialProviderPolicy =>
  Object.freeze({ class: "never-replay", issuer, omittedRefresh: "reusable", rateLimited: "refused", ...extra });
const durable = (id: string): CredentialProviderPolicy =>
  Object.freeze({ class: "durable", issuer: "provider:" + id, omittedRefresh: "reusable", rateLimited: "refused" });

const ANTHROPIC = "https://api.anthropic.com";
const XAI = "https://auth.x.ai";
/** ChatGPT logins: the single slot, the Codex pool and the native Codex login. */
export const CHATGPT_CREDENTIAL_ISSUER = "https://auth.openai.com";

export const CREDENTIAL_PROVIDER_POLICIES: Readonly<Record<string, CredentialProviderPolicy>> = Object.freeze({
  anthropic: rotating(ANTHROPIC),
  anthropic2: rotating(ANTHROPIC),
  chatgpt: rotating(CHATGPT_CREDENTIAL_ISSUER),
  // Single-use tokens. Any answer, 429 included, may follow their consumption.
  nous: rotating("https://portal.nousresearch.com", { omittedRefresh: "rejected", rateLimited: "uncertain" }),
  xai: rotating(XAI),
  "grok-legacy-oauth": rotating(XAI),
  // Every 400 is a refusal: the refresh already falls back to the token of the Kiro CLI on it.
  // bad_credentials is how the adapter names the desktop service's 401 for a dead login.
  kiro: rotating("https://auth.desktop.kiro.dev", { refusedStatuses: [400], terminalCodes: ["bad_credentials"] }),
  kimi: rotating("https://auth.kimi.com"),
  cursor: rotating("https://api2.cursor.sh"),
  "google-antigravity": rotating("https://oauth2.googleapis.com"),
  "google-colab": rotating("https://oauth2.googleapis.com"),
  "github-copilot": rotating("https://github.com"),
  "m365-copilot": rotating("https://login.microsoftonline.com"),
  "workbuddy-ai": rotating("https://www.workbuddy.ai"),
  "command-code": durable("command-code"),
  devin: durable("devin"),
  "dsh-account": durable("dsh-account"),
  "meta-muse": durable("meta-muse"),
  "orcarouter-oauth": durable("orcarouter-oauth"),
  zed: durable("zed"),
});

export function credentialProviderPolicy(provider: string): CredentialProviderPolicy {
  return Object.hasOwn(CREDENTIAL_PROVIDER_POLICIES, provider)
    ? CREDENTIAL_PROVIDER_POLICIES[provider]!
    : rotating("provider:" + provider);
}
