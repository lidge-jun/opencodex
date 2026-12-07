/** Bounded leading hold for bare upstream INVALID_ARGUMENT envelopes. */
const LIMIT = 8192;
const PREFIX = "INVALID_ARGUMENT (code 400):";
const COMPLETE = /^\s*(?:⚠\s*)?INVALID_ARGUMENT \(code 400\):(?:\s*\*\s*[^\r\n]+)+\s*$/;

function possible(text: string): boolean {
  const rest = text.replace(/^\s*(?:⚠\s*)?/, "");
  if (PREFIX.startsWith(rest)) return true;
  if (!rest.startsWith(PREFIX)) return false;
  const body = rest.slice(PREFIX.length);
  return /^(?:\s*\*[^\r\n]*(?:\r?\n|$))*\s*$/.test(body);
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
    if (this.holding && COMPLETE.test(this.held)) {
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
