/**
 * Detect standalone Antigravity CLI inline quota-exhaustion warning banners on `session/prompt`.
 *
 * When upstream Cloud Code Assist returns HTTP 429 RESOURCE_EXHAUSTED (QUOTA_EXHAUSTED), `agy acp`
 * formats the error as a single warning-prefixed `agent_message_chunk` (`\n⚠ <message>\n`) and
 * completes `session/prompt` with `stopReason: "end_turn"`. Holding only a bounded leading
 * single-line `⚠` prefix lets the adapter turn that failure into a fixed HTTP 429 rate-limit error
 * without delaying ordinary prose or echoing child-authored text.
 */
const MAX_BANNER_CHARS = 512;
const LEADING_BANNER_SHAPE = /^\s*(?:$|⚠[^\r\n]*[\r\n]*$)/;
const QUOTA_EXHAUSTED_BANNER = /^\s*⚠\s+(?:individual quota reached\b|model quota reached\b|quota exhausted\b|you have (?:reached your|exhausted your) .{0,80}\b(?:quota|capacity)\b|resource_exhausted\b|quota_exhausted\b)/i;

export const AGY_ACP_QUOTA_EXHAUSTED_CODE = "agy_acp_quota_exhausted";
export const AGY_ACP_QUOTA_EXHAUSTED_MESSAGE =
  "Antigravity CLI (ACP) reported that the account quota for this model is exhausted.";

export function isAgyQuotaExhaustedBanner(text: string): boolean {
  return text.length <= MAX_BANNER_CHARS
    && LEADING_BANNER_SHAPE.test(text)
    && QUOTA_EXHAUSTED_BANNER.test(text);
}

/**
 * Buffers only a leading whitespace + single-line `⚠` candidate before any thinking or tool call.
 * Any ordinary text bypasses the hold immediately on the first chunk with zero buffering delay.
 */
export class AcpQuotaBannerGate {
  private holding = true;
  private held = "";

  constructor(private readonly release: (text: string) => boolean) {}

  /** Any thinking delta or captured client tool proves this turn is not a bare quota banner. */
  onNonTextActivity(): boolean {
    return this.flush();
  }

  /** Returns true when output was forwarded to the redactor; false while still holding a candidate. */
  pushText(chunk: string): boolean {
    if (!chunk) return false;
    if (!this.holding) return this.release(chunk);
    const candidate = this.held + chunk;
    if (candidate.length <= MAX_BANNER_CHARS && LEADING_BANNER_SHAPE.test(candidate)) {
      this.held = candidate;
      return false;
    }
    this.holding = false;
    this.held = "";
    return this.release(candidate);
  }

  /**
   * Decide at a clean `end_turn`: returns true when the entire text output was a standalone
   * quota-exhaustion warning banner (discarding the raw text so the caller emits a fixed 429);
   * otherwise releases any held non-quota text.
   */
  finishAsQuotaExhausted(): boolean {
    if (this.holding && isAgyQuotaExhaustedBanner(this.held)) {
      this.holding = false;
      this.held = "";
      return true;
    }
    this.flush();
    return false;
  }

  /** Release any held text and disable further holding. */
  flush(): boolean {
    this.holding = false;
    if (!this.held) return false;
    const text = this.held;
    this.held = "";
    return this.release(text);
  }
}
