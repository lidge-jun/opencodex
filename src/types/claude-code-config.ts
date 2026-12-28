import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { OcxClaudeClassifierEffort, OcxClaudeRemoteHostConfig } from "./claude-code-options";
import type { OcxClaudeCodeToolLoadingConfig } from "./claude-tool-loading";

/**
 * Claude Code inbound settings (devlog/260711_claude_inbound). Consumed by the
 * /v1/messages surface, the `ocx claude` launcher, and the GUI Claude page. Tool-loading
 * fields (toolSearch and the two tool-loading opt-ins) live in ./claude-tool-loading.
 */

export interface OcxClaudeCodeConfig extends OcxClaudeCodeToolLoadingConfig {
  /** Route the standalone Claude Code CLI through the first-party intercept (settings.json env).
   * Independent of Desktop's first-party mode. Absent/false = off. */
  cliFirstParty?: boolean;
  /**
   * Extra Claude Code config directories (`CLAUDE_CONFIG_DIR` homes) the operator registered so
   * the Connections view reports each one. Read-only: OpenCodex never writes them and never
   * discovers homes on disk; the first-party toggle keeps acting on the default home only.
   * Absolute paths or `~/`-relative paths; anything else is ignored.
   */
  extraConfigDirs?: string[];
  /**
   * Opt-in relocation of supported trailing Claude harness notices from system instructions
   * to a user input message on translated routes. Changes the Desktop cache-key prefix.
   * Default: false; only literal true enables it. Native passthrough is unchanged.
   */
  stabilizePromptCache?: boolean;
  /**
   * Opt-in length guidance for Claude Code `/compact` on translated routes (#9691): a recognized
   * compact prompt gets one paragraph asking for a concise summary that still keeps pending work.
   * Default: false; only literal true enables it. Native passthrough is unchanged.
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
  /**
   * Native passthrough body inactivity budget in SECONDS — raw upstream-byte silence
   * while a read is pending, NOT total duration (slow-but-alive streams never trip it;
   * devlog 260716_passthrough_followups/010). Default 90. Min 1. Exactly 0 disables;
   * negative/non-finite values fall back to the default.
   */
  bodyStallSec?: number;
  /**
   * Native passthrough cumulative body byte cap (streamed SSE and buffered non-stream
   * alike) — an OOM/occupancy guard, not a correctness limit. Default 67108864 (64 MiB).
   * Exactly 0 disables; negative/non-finite values fall back to the default.
   */
  bodyMaxBytes?: number;
  /** Default model slot injected as ANTHROPIC_MODEL by `ocx claude`. */
  model?: string;
  /** Haiku/small-fast slot injected as ANTHROPIC_DEFAULT_HAIKU_MODEL (+ legacy SMALL_FAST). */
  smallFastModel?: string;
  /** Inbound model id remaps: exact id first, then date-stripped (`-\d{8}$`). */
  modelMap?: Record<string, string>;
  /**
   * Explicit classifier model for Claude Code Auto Mode safety checks (e.g. "RelayA/claude-opus-5").
   * Applies to Stage 2 / general classifier turns and serves as fallback for Stage 1 when
   * `classifierStage1` is unset.
   */
  classifierModel?: string;
  /**
   * Ordered fallback candidates for Claude Code Auto Mode classifier routing when the primary
   * classifier route is not available.
   */
  classifierFallbacks?: string[];
  /**
   * Optional Stage-1 (fast screen) target for Claude Code Auto Mode 2-stage classifier requests:
   * a qualified `provider/model` route, or `"native"` to pass Stage 1 through natively to Anthropic.
   * When unset, Stage 1 falls back to `classifierModel` / `classifierFallbacks`.
   */
  classifierStage1?: string;
  /**
   * Optional reasoning/thinking effort override for Stage-2 / general Auto Mode classifier turns.
   * `"none"` disables thinking; other levels set `output_config.effort`.
   */
  classifierEffort?: OcxClaudeClassifierEffort;
  /**
   * Optional reasoning/thinking effort override for Stage-1 (fast screen) Auto Mode classifier turns.
   * When unset, Stage 1 keeps the inbound request's own thinking settings.
   */
  classifierStage1Effort?: OcxClaudeClassifierEffort;
  /**
  * Inject ANTHROPIC_BASE_URL etc. into the macOS user domain via `launchctl setenv`
  * so plain `claude` commands route through the proxy without `ocx claude`. Reverted
   * on stop/shutdown. Default: false (opt-in). macOS only.
   */
  systemEnv?: boolean;
  /**
   * Auth mode for Claude Code inbound requests — a THREE-state intent.
   *
   * "proxy": inject the dummy ANTHROPIC_AUTH_TOKEN so Claude Code routes through the
   * proxy without a real Anthropic key. "subscription": never inject it. UNSET means
   * AUTO: the mode is resolved from detected Claude auth on every launch and every
   * status read (src/claude/auth-mode.ts), so registering a Claude login switches the
   * behaviour with no migration and no stored state.
   *
   * An explicit value always wins over detection and is never rewritten by the auto
   * logic — that is what makes a manual choice stick (devlog 260726_claude_auth_auto).
   */
  authMode?: "proxy" | "subscription";
  /**
   * ISO timestamp of the one-time authMode migration. Before auto existed, choosing
   * "Subscription" DELETED the key, so a pre-upgrade config cannot distinguish an
   * explicit subscription choice from "never chose". Its ABSENCE identifies a
   * pre-upgrade block; the migration writes it once and never re-runs, so a user who
   * later picks Auto (which deletes authMode) is not silently converted back.
   */
  authModeMigratedAt?: string;
  /**
   * Context-window override for Claude Code/Desktop clients (devlog 136 B6).
   * Injected as CLAUDE_CODE_MAX_CONTEXT_TOKENS only. Current ocx-claude aliases do
   * not start with claude-, so Claude Code 2.1.278 honors the window without
   * DISABLE_COMPACT. A persisted claude-ocx id is still claude-shaped and keeps
   * the 200k accounting until the picker selects the new id. Unset = client defaults.
   */
  maxContextTokens?: number;
  /**
   * Opt-in CLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1 injection. Default OFF: opus-shaped
   * aliases already carry output_config.effort on the wire (devlog 136 실측), and
   * forcing effort on every request can leak reasoning params to non-reasoning routes.
   */
  alwaysEnableEffort?: boolean;
  /**
   * Subagent tier slots (devlog 260712 B2): injected as ANTHROPIC_DEFAULT_*_MODEL so
   * Claude Code's Agent-tool aliases (opus/sonnet/haiku/fable + parent-inherit) route
   * to proxy models. haiku falls back to smallFastModel (one effective value feeds
   * both ANTHROPIC_DEFAULT_HAIKU_MODEL and legacy ANTHROPIC_SMALL_FAST_MODEL).
   */
  tierModels?: { opus?: string; sonnet?: string; haiku?: string; fable?: string };
  /**
   * Auto-context (devlog 260712 020): when not false, routed/native models whose
   * authoritative window is > 200k AND >= the compact window get the [1m] marker
   * (Claude Code then accounts 1M) and CLAUDE_CODE_AUTO_COMPACT_WINDOW is injected
   * so compaction fires at the real budget. 2.1.207 semantics (binary-verified):
   * effective compact window = min(believed window, env) — one global env behaves
   * like a per-model floor. Default: enabled. Inert while maxContextTokens is set.
   */
  autoContext?: boolean;
  /** Compact-window tokens for auto-context. Default 829_800 (AUTO_COMPACT_WINDOW_DEFAULT). */
  autoCompactWindow?: number;
  /**
   * Context accounting on Claude surfaces (devlog/_plan/261009_claude_1m_default/030). Absent
   * (the default) = "1m": long-window models are offered at 1M wherever opencodex picks the
   * default (launch env slots, Desktop pickers, Desktop 3P prefer1m, generated subagents).
   * "200k" is the opt-in: nothing is marked [1m] automatically and no compact window is injected;
   * a selector the user marks [1m] keeps it, and discovery and Desktop 3P keep offering 1M as a
   * choice. The only stored value; "1m" deletes the key.
   */
  contextAccounting?: "200k";
  /**
   * Local CONNECT proxy + TLS listener that intercepts Claude Code's own `api.anthropic.com`
   * traffic without any `ANTHROPIC_BASE_URL` rewrite (src/claude/intercept). Claude Code reaches
   * it via `HTTPS_PROXY`/`NODE_EXTRA_CA_CERTS` in its settings env. Default: enabled on a
   * hub. The proxy uses the public port plus 100. Above 65435, set an explicit intercept port.
   *
   * `modelMap` holds first-party model bindings (src/claude/intercept/model-bindings.ts): a
   * Claude Desktop Code tab picker id such as `claude-sonnet-4-6` mapped to an opencodex route in
   * the Desktop route vocabulary (`provider/model`, or `native/<slug>`). Bindings apply only to
   * requests that arrive through the intercept pair, overlaid on the global `modelMap`.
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
   * Bundled-skill content elision for ROUTED (non-Anthropic) models (devlog 260712
   * 060): Skill-tool results whose skill name matches an entry here are replaced
   * with a short stub in the anthropic->responses translation. Third-party models
   * are not trained on these Anthropic doc bundles, and claude-api alone injects
   * ~136k tokens (GitHub anthropics/claude-code#74473). Native Anthropic
   * passthrough never goes through the translation, so Claude models keep the
   * full content. Default: ["claude-api"]. Empty array = explicitly off.
   */
  blockedSkills?: string[];
  /**
   * Sync the featured subagent roster (config.subagentModels + main model) into
   * ~/.claude/agents/ocx-*.md custom agent definitions at launch (devlog 260712
   * 070) so any routed model is dispatchable as a subagent_type — the Agent
   * tool's model argument is a hard 4-alias enum, but definition frontmatter is
   * free. Only ocx-*.md files are owned/pruned. Default: enabled.
   */
  injectAgents?: boolean;
  /**
   * Optional Claude Code effort pinned in every generated ocx-* subagent
   * definition. Unset inherits the parent session effort. `persistent` selects Codex Persistent
   * on routes that support it and the top standard rung elsewhere; Claude Code has no such
   * level, so it is written only to the proxy directive, never to the frontmatter.
   */
  subagentEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "persistent";
  /** Optional roster-style model forced on subagents at the next routed Claude Code launch. */
  subagentModelForce?: string;
  /** Claude-originated web-search override. Unset fields inherit the global sidecar settings. */
  webSearchSidecar?: { enabled?: boolean; backend?: "openai" | "anthropic" | "xai" | "gemini" | "exa"; model?: string; anthropicInstance?: AnthropicInstanceId };
  /** Claude-originated vision override. Unset fields inherit the global sidecar settings. */
  visionSidecar?: { enabled?: boolean; backend?: "openai" | "anthropic" | "routed"; model?: string; anthropicInstance?: AnthropicInstanceId };
  /** Persisted Claude Desktop four-family routing profile. */
  desktopProfile?: OcxClaudeDesktopProfile;
  /**
   * How Claude Desktop reaches opencodex (src/claude/desktop-first-party.ts).
   * `gateway` (default) installs the third-party deployment profile (desktop-3p) for the whole app.
   * `first-party` leaves the app on its normal claude.ai login and redirects only the Code tab's
   * Claude Code process through the intercept pair via settings.json env; it sends Claude
   * subscription traffic through a local interception proxy and carries an account-risk warning
   * (src/claude/desktop-risk.ts). Unset: a gateway row or apply marker resolves to `gateway`, and
   * first-party env that opencodex wrote resolves to `first-party` (observeClaudeDesktopMode).
   */
  desktopMode?: "first-party" | "gateway";
  /** Auto-reconcile Desktop 3P config when provider catalog changes. Default: enabled. */
  desktopAutoApply?: boolean;
  /**
   * When false, omit `native/*` rows from Claude Desktop show/export/apply. Default: enabled.
   * Routing-sidecar alias decoding is unchanged — only the Desktop model list writer.
   */
  desktopNativeModels?: boolean;
  /**
   * Which models the Claude Desktop 3P list carries (src/claude/desktop-model-visibility.ts).
   * Unset lists every available model. Independent of desktopProfile tiers and of
   * provider-wide disabledModels; other clients are unaffected.
   */
  desktopModelVisibility?: OcxClaudeDesktopModelVisibility;
  /**
   * Which models Claude Code CLI discovery (`/v1/models?ids=cli` / `claude-code/*` UA) and
   * `/api/claude-code` expose (src/config/client-model-visibility.ts). Unset lists every
   * globally available model. Independent of `desktopModelVisibility`, `codexModelVisibility`,
   * provider-wide `disabledModels`, and inbound routing/alias resolution.
   */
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

/** Backward-compatible alias for Claude Desktop 3P visibility (#7702). */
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
