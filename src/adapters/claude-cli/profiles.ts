import { clearCodingAgentBinaryCache, type CodingAgentProviderProfile } from "../coding-agent/profile";

/** Profile for the official Claude Code CLI — Anthropic's own harness (§三十一). */
export interface ClaudeCliProfile extends CodingAgentProviderProfile {
  family: "claude";
  /** First-class display name for management & UI surfaces. */
  displayName: string;
}

export const CLAUDE_CLI_PROFILE: ClaudeCliProfile = {
  providerId: "claude-cli",
  family: "claude",
  // Not a vendor region switch: Claude Code has one destination, and the shared seam's region slot
  // carries the neutral value. The profile stays the single authority either way.
  region: "global",
  label: "Claude Code",
  displayName: "Claude Code (SDK)",
  canonicalBaseUrl: "https://api.anthropic.com",
  binaryCandidates: ["claude"],
  installHint: "npm install -g @anthropic-ai/claude-code",
  documentationUrl: "https://docs.claude.com/en/docs/claude-code/cli-reference",
};

export const CLAUDE_CLI_PROFILES: readonly ClaudeCliProfile[] = [CLAUDE_CLI_PROFILE];

/** Binary-discovery cache is shared across coding-agent families; re-exported for test isolation. */
export const clearClaudeCliBinaryCache = clearCodingAgentBinaryCache;
