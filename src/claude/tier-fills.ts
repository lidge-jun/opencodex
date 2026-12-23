/**
 * Models OpenCodex puts in an unset Opus or Sonnet tier slot, and the Claude Code version that
 * decides between them. This is the only place to edit when a new pair ships: `ocx claude`, the
 * launchd values, the generated shell file and the dashboard's manual block all read it.
 *
 * Each pair follows what the CLI itself resolves the alias to: 2.1.354 sends 5.6 for `opus` and
 * `sonnet`, 2.1.353 still sends 5.5 (request capture, 2026-12-22). Anthropic asks for 2.1.354 or later
 * with both 5.6 models (code.claude.com/docs/en/model-config).
 */
export const CLAUDE_CODE_TIER_FILLS = {
  minClaudeCode: "2.1.354",
  current: { opus: "claude-opus-5-6", sonnet: "claude-sonnet-5-6" },
  older: { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5" },
} as const;
