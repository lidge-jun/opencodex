/** Anthropic fast mode (`speed: "fast"`): wire constants and refusal recognition. */

export const ANTHROPIC_FAST_MODE_BETA = "fast-mode-2026-02-01";

const FAST_REFUSAL_MESSAGE = /\bfast mode\b|\bspeed\b\W{0,2} parameter/i;
const FAST_POOL_REMAINING_HEADER = /^anthropic-fast-(?:input|output)-tokens-remaining$/i;

function anthropicErrorMessage(bodyText: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (!parsed || typeof parsed !== "object") return undefined;
    const error = (parsed as { error?: unknown }).error;
    if (!error || typeof error !== "object") return undefined;
    const message = (error as { message?: unknown }).message;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}

function fastPoolExhausted(headers: Headers): boolean {
  let exhausted = false;
  headers.forEach((value, name) => {
    if (FAST_POOL_REMAINING_HEADER.test(name) && value.trim() === "0") exhausted = true;
  });
  return exhausted;
}

/**
 * Whether a response to a request that actually sent `speed: "fast"` is a fast-lane refusal a
 * standard-speed resend can recover. Pure; the caller supplies a bounded body read.
 */
export function isAnthropicFastRefusal(
  status: number,
  headers: Headers,
  bodyText: string | undefined,
): boolean {
  if (status !== 400 && status !== 429) return false;
  if (status === 429 && fastPoolExhausted(headers)) return true;
  const message = bodyText === undefined ? undefined : anthropicErrorMessage(bodyText);
  return message !== undefined && FAST_REFUSAL_MESSAGE.test(message);
}

/** Merge beta tokens into the single `anthropic-beta` header, case-insensitively. */
export function mergeAnthropicBetaHeader(
  headers: Record<string, string>,
  extraBetas: readonly string[] = [],
): void {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    for (const part of raw.split(",")) {
      const token = part.trim();
      if (!token || seen.has(token.toLowerCase())) continue;
      seen.add(token.toLowerCase());
      tokens.push(token);
    }
  };
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() !== "anthropic-beta") continue;
    add(headers[name] ?? "");
    delete headers[name];
  }
  for (const beta of extraBetas) add(beta);
  if (tokens.length > 0) headers["anthropic-beta"] = tokens.join(",");
}
