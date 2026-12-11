/**
 * Bounded leading hold for bare upstream INVALID_ARGUMENT envelopes.
 *
 * The text is model-channel output, so both checks scan it line by line in linear time. A single
 * backtracking regex over the bullet list ran exponentially on a held envelope ending in a lone
 * `*` and stalled the event loop until the engine's backtrack limit (about 1.2 s per check).
 */
const LIMIT = 8192;
const PREFIX = "INVALID_ARGUMENT (code 400):";

function afterBanner(text: string): string {
  const rest = text.trimStart();
  return rest.startsWith("⚠") ? rest.slice(1).trimStart() : rest;
}

/** Body lines after the prefix so far: each non-blank line must be a `*` bullet. */
function onlyBullets(body: string): boolean {
  return body.split("\n").every(raw => !raw.trim() || raw.trim().startsWith("*"));
}

function possible(text: string): boolean {
  const rest = afterBanner(text);
  if (PREFIX.startsWith(rest)) return true;
  return rest.startsWith(PREFIX) && onlyBullets(rest.slice(PREFIX.length));
}

/** A whole envelope: the prefix, then only bullet lines, each with content, and at least one. */
function complete(text: string): boolean {
  const rest = afterBanner(text);
  if (!rest.startsWith(PREFIX)) return false;
  const body = rest.slice(PREFIX.length);
  const lines = body.split("\n").map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => line.startsWith("*") && line.slice(1).trim().length > 0);
}

export class AcpInvalidArgumentGate {
  private held = "";
  private holding = true;
  constructor(private readonly release: (text: string) => boolean) {}
  pushText(text: string): boolean {
    if (!this.holding) return this.release(text);
    const candidate = this.held + text;
    if (Buffer.byteLength(candidate, "utf8") <= LIMIT && possible(candidate)) {
      this.held = candidate;
      return false;
    }
    this.held = candidate;
    return this.flush();
  }
  finish(): boolean {
    if (this.holding && complete(this.held)) {
      this.held = "";
      this.holding = false;
      return true;
    }
    this.flush();
    return false;
  }
  flush(): boolean {
    this.holding = false;
    const text = this.held;
    this.held = "";
    return text ? this.release(text) : false;
  }
}
