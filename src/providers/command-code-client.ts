/** Shared Command Code CLI v1 wire constants and client headers. */

export const COMMAND_CODE_BASE_URL = "https://api.commandcode.ai";
export const COMMAND_CODE_GENERATE_PATH = "/v1/generate";
export const COMMAND_CODE_WHOAMI_URL = `${COMMAND_CODE_BASE_URL}/v1/whoami`;
export const COMMAND_CODE_CREDITS_URL = `${COMMAND_CODE_BASE_URL}/v1/billing/credits`;
export const COMMAND_CODE_SUBSCRIPTIONS_URL = `${COMMAND_CODE_BASE_URL}/v1/billing/subscriptions`;
export const COMMAND_CODE_USAGE_URL = `${COMMAND_CODE_BASE_URL}/v1/usage/summary`;

/** Default CLI version sent in `x-command-code-version` when `provider.commandCodeVersion` is unset. */
export const DEFAULT_COMMAND_CODE_VERSION = "1.96.2";

/**
 * Resolve the outbound Command Code CLI client headers shared across
 * `/v1/generate`, `/v1/whoami`, `/v1/billing/*`, and `/v1/usage/summary`.
 */
export function commandCodeClientHeaders(version?: string): Record<string, string> {
  const resolvedVersion = version?.trim() || DEFAULT_COMMAND_CODE_VERSION;
  return {
    "User-Agent": "cli",
    "x-command-code-version": resolvedVersion,
    "x-cli-environment": "production",
    "x-cli-surface": "cli",
  };
}
