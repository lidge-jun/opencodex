import type { OcxWebSearchSidecarConfig } from "../../../src/types/web-search-sidecar";
import type { AnthropicPoolOptions, SidecarOverride, VisionOverrideBackend, WebSearchBackend } from "./claude-manual-env";

export interface MapRow {
  id: string;
  from: string;
  to: string;
}

/** Stable client key for list rows; works outside secure contexts (LAN HTTP). */
export function newClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch {
      // crypto.randomUUID throws outside a secure context in some browsers.
    }
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type ClaudeClassifierEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeCodeState {
  enabled: boolean;
  cliFirstParty: boolean;
  cliFirstPartyApplied: boolean;
  desktopFirstParty: boolean;
  interceptReason?: string | null;
  pickerReason?: string | null;
  pickerFailurePort?: number;
  interceptFailurePort?: number;
  interceptRunning: boolean;
  interceptEligible: boolean;
  sharedProxy: "none" | "live" | "stopped" | "disabled" | "broken" | "foreign" | "local" | "unknown";
  /** Three-state intent. "auto" resolves from detected Claude auth on every launch. */
  authMode: "auto" | "subscription" | "proxy";
  /** Resolved: does the opencodex dummy marker get injected. Not a native-auth claim. */
  markerMode?: "proxy" | "subscription";
  authModeOrigin?: "manual" | "auto-present" | "auto-absent" | "auto-unknown";
  authFoundBy?: string;
  authDetectionUnknown?: boolean;
  /** The proxy requires an admission key, so a token is sent regardless of mode. */
  admissionKeyActive?: boolean;
  /** "daemon": detection cannot see a key exported only in the user's terminal. */
  detectionScope?: string;
  autoConnectSupported: boolean;
  systemEnv: boolean;
  fastMode: boolean | null;
  /** Legacy config override (no GUI control anymore) — still disables auto-context when hand-set. */
  maxContextTokens: number | null;
  autoContext: boolean;
  autoCompactWindow: number | null;
  /** "1m" is the default; "200k" opts Claude surfaces out of automatic 1M (devlog 261009 030). */
  contextAccounting: "1m" | "200k";
  servedContextAccounting?: "1m" | "200k";
  /** Fable slot from the same read as `effectiveModelEnv`, empty when unconfigured. */
  servedFableModel?: string;
  /** Configured main slot. The manual snippet uses it to tell an explicit `[1m]` from an automatic one. */
  model?: string;
  injectAgents: boolean;
  smallFastModel: string;
  classifierModel?: string;
  classifierStage1?: string;
  classifierEffort?: ClaudeClassifierEffort | null;
  classifierStage1Effort?: ClaudeClassifierEffort | null;
  tierModels?: { opus?: string; sonnet?: string; haiku?: string; fable?: string };
  effectiveModelEnv: Record<string, string>;
  available: string[];
  aliases: { id: string; display_name: string }[];
  webSearchSidecar?: SidecarOverride<WebSearchBackend>;
  visionSidecar?: SidecarOverride<VisionOverrideBackend>;
  globalWebSearchBackend?: OcxWebSearchSidecarConfig["backend"];
  sidecarPools?: { webSearchSidecar: AnthropicPoolOptions; visionSidecar: AnthropicPoolOptions };
  port: number;
}

// Hand-synced with AUTO_COMPACT_WINDOW_DEFAULT in src/claude/context-windows.ts (GUI cannot import src/).
export const AUTO_COMPACT_WINDOW_DEFAULT = 829_800;

export function formatCompactWindow(value: number, locale = "en"): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    const oneDecimal = millions.toFixed(1).replace(/\.0$/, "");
    // Exact million ladder values use locale-aware compact notation; off-ladder
    // values that would collide with "1M" keep a distinct k label.
    if (Number.isInteger(millions) || Number(oneDecimal) * 1_000_000 === value) {
      return new Intl.NumberFormat(locale, {
        notation: "compact",
        compactDisplay: "short",
        maximumFractionDigits: Number.isInteger(millions) ? 0 : 1,
      }).format(value);
    }
    return `${Math.round(value / 1_000)}k`;
  }
  return `${Math.round(value / 1_000)}k`;
}

export function normalizeContextAccounting(value: unknown): "1m" | "200k" {
  return value === "200k" ? "200k" : "1m";
}
