import type { TKey } from "../i18n/translation-context";

type SubscriptionCliWarning = {
  key: TKey;
  cmd: string;
  /** Optional API-key provider alternative; omitted when no separate API-key preset exists (e.g. Cursor). */
  apiProvider?: string;
  vars?: { cli: string; plan: string };
  /** Terminal command the user runs locally to sign in or switch accounts on this vendor CLI. */
  loginCmd: string;
  /** Human-readable CLI name for local sign-in instructions. */
  cliName: string;
};

/** Per adapter: the warning shown in place of a key field, its CLI command, optional key-billed alternative, and local sign-in command. */
const SUBSCRIPTION_CLI_WARNINGS: Readonly<Record<string, SubscriptionCliWarning>> = {
  "claude-cli": {
    key: "modal.subscriptionCliWarning",
    cmd: "claude -p",
    apiProvider: "anthropic-apikey",
    vars: { cli: "Claude Code CLI", plan: "Claude" },
    loginCmd: "claude auth login",
    cliName: "Claude Code CLI",
  },
  "step-cli": {
    key: "modal.subscriptionCliWarning",
    cmd: "step --sdk-stdio",
    apiProvider: "stepfun",
    vars: { cli: "StepCode CLI", plan: "Step Plan" },
    loginCmd: "step login",
    cliName: "StepCode CLI",
  },
  "agy-acp": {
    key: "modal.subscriptionCliWarningAgy",
    cmd: "agy acp",
    apiProvider: "google",
    loginCmd: "ocx account agy add",
    cliName: "Antigravity CLI",
  },
  "vibe-acp": {
    key: "modal.subscriptionCliWarning",
    cmd: "vibe-acp",
    apiProvider: "mistral",
    vars: { cli: "Mistral Vibe agent", plan: "Mistral Vibe" },
    loginCmd: "vibe",
    cliName: "Mistral Vibe CLI",
  },
  "cursor-acp": {
    key: "modal.subscriptionCliWarningNoApi",
    cmd: "cursor-agent --disable-auto-update acp",
    vars: { cli: "Cursor CLI", plan: "Cursor" },
    loginCmd: "cursor-agent login",
    cliName: "Cursor CLI",
  },
  "grok-acp": {
    key: "modal.subscriptionCliWarning",
    cmd: "grok agent --no-leader stdio",
    apiProvider: "xai",
    vars: { cli: "Grok Build CLI", plan: "Grok" },
    loginCmd: "grok login",
    cliName: "Grok Build CLI",
  },
  "codex-app-server": {
    key: "modal.subscriptionCliWarning",
    cmd: "codex app-server",
    apiProvider: "openai-apikey",
    vars: { cli: "Codex CLI", plan: "ChatGPT / Codex" },
    loginCmd: "codex login",
    cliName: "Codex CLI",
  },
};

function isAcpSdkAdapter(adapter: string | null | undefined): boolean {
  const normalized = (adapter ?? "").trim();
  if (!normalized) return false;
  return Object.hasOwn(SUBSCRIPTION_CLI_WARNINGS, normalized) || normalized.endsWith("-acp");
}

export function isSubscriptionCliProvider(provider: { adapter?: string | null }): boolean {
  return isAcpSdkAdapter(provider.adapter);
}

/** The add-provider warning for a subscription CLI row, or undefined for any other row. */
export function subscriptionCliWarning(provider: { adapter?: string | null }): SubscriptionCliWarning | undefined {
  const adapter = (provider.adapter ?? "").trim();
  return Object.hasOwn(SUBSCRIPTION_CLI_WARNINGS, adapter) ? SUBSCRIPTION_CLI_WARNINGS[adapter] : undefined;
}
