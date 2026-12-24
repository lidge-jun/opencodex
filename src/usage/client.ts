import { redactSecretString } from "../lib/redact";
export const OPENVIKING_USAGE_CLIENTS = ["openviking-vlm", "openviking-planner", "vikingbot"] as const;

/** A bounded, observational client label. Header values themselves are never returned. */
export const USAGE_CLIENTS = [
  "codex_cli", "codex_desktop", "codex_ide", "orca", "claude_code", "claude_desktop",
  "grok", "opencode", "hermes", "aside", "antigravity", "agy", "t3code", "goat", ...OPENVIKING_USAGE_CLIENTS, "other", "unknown",
] as const;

export type UsageClient = (typeof USAGE_CLIENTS)[number];

const KNOWN_CLIENTS: ReadonlySet<string> = new Set(USAGE_CLIENTS);
const MAX_HEADER_LENGTH = 1024;
/**
 * T3 Code sets Codex's originator to "T3 Code", and so do GOAT releases before "goat2". Those are told
 * apart by GOAT's `initialize` clientInfo name, which Codex appends to its User-Agent as a final
 * `(GOAT; <version>)` suffix. GOAT releases that send "goat2" are recognized by it directly.
 */
const GOAT_CLIENT_INFO_SUFFIX_RE = / \(GOAT; [A-Za-z0-9][A-Za-z0-9._+-]*\)$/;

/** Preserve absence on legacy rows; a present invalid value is explicitly unknown. */
export function normalizeRecordedClient(value: unknown): UsageClient | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && KNOWN_CLIENTS.has(value) ? value as UsageClient : "unknown";
}

/**
 * Classify only signatures established by existing client fixtures or upstream sources.
 * These headers can be supplied by callers and must never authorize an action.
 */
export function classifyUsageClient(headers: Headers): UsageClient {
  const originator = headers.get("originator") ?? "";
  const userAgent = headers.get("user-agent") ?? "";
  if (originator.length > MAX_HEADER_LENGTH || userAgent.length > MAX_HEADER_LENGTH) return "unknown";

  let originClient: UsageClient | undefined;
  if (originator === "codex_cli_rs" || originator === "codex-tui" || originator === "codex_exec") originClient = "codex_cli";
  else if (originator === "Codex Desktop" || originator === "codex_desktop") originClient = "codex_desktop";
  else if (originator === "codex_vscode") originClient = "codex_ide";
  else if (originator === "orca_desktop") originClient = "orca";
  else if (originator === "opencode") originClient = "opencode";
  else if (originator === "hermes") originClient = "hermes";
  else if (originator === "T3 Code") originClient = "t3code";
  else if (originator === "goat2") originClient = "goat";
  else originClient = OPENVIKING_USAGE_CLIENTS.find(client => client === originator);

  const claudeEntrypoint = /^claude-cli\/[A-Za-z0-9][A-Za-z0-9._+-]* \(external, ([A-Za-z0-9._-]+)(?:, [^,()]+)*\)$/i.exec(userAgent)?.[1]?.toLowerCase();
  let agentClient: UsageClient | undefined;
  if (claudeEntrypoint === "cli" || claudeEntrypoint === "sdk-cli") agentClient = "claude_code";
  else if (claudeEntrypoint === "claude-desktop" || claudeEntrypoint === "claude-desktop-3p" || claudeEntrypoint === "local-agent") agentClient = "claude_desktop";
  else if (/^claude-code\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "claude_code";
  else if (/^HermesAgent\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "hermes";
  else if (/^opencode\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "opencode";
  else if (/^codex_cli_rs\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "codex_cli";
  else if (/^codex_exec\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "codex_cli";
  else if (/^orca_desktop\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/.test(userAgent)) agentClient = "orca";
  else if (/^T3 Code\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "t3code";
  else if (/^goat2\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "goat";
  // Antigravity desktop sends `antigravity/hub/<ver> (...)`; the agy CLI talks through Google's GenAI SDK
  // with no originator. The SDK prefix alone is generic, so a caller with its own originator keeps its name.
  else if (/^antigravity\/(?:hub\/)?[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "antigravity";
  else if ((!originator || originClient) && /^google-genai-sdk\/[A-Za-z0-9][A-Za-z0-9._+-]*(?:\s|$)/i.test(userAgent)) agentClient = "agy";
  if (originClient && agentClient && originClient !== agentClient
    && !(originClient.startsWith("codex_") && agentClient.startsWith("codex_"))) return "unknown";
  const client = originClient ?? agentClient ?? "unknown";
  return client === "t3code" && GOAT_CLIENT_INFO_SUFFIX_RE.test(userAgent) ? "goat" : client;
}

const CLIENT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** An unbroken letters-and-digits run this long, with at least one of each, reads as a key, not a word. */
const KEY_LIKE_RUN_RE = /(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{16,}/;
/** Google API keys (`AIza` + 35 chars) can carry `-`/`_` separators that split alphanumeric runs below 16 chars. */
const GOOGLE_API_KEY_RE = /aiza[a-z0-9_-]{35}/i;

/**
 * A product name is a short word chain such as `curl`, `python-requests` or `multica-agent-sdk`.
 * A token the shared secret redactor would mask (`sk-…`, `ghp_…`), a Google API-key shape, or one
 * carrying a long mixed letters-and-digits run, is credential-shaped: a caller can put a key in
 * `originator`, and the name is persisted in request logs and usage rows, so such a token is never a name.
 */
function isProductName(token: string): boolean {
  return CLIENT_NAME_RE.test(token)
    && !KEY_LIKE_RUN_RE.test(token)
    && !GOOGLE_API_KEY_RE.test(token)
    && redactSecretString(token) === token;
}

/**
 * A bounded product name for a client the closed roster does not recognize, so the usage report
 * can say "curl" or "multica-agent-sdk" instead of "unknown". Only the first product token of the
 * originator or User-Agent is kept, lowercased and without its version; anything that does not
 * fit the pattern is dropped rather than truncated.
 */
export function usageClientName(headers: Headers): string | undefined {
  const originator = (headers.get("originator") ?? "").trim();
  const userAgent = (headers.get("user-agent") ?? "").trim();
  if (originator.length > MAX_HEADER_LENGTH || userAgent.length > MAX_HEADER_LENGTH) return undefined;
  const claudeEntrypoint = /^claude-cli\/\S+ \(external, ([A-Za-z0-9._-]+)/i.exec(userAgent)?.[1]?.toLowerCase();
  const token = claudeEntrypoint === "sdk-ts" || claudeEntrypoint === "sdk-py" ? "claude-agent-sdk"
    : claudeEntrypoint ? `claude-cli-${claudeEntrypoint}`
    : (originator || userAgent).split(/[\s/;(]/, 1)[0]!.toLowerCase();
  return isProductName(token) ? token : undefined;
}

export function normalizeUsageClientName(value: unknown): string | undefined {
  return typeof value === "string" && isProductName(value) ? value : undefined;
}

/** Request-log fields for the caller: the closed label, plus a name only when the label is unknown. */
export function usageClientLogContext(headers: Headers): { client: UsageClient; clientName?: string } {
  const client = classifyUsageClient(headers);
  const clientName = client === "unknown" ? usageClientName(headers) : undefined;
  return clientName ? { client, clientName } : { client };
}

export function clientNameField(value: unknown): { clientName?: string } {
  const clientName = normalizeUsageClientName(value);
  return clientName ? { clientName } : {};
}
