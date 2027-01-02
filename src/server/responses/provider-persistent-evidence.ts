/** Verified tool evidence only. A summary, claim or header can never support a review. */
import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from "node:crypto";
import { REDACTED_SECRET, redactSecretString, SENSITIVE_KEY_PATTERN } from "../../lib/redact";

export const MAX_REVIEW_BYTES = 192 * 1024;
const MAX_SEALED_BYTES = 8 * 1024 * 1024;
const processKey = createSecretKey(randomBytes(32));
let retained = 0;

export type Fact = { name: string; input: Record<string, unknown>; output: string };
/** The newest results, and how many older ones no longer fit. */
export interface Evidence { facts: Fact[]; omitted: number }

const LABEL = SENSITIVE_KEY_PATTERN.source.slice(1, -1);
const FORM_PART = new RegExp("(form-data;[^\\r\\n]{0,200}?\\bname=[\"']?" + LABEL + "[\"']?[^\\r\\n]{0,400}\\r?\\n(?:[^\\r\\n]{1,400}\\r?\\n){0,4}\\r?\\n)[^\\r\\n]+", "gi");
const VALUE = new RegExp("((?<![A-Za-z0-9_-])" + LABEL + "\\\\{0,4}[\"']?[^\\S\\r\\n]{0,8}[:=\uFF1A\uFF1D][^\\S\\r\\n]{0,8}\\\\{0,4}[\"']?(?:[A-Za-z][A-Za-z0-9-]{0,30}[^\\S\\r\\n]{1,8})??)(?=[!-~]{0,200}\\d)[A-Za-z0-9+/_.~$!@#%^&*=-]{6,}", "gi");
const TOKEN = /(?<![A-Za-z0-9])(?:sk-|gh[pousr]_|github_pat_|eyJ|devin-session|ocx)[A-Za-z0-9_$.~+/=-]{8,}/g;
const BEARER = /\b(Bearer[^\S\r\n]{1,8})(?=[!-~]{0,200}\d)[A-Za-z0-9._~+/=-]{8,}/gi;

/** For words of the user or the model. A task that lost its second half could pass as complete, so this hides one value
 * that looks like a secret and never the text after it. The reviewer is the model that already holds that text. */
export function maskProse(text: string): string {
  return text.replace(VALUE, "$1" + REDACTED_SECRET).replace(BEARER, "$1" + REDACTED_SECRET).replace(TOKEN, word => redactSecretString(word));
}

/** For tool data. The log redactor hides more than the value, so it gets one line at a time. */
function maskResult(text: string): string {
  if (redactSecretString(text) === text) return text;
  return text.replace(FORM_PART, "$1" + REDACTED_SECRET).replace(/[^\r\n]+/g, line => redactSecretString(line));
}

export function masked(value: unknown, secret = false): unknown {
  if (typeof value === "string") return secret ? REDACTED_SECRET : maskResult(value);
  if (Array.isArray(value)) return value.map(item => masked(item, secret));
  if (!value || typeof value !== "object") return secret && typeof value === "number" ? REDACTED_SECRET : value;
  return Object.fromEntries(Object.entries(value).map(([key, item], index) =>
    [redactSecretString(key) === key ? key : REDACTED_SECRET + index, masked(item, secret || SENSITIVE_KEY_PATTERN.test(key))]));
}

export function reviewJson(value: unknown): string | undefined {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) <= MAX_REVIEW_BYTES) return json;
}

function excerpt(text: string, max: number, what: string): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.7)).replace(/[\uD800-\uDBFF]$/u, "");
  const tail = text.slice(-Math.floor(max * 0.3)).replace(/^[\uDC00-\uDFFF]/u, "");
  return head + "\n[OpenCodex omitted " + (text.length - head.length - tail.length) + " characters of this " + what + "]\n" + tail;
}

/** A patch is part of the input and can be longer than any output. */
export function shortened(fact: Fact, max: number): Fact {
  const input = JSON.stringify(fact.input).length <= max ? fact.input
    : JSON.parse(JSON.stringify(fact.input, (_key, item) => typeof item === "string" ? excerpt(item, max, "input") : item));
  return { name: fact.name, input: JSON.stringify(input).length <= max * 2 ? input : { omitted: excerpt(JSON.stringify(input), max, "input") },
    output: excerpt(fact.output, max, "result") };
}

/** Recent results prove the most, so old ones shrink first and leave first. */
export function fitEvidence({ facts, omitted }: Evidence, fits: (candidate: Evidence) => boolean): Evidence | undefined {
  const attempt = (list: Fact[]) => {
    const candidate = { facts: list, omitted: omitted + facts.length - list.length };
    return fits(candidate) ? candidate : undefined;
  };
  for (const max of [32_768, 8_192, 2_048]) {
    const fitting = attempt(facts.map(fact => shortened(fact, max)));
    if (fitting) return fitting;
  }
  const tiers = (newest: number, recent: number) => facts.map((fact, index) =>
    shortened(fact, index >= facts.length - 8 ? newest : index >= facts.length - 64 ? recent : 120));
  const small = tiers(2_048, 512);
  const all = attempt(tiers(8_192, 1_024)) ?? attempt(small);
  if (all) return all;
  // A very large task leaves room for little more than a trace of each result.
  for (const list of [small, tiers(120, 120)]) {
    for (let kept = list.length; kept > 0; kept = Math.floor(kept * 0.8)) {
      const fitting = attempt(list.slice(-kept));
      if (fitting) return fitting;
    }
  }
}

interface Sealed {
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

export class ReviewWindow {
  private readonly binding = randomBytes(32);
  private sealed?: Sealed;

  save(task: readonly string[], evidence: Evidence): boolean {
    const json = reviewJson(masked(evidence));
    if (!json || retained - this.bytes + Buffer.byteLength(json) > MAX_SEALED_BYTES) return false;
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", processKey, nonce);
    cipher.setAAD(Buffer.concat([this.binding, Buffer.from(JSON.stringify(task))]));
    const ciphertext = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
    this.clear();
    this.sealed = { nonce, ciphertext, tag: cipher.getAuthTag() };
    retained += this.bytes;
    return true;
  }

  get bytes() { return this.sealed?.ciphertext.length ?? 0; }

  read(task: readonly string[]): Evidence | undefined {
    if (!this.sealed) return { facts: [], omitted: 0 };
    const { nonce, ciphertext, tag } = this.sealed;
    const decipher = createDecipheriv("aes-256-gcm", processKey, nonce);
    decipher.setAAD(Buffer.concat([this.binding, Buffer.from(JSON.stringify(task))]));
    decipher.setAuthTag(tag);
    const bytes = decipher.update(ciphertext);
    try {
      if (decipher.final().length) return;
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      return;
    } finally {
      bytes.fill(0);
    }
  }

  clear() {
    retained -= this.bytes;
    this.sealed?.ciphertext.fill(0);
    delete this.sealed;
  }
}
