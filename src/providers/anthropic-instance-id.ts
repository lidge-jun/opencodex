/** Identity of the two builtin Anthropic OAuth account-pool instances. */
export const ANTHROPIC_INSTANCE_IDS = ["anthropic", "anthropic2"] as const;
export type AnthropicInstanceId = typeof ANTHROPIC_INSTANCE_IDS[number];

/** The canonical pool. Bare `claude-*` inference, Claude Code caller-forward and CLI import stay here. */
export const ANTHROPIC_PRIMARY_INSTANCE: AnthropicInstanceId = "anthropic";
/** The second, independent pool ("Anthropic · Pool 2"). Browser OAuth only. */
export const ANTHROPIC_POOL2_INSTANCE: AnthropicInstanceId = "anthropic2";

export type AnthropicInstanceRow = {
  adapter?: string;
  authMode?: string;
  baseUrl?: string;
  anthropicOAuthInstance?: unknown;
};

export function isAnthropicInstanceId(value: unknown): value is AnthropicInstanceId {
  return value === "anthropic" || value === "anthropic2";
}

/** Whether a configured provider row may be treated as the builtin instance of that name. */
export function anthropicInstanceRowShapeMatches(
  name: string,
  row: AnthropicInstanceRow | undefined,
): boolean {
  if (name === "anthropic") return true;
  if (name !== "anthropic2" || !row) return false;
  return Object.hasOwn(row, "anthropicOAuthInstance") && row.anthropicOAuthInstance === "anthropic2"
    && row.adapter === "anthropic" && row.authMode === "oauth";
}
