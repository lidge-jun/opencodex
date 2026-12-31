/** Generic English-prose fallback ratio (chars per token). */
const DEFAULT_CHARS_PER_TOKEN = 4;

/** Kiro routes code/JSON-heavy agent traffic: diffs, file paths, tool arguments, identifiers. */
const KIRO_CHARS_PER_TOKEN = 2.8;

const AGENT_MODEL_CHARS_PER_TOKEN = 3.5;

const AGENT_MODEL_PREFIXES = ["kiro", "claude", "deepseek", "minimax", "glm", "qwen"];

/** Model-aware chars-per-token ratio for LATIN text. */
export function charsPerToken(modelId?: string): number {
  if (!modelId) return DEFAULT_CHARS_PER_TOKEN;
  const id = modelId.toLowerCase();
  // `estimateKiroTokens` always prefixes `kiro/`, so the Kiro-measured ratio reaches Kiro traffic
  // and only Kiro traffic.
  if (id.startsWith("kiro")) return KIRO_CHARS_PER_TOKEN;
  if (AGENT_MODEL_PREFIXES.some(p => id.startsWith(p))) return AGENT_MODEL_CHARS_PER_TOKEN;
  return DEFAULT_CHARS_PER_TOKEN;
}

/** Chars per token for CJK text, applied to the CJK characters alone. */
const CJK_CHARS_PER_TOKEN = 1.5;

// Reuse a sticky Unicode matcher so astral Han needs no substring or per-character regex.
const SUPPLEMENTARY_HAN = /\p{Script=Han}/uy;

/**
 * Count CJK characters exactly, in one pass, with no allocation and no regex object per char.
 *
 * Ranges: Hangul syllables and jamo, BMP CJK ideographs, hiragana/katakana, and astral Han.
 * Surrogate pairs (rare CJK extensions beyond the BMP) are counted as their two code units,
 * which slightly over-counts them — again the safe direction.
 */
export function countCjk(text: string): number {
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      SUPPLEMENTARY_HAN.lastIndex = i;
      if (SUPPLEMENTARY_HAN.test(text)) {
        cjk += 2;
        i++;
        continue;
      }
    }
    if (
      (c >= 0xac00 && c <= 0xd7a3)
      || (c >= 0x1100 && c <= 0x11ff)
      || (c >= 0x3130 && c <= 0x318f)
      || (c >= 0x4e00 && c <= 0x9fff)
      || (c >= 0x3400 && c <= 0x4dbf)
      || (c >= 0x3040 && c <= 0x30ff)
    ) cjk++;
  }
  return cjk;
}

/**
 * Cap an estimated token count at a model's context window (codex-router PR #140).
 *
 * A request the provider answered cannot have exceeded the window, so the estimate is never
 * allowed to claim it did: the estimate only ever substitutes a reported-zero (or missing)
 * input count, and a value above the window would be provably false. Positive or missing
 * reported counts are never rewritten here — this bounds the heuristic estimate itself.
 * Non-positive or non-integer windows (unknown model) leave the estimate untouched.
 */
export function capEstimateAtContextWindow(estimate: number, contextWindow: number | undefined): number {
  return typeof contextWindow === "number" && Number.isInteger(contextWindow) && contextWindow > 0
    ? Math.min(estimate, contextWindow)
    : estimate;
}

/**
 * Estimate the token count of a text blob. Pure and deterministic.
 * Returns 0 for empty/whitespace-free-empty input; otherwise ceil(length / ratio), min 1.
 * When `contextWindow` is a positive integer the estimate is capped at it: a request the
 * provider answered cannot have exceeded the window, so the estimate must not claim it did.
 */
export function estimateTokens(text: string, modelId?: string, contextWindow?: number): number {
  if (!text) return 0;
  const len = text.length;
  if (len === 0) return 0;
  const cjk = countCjk(text);
  return estimateTokensFromCharacterCounts(len - cjk, cjk, modelId, contextWindow);
}

export function estimateTokensFromCharacterCounts(
  latin: number,
  cjk: number,
  modelId?: string,
  contextWindow?: number,
): number {
  const len = latin + cjk;
  if (len === 0) return 0;
  const latinRatio = charsPerToken(modelId);
  // Continuous in the CJK share: no threshold, so one added Korean character moves the estimate
  // by a fraction of a token instead of switching the whole blob to a different divisor.
  const estimate = cjk === 0
    ? Math.ceil(len / latinRatio)
    : Math.ceil(latin / latinRatio + cjk / CJK_CHARS_PER_TOKEN);
  return capEstimateAtContextWindow(Math.max(1, estimate), contextWindow);
}
