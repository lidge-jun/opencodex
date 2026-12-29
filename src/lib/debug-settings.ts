import {
  disarmCursorClientToolTrace,
  getCursorClientToolTraceView,
  type CursorClientToolTraceView,
} from "../adapters/cursor/client-tool-trace";

export const DEBUG_ENV = {
  debug: "OCX_DEBUG",
  usage: "OPENCODEX_USAGE_DEBUG",
  injection: "OCX_INJECTION_DEBUG",
  claude: "OCX_CLAUDE_DEBUG",
} as const;

/** Legacy env var that still enables provider debug logging. */
const LEGACY_DEBUG_ENV = ["OCX_DEBUG_FRAMES"] as const;

export type DebugFlag = keyof typeof DEBUG_ENV;

export interface DebugSettingsView {
  enabled: boolean;
  usage: boolean;
  injection: boolean;
  claude: boolean;
  runtimeOverride: Partial<Record<DebugFlag, boolean>>;
  env: Record<DebugFlag, boolean>;
  cursorClientToolTrace: CursorClientToolTraceView;
}

const runtimeOverride: Partial<Record<DebugFlag, boolean>> = {};

function envFlag(name: string): boolean {
  return process.env[name] === "1";
}

function legacyDebugEnvEnabled(): boolean {
  return LEGACY_DEBUG_ENV.some(name => envFlag(name));
}

export function isDebugEnabled(): boolean {
  if (runtimeOverride.debug !== undefined) return runtimeOverride.debug;
  return envFlag(DEBUG_ENV.debug) || legacyDebugEnvEnabled();
}

/** @deprecated Use isDebugEnabled(). */
export function isFramesDebugEnabled(): boolean {
  return isDebugEnabled();
}

export function isUsageDebugEnabled(): boolean {
  if (runtimeOverride.usage !== undefined) return runtimeOverride.usage;
  return envFlag(DEBUG_ENV.usage);
}

/** Multi-agent guidance-injection log lines (default OFF; GUI checkbox / API / CLI). */
export function isInjectionDebugEnabled(): boolean {
  if (runtimeOverride.injection !== undefined) return runtimeOverride.injection;
  return envFlag(DEBUG_ENV.injection);
}

/** Claude inbound request capture (default OFF; GUI toggle / API / CLI). */
export function isClaudeDebugEnabled(): boolean {
  if (runtimeOverride.claude !== undefined) return runtimeOverride.claude;
  return envFlag(DEBUG_ENV.claude);
}

export function getDebugSettings(): DebugSettingsView {
  return {
    enabled: isDebugEnabled(),
    usage: isUsageDebugEnabled(),
    injection: isInjectionDebugEnabled(),
    claude: isClaudeDebugEnabled(),
    runtimeOverride: { ...runtimeOverride },
    env: {
      debug: envFlag(DEBUG_ENV.debug) || legacyDebugEnvEnabled(),
      usage: envFlag(DEBUG_ENV.usage),
      injection: envFlag(DEBUG_ENV.injection),
      claude: envFlag(DEBUG_ENV.claude),
    },
    cursorClientToolTrace: getCursorClientToolTraceView(),
  };
}

export function setDebugSettings(partial: Partial<Record<DebugFlag, boolean>>): DebugSettingsView {
  for (const key of ["debug", "usage", "injection", "claude"] as const) {
    if (partial[key] !== undefined) runtimeOverride[key] = partial[key];
  }
  return getDebugSettings();
}

export function clearDebugSetting(flag: DebugFlag): DebugSettingsView {
  delete runtimeOverride[flag];
  return getDebugSettings();
}

export function clearDebugSettings(): DebugSettingsView {
  for (const key of ["debug", "usage", "injection", "claude"] as const) {
    delete runtimeOverride[key];
  }
  disarmCursorClientToolTrace();
  return getDebugSettings();
}

/** Test isolation: drop runtime overrides only (env vars untouched). */
export function resetDebugSettingsForTests(): void {
  clearDebugSettings();
}
