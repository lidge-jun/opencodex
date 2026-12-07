/**
 * Value types for `claudeCode.*` settings that `OcxClaudeCodeConfig` in ./config references.
 * They live here to keep ./config under its file-size cap; ./config re-exports both, so every
 * reader still imports them from `types` or `types/config`.
 */

/** Reasoning effort for Claude Code Auto Mode classifier turns; `"none"` disables thinking. */
export type OcxClaudeClassifierEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface OcxClaudeRemoteHostConfig {
  /** Validated SSH host alias from ~/.ssh/config or user@host (never starts with "-"). */
  host: string;
  /** Remote loopback port bound via `ssh -R 127.0.0.1:<remotePort>:127.0.0.1:<localProxyPort>`. */
  remotePort: number;
  /** Whether the tunnel supervisor maintains this host's reverse tunnel. Default: true. */
  enabled?: boolean;
  /** ISO timestamp when this remote host was last provisioned. */
  provisionedAt?: string;
}
