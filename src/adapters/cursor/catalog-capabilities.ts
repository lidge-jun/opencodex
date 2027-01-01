/** Static Cursor model capability table, context-window constants, and effort clamping. */

export type CursorVariantKind = "regular" | "thinking" | "fast" | "thinkingFast";
type CursorThinkingOrder = "thinking-then-effort" | "effort-then-thinking" | "bare";

export interface CursorVariantSpec {
  readonly levels: readonly string[];
  readonly order?: CursorThinkingOrder;
  readonly quarantined?: boolean;
}

interface CursorCapability {
  readonly variants: Partial<Record<CursorVariantKind, CursorVariantSpec>>;
  readonly defaultVariant: CursorVariantKind;
  readonly displayName: string;
  readonly window: number;
  readonly maxModeVerified?: boolean;
  readonly wirePrefix?: "cursor-";
}

export const CURSOR_CONTEXT_200K = 200_000;
export const CURSOR_CONTEXT_256K = 256_000;
export const CURSOR_CONTEXT_262K = 262_144;
export const CURSOR_CONTEXT_272K = 272_000;
export const CURSOR_CONTEXT_500K = 500_000;
export const CURSOR_CONTEXT_576K = 576_000;
export const CURSOR_CONTEXT_1M = 1_000_000;
/** Gemini publishes the exact power-of-two window, not a rounded 1M. */
export const CURSOR_CONTEXT_GEMINI = 1_048_576;
/** Meta publishes 1,048,576 for both Muse Spark 1.3 tiers. */
const CURSOR_CONTEXT_MUSE = 1_048_576;

const FULL = ["low", "medium", "high", "xhigh", "max"] as const;
const LMHM = ["low", "medium", "high", "max"] as const;
const LMHX = ["low", "medium", "high", "xhigh"] as const;
const LMH = ["low", "medium", "high"] as const;
const LHX = ["low", "high", "xhigh"] as const;
const T = "thinking-then-effort" as const;
const E = "effort-then-thinking" as const;

type CapExtra = Pick<CursorCapability, "maxModeVerified" | "wirePrefix">;

const reg = (displayName: string, window: number, levels: readonly string[], extra?: CapExtra): CursorCapability => ({
  displayName,
  window,
  defaultVariant: "regular",
  ...extra,
  variants: { regular: { levels } },
});

const regFast = (displayName: string, window: number, levels: readonly string[], extra?: CapExtra): CursorCapability => ({
  displayName,
  window,
  defaultVariant: "regular",
  ...extra,
  variants: { regular: { levels }, fast: { levels } },
});

const think = (
  displayName: string,
  window: number,
  levels: readonly string[],
  order: CursorThinkingOrder,
  withFast = false,
): CursorCapability => ({
  displayName,
  window,
  defaultVariant: "thinking",
  variants: {
    regular: { levels },
    thinking: { levels, order },
    ...(withFast ? { fast: { levels }, thinkingFast: { levels, order } } : {}),
  },
});

