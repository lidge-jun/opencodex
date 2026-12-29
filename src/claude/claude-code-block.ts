import type { OcxClaudeCodeConfig, OcxConfig } from "../types";

export function commitClaudeCodeBlock(config: OcxConfig, next: OcxClaudeCodeConfig, now = new Date()): void {
  if (!next.authModeMigratedAt) next.authModeMigratedAt = now.toISOString();
  config.claudeCode = next;
}
