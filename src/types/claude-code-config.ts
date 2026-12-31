import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { OcxClaudeClassifierEffort, OcxClaudeRemoteHostConfig } from "./claude-code-options";
import type { OcxClaudeCodeToolLoadingConfig } from "./claude-tool-loading";

/** Claude Code inbound settings. */

export interface OcxClaudeCodeConfig extends OcxClaudeCodeToolLoadingConfig {
  /** Route the standalone Claude Code CLI through the first-party intercept (settings.json env). */
  cliFirstParty?: boolean;
  /**
   * Extra Claude Code config directories (`CLAUDE_CONFIG_DIR` homes) the operator registered so the
   * Connections view reports each one.
   */
  extraConfigDirs?: string[];
  /**
   * Opt-in relocation of supported trailing Claude harness notices from system instructions to a user
   * input message on translated routes.
   */
  stabilizePromptCache?: boolean;
  /**
   * Opt-in length guidance for Claude Code `/compact` on translated routes: a recognized compact
   * prompt gets one paragraph asking for a concise summary that still keeps pending work.
   */
  compactGuidance?: boolean;
  /** Opt-in translated Messages admission; unset keeps legacy behavior. Native passthrough is exempt. */
  compatibility?: "shadow" | "enforce";
  /** Kill switch for the /v1/messages inbound (GUI "Claude ON" toggle). Default: enabled. */
  enabled?: boolean;
  /**
   * Verbatim passthrough of unmapped claude/anthropic models to api.anthropic.com with the
   * caller's own sk-ant-* credential (Claude Code subscription OAuth). Default: enabled.
   */
  nativePassthrough?: boolean;
  /** Upstream for the native passthrough (tests/enterprise gateways). Default: https://api.anthropic.com */
  anthropicBaseUrl?: string;
  /** Default 90. Min 1. Exactly 0 disables; negative/non-finite values fall back to the default. */
  bodyStallSec?: number;
  /**
   * Native passthrough cumulative body byte cap (streamed SSE and buffered non-stream alike) — an
   * OOM/occupancy guard, not a correctness limit.
   */
  bodyMaxBytes?: number;
  /** Default model slot injected as ANTHROPIC_MODEL by `ocx claude`. */
  model?: string;
  /** Haiku/small-fast slot injected as ANTHROPIC_DEFAULT_HAIKU_MODEL (+ legacy SMALL_FAST). */
  smallFastModel?: string;
  /** Inbound model id remaps: exact id first, then date-stripped (`-\d{8}$`). */
  modelMap?: Record<string, string>;
  /** Explicit classifier model for Claude Code Auto Mode safety checks (e.g. "RelayA/claude-opus-5"). */
  classifierModel?: string;
  /**
   * Ordered fallback candidates for Claude Code Auto Mode classifier routing when the primary
   * classifier route is not available.
   */
  classifierFallbacks?: string[];
  /**
   * Optional Stage-1 (fast screen) target for Claude Code Auto Mode 2-stage classifier requests: a
   * qualified `provider/model` route, or `"native"` to pass Stage 1 through natively to Anthropic.
   */
  classifierStage1?: string;
  /** Optional reasoning/thinking effort override for Stage-2 / general Auto Mode classifier turns. */
  classifierEffort?: OcxClaudeClassifierEffort;
  /** Optional reasoning/thinking effort override for Stage-1 (fast screen) Auto Mode classifier turns. */
  classifierStage1Effort?: OcxClaudeClassifierEffort;
  /**
  * Inject ANTHROPIC_BASE_URL etc. into the macOS user domain via `launchctl setenv`
  * so plain `claude` commands route through the proxy without `ocx claude`. Reverted
   * on stop/shutdown. Default: false (opt-in). macOS only.
   */
  systemEnv?: boolean;
  /** Auth mode for Claude Code inbound requests — a THREE-state intent. */
  authMode?: "proxy" | "subscription";
  /** ISO timestamp of the one-time authMode migration. */
  authModeMigratedAt?: string;
  /** Context-window override for Claude Code/Desktop clients. */
  maxContextTokens?: number;
  /** Opt-in CLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1 injection. */
  alwaysEnableEffort?: boolean;
  /** Subagent tier slots injected as `ANTHROPIC_DEFAULT_*_MODEL`; `haiku` falls back to `smallFastModel`. */
  tierModels?: { opus?: string; sonnet?: string; haiku?: string; fable?: string };
  /**
   * Auto-context: when not false, routed/native models whose authoritative window is > 200k AND >=
   * the compact window get the [1m] marker (Claude Code then accounts 1M) and
   * CLAUDE_CODE_AUTO_COMPACT_WINDOW is injected so compaction fires at the real budget.
   */
  autoContext?: boolean;
  /** Compact-window tokens for auto-context. Default 829_800 (AUTO_COMPACT_WINDOW_DEFAULT). */
  autoCompactWindow?: number;
  /** Context accounting on Claude surfaces. */
  contextAccounting?: "200k";
  /**
   * Local CONNECT proxy + TLS listener that intercepts Claude Code's own `api.anthropic.com` traffic
   * without any `ANTHROPIC_BASE_URL` rewrite (src/claude/intercept).
   */
  intercept?: {
    enabled?: boolean;
    port?: number;
    /** First-party Desktop Code-tab picker injection; unset enables it when eligible. */
    picker?: boolean;
    /**
     * Route desktop-entrypoint Claude Code requests (`claude-desktop`, `claude-desktop-3p`,
     * `local-agent`) through CLI first-party intent when `desktopMode` is not `first-party`.
     * Defaults to true on headless Linux hosts (no DISPLAY/WAYLAND_DISPLAY) and false elsewhere.
     */
    routeRemoteDesktopAsCli?: boolean;
    modelMap?: Record<string, string>;
  };
  /**
   * Bundled-skill content elision for ROUTED (non-Anthropic) models: Skill-tool results whose skill
   * name matches an entry here are replaced with a short stub in the anthropic->responses
   * translation.
   */
  blockedSkills?: string[];
  injectAgents?: boolean;
  /** Optional Claude Code effort pinned in every generated ocx-* subagent definition. */
  subagentEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "persistent";
  /** Optional roster-style model forced on subagents at the next routed Claude Code launch. */
  subagentModelForce?: string;
  /** Claude-originated web-search override. Unset fields inherit the global sidecar settings. */
  webSearchSidecar?: { enabled?: boolean; backend?: "openai" | "anthropic" | "xai" | "gemini" | "exa" | "context-dev"; model?: string; anthropicInstance?: AnthropicInstanceId };
  /** Claude-originated vision override. Unset fields inherit the global sidecar settings. */
  visionSidecar?: { enabled?: boolean; backend?: "openai" | "anthropic" | "routed"; model?: string; anthropicInstance?: AnthropicInstanceId };
  /** Persisted Claude Desktop four-family routing profile. */
  desktopProfile?: OcxClaudeDesktopProfile;
  /** How Claude Desktop reaches opencodex (src/claude/desktop-first-party.ts). */
  desktopMode?: "first-party" | "gateway";
  /** Auto-reconcile Desktop 3P config when provider catalog changes. Default: enabled. */
  desktopAutoApply?: boolean;
  /** Default: enabled. Routing-sidecar alias decoding is unchanged — only the Desktop model list writer. */
  desktopNativeModels?: boolean;
  /** Which models the Claude Desktop 3P list carries (src/claude/desktop-model-visibility.ts). */
  desktopModelVisibility?: OcxClaudeDesktopModelVisibility;
  /** Unset lists every globally available model. */
  cliModelVisibility?: OcxClientModelVisibility;
  /**
   * Host-less remote Linux/macOS SSH targets provisioned for 1P Claude intercept
   * via reverse SSH tunnel (`ocx claude remote`).
   */
  remoteHosts?: OcxClaudeRemoteHostConfig[];
}

/** `include`: only `routes` (new models hidden). `exclude`: all but `routes` (new models listed). */
export interface OcxClientModelVisibility {
  mode: "include" | "exclude";
  routes: string[];
}

/** Backward-compatible alias for Claude Desktop 3P visibility. */
export type OcxClaudeDesktopModelVisibility = OcxClientModelVisibility;

export type OcxClaudeDesktopFamily = "opus" | "fable" | "sonnet" | "haiku";

export interface OcxClaudeDesktopAssignment {
  family: OcxClaudeDesktopFamily;
  alias: string;
}

export interface OcxClaudeDesktopProfile {
  version: 1;
  assignments: Record<string, OcxClaudeDesktopAssignment>;
  defaults: Record<OcxClaudeDesktopFamily, string | null>;
  /** SHA-256 fingerprint of the last successfully applied 3P config content. */
  appliedFingerprint?: string;
  /** ISO timestamp of the last successful apply. */
  appliedAt?: string;
}