export const CURSOR_CAPABILITIES: Record<string, CursorCapability> = {
  "claude-4.5-opus": think("Claude Opus 4.5", CURSOR_CONTEXT_200K, ["high"], E),
  "claude-4.6-opus": think("Claude Opus 4.6", CURSOR_CONTEXT_1M, ["high", "max"], E),
  "claude-4.6-sonnet": think("Claude Sonnet 4.6", CURSOR_CONTEXT_1M, ["medium"], E),
  "claude-4.5-sonnet": think("Claude Sonnet 4.5", CURSOR_CONTEXT_200K, [], "bare"),
  "claude-4-sonnet": think("Claude Sonnet 4", CURSOR_CONTEXT_200K, [], "bare"),
  "claude-fable-5": think("Claude Fable 5", CURSOR_CONTEXT_1M, FULL, T),
  "claude-fable-5-1": think("Claude Fable 5.1", CURSOR_CONTEXT_1M, FULL, T),
  "claude-haiku-5-5": reg("Claude Haiku 5.5", CURSOR_CONTEXT_1M, FULL),
  "claude-sonnet-5-5": reg("Claude Sonnet 5.5", CURSOR_CONTEXT_1M, FULL),
  "claude-sonnet-5": think("Claude Sonnet 5", CURSOR_CONTEXT_1M, FULL, T),
  "claude-opus-4-7": think("Claude Opus 4.7", CURSOR_CONTEXT_1M, FULL, T, true),
  "claude-opus-4-8": think("Claude Opus 4.8", CURSOR_CONTEXT_1M, FULL, T, true),
  "claude-opus-5": {
    displayName: "Claude Opus 5",
    window: CURSOR_CONTEXT_1M,
    defaultVariant: "thinking",
    variants: {
      // Regular stays quarantined while the thinking/fast siblings remain live.
      regular: { levels: FULL, quarantined: true },
      thinking: { levels: FULL, order: T },
      fast: { levels: LMH },
      thinkingFast: { levels: FULL, order: T },
    },
  },
  "claude-opus-5-5": regFast("Claude Opus 5.5", CURSOR_CONTEXT_1M, FULL),
  "claude-opus-5-6": regFast("Claude Opus 5.6", CURSOR_CONTEXT_1M, FULL),
  "claude-sonnet-5-6": reg("Claude Sonnet 5.6", CURSOR_CONTEXT_1M, FULL),
  "glm-5.2": reg("GLM 5.2", CURSOR_CONTEXT_1M, ["high", "max"]),
  "glm-5.3": reg("GLM 5.3", CURSOR_CONTEXT_1M, ["low", "high", "max"]),
  "gemini-3.6-flash": reg("Gemini 3.6 Flash", CURSOR_CONTEXT_GEMINI, ["minimal", "low", "medium", "high"]),
  "gemini-3.7-flash": reg("Gemini 3.7 Flash", CURSOR_CONTEXT_GEMINI, LMH),
  "gemini-3.8-flash": reg("Gemini 3.8 Flash", CURSOR_CONTEXT_GEMINI, LMH),
  "gemini-4-argon": reg("Gemini 4 Argon", CURSOR_CONTEXT_GEMINI, LMH),
  "gemini-4-hydrogen": reg("Gemini 4 Hydrogen", CURSOR_CONTEXT_GEMINI, LMHX),
  "gemini-4-neon": reg("Gemini 4 Neon", CURSOR_CONTEXT_GEMINI, LMHX),
  "gemini-4-carbon": reg("Gemini 4 Carbon", CURSOR_CONTEXT_GEMINI, LMH),
  "muse-spark-1.3": reg("Muse Spark 1.3", CURSOR_CONTEXT_MUSE, ["minimal", "low", "medium", "high", "xhigh"]),
  "kimi-k3": reg("Kimi K3", CURSOR_CONTEXT_1M, ["low", "high", "max"], { maxModeVerified: true }),
  "grok-4.5": regFast("Cursor Grok 4.5", CURSOR_CONTEXT_500K, LMH, { wirePrefix: "cursor-" }),
  "grok-4.6": regFast("Cursor Grok 4.6", CURSOR_CONTEXT_500K, LMHX, { wirePrefix: "cursor-" }),
  "grok-4.7": regFast("Cursor Grok 4.7", CURSOR_CONTEXT_500K, LMHX),
  "grok-5-beta": reg("Cursor Grok 5 Beta", CURSOR_CONTEXT_576K, LMHM, { maxModeVerified: true }),
  "gpt-5.1": reg("GPT-5.1", CURSOR_CONTEXT_272K, ["low", "high"]),
  "gpt-5.1-codex-max": reg("GPT-5.1 Codex Max", CURSOR_CONTEXT_272K, LMHX),
  "gpt-5.1-codex-mini": reg("GPT-5.1 Codex Mini", CURSOR_CONTEXT_272K, ["low", "high"]),
  "gpt-5.2": reg("GPT-5.2", CURSOR_CONTEXT_272K, LHX),
  "gpt-5.2-codex": reg("GPT-5.2 Codex", CURSOR_CONTEXT_272K, LHX),
  "gpt-5.3-codex": reg("Codex 5.3", CURSOR_CONTEXT_272K, LHX),
  "gpt-5.4": reg("GPT-5.4", CURSOR_CONTEXT_272K, LMHX),
  "gpt-5.4-mini": reg("GPT-5.4 Mini", CURSOR_CONTEXT_272K, LMHX),
  "gpt-5.4-nano": reg("GPT-5.4 Nano", CURSOR_CONTEXT_272K, LMHX),
  "gpt-5.5": reg("GPT-5.5", CURSOR_CONTEXT_272K, LMH),
  // Live GetUsableModels reports 200K for this row, not the gpt-5 family's 272K.
  "gpt-5.5-extra": reg("GPT-5.5 Extra", CURSOR_CONTEXT_200K, ["high"]),
  "gpt-5.6-sol": reg("GPT-5.6 Sol", CURSOR_CONTEXT_1M, FULL),
  "gpt-5.6-terra": reg("GPT-5.6 Terra", CURSOR_CONTEXT_1M, FULL),
  "gpt-5.6-luna": reg("GPT-5.6 Luna", CURSOR_CONTEXT_1M, FULL),
};

/** Pick a rung from `levels` for a Codex reasoning label: literal-first, else rank clamp. */
export function clampCursorEffortLevel(
  levels: readonly string[],
  reasoning: string | undefined,
): string | undefined {
  if (levels.length === 0) return undefined;
  const raw = reasoning?.toLowerCase();
  const requested = raw === "ultra" ? "max" : raw;
  if (requested && levels.includes(requested)) return requested;
  switch (requested ?? "") {
    case "none":
    case "minimal":
    case "low":
      return levels[0];
    case "medium":
      return levels[Math.floor((levels.length - 1) / 2)];
    default:
      return levels[levels.length - 1];
  }
}
