import { loadConfig, saveConfigPreservingClaudeCode } from "../../config";
import type { OcxConfig } from "../../types";

export type CodexLogGuardMode = "off" | "compat" | "quiet";

type ConfigWithLogGuard = OcxConfig & {
  codexLogGuard?: {
    mode?: unknown;
    [key: string]: unknown;
  };
};

export interface CodexLogGuardPolicyDeps {
  load?: () => OcxConfig;
  save?: (config: OcxConfig) => void;
}

export function readCodexLogGuardMode(deps: CodexLogGuardPolicyDeps = {}): CodexLogGuardMode {
  const config = (deps.load ?? loadConfig)() as ConfigWithLogGuard;
  const mode = config.codexLogGuard?.mode;
  return mode === "compat" || mode === "quiet" ? mode : "off";
}

/** Persist user intent separately from Codex's logs database. */
export function writeCodexLogGuardMode(
  mode: CodexLogGuardMode,
  deps: CodexLogGuardPolicyDeps = {},
): void {
  const load = deps.load ?? loadConfig;
  const save = deps.save ?? saveConfigPreservingClaudeCode;
  const config = load() as ConfigWithLogGuard;
  const current = config.codexLogGuard && typeof config.codexLogGuard === "object"
    ? config.codexLogGuard
    : {};
  config.codexLogGuard = { ...current, mode };
  save(config);
}
