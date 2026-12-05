import { foldForMatching } from "./redact-folding";

export const REDACTED_SECRET = "[REDACTED]";
const HUB_RELAY_TOKEN_PATTERN = /ocx_hub_relay_[A-Za-z0-9_-]{43}/g;

// Minted management, dashboard, catalog-read, device/pairing, data-plane and Remote Workspace credential values.
// Match inside quoted strings and identifiers as well as standalone tokens.
export const OPEN_CODEX_CREDENTIAL_PATTERN = /ocx_(?:(?:admin|session|device|proof|pair|catalog)_[A-Za-z0-9_-]{43}|data_[0-9a-f]{40})|ocxrw_[A-Za-z0-9_-]{43}/g;

export function redactOpenCodexCredentials(value: string): string {
  return value.replace(OPEN_CODEX_CREDENTIAL_PATTERN, REDACTED_SECRET);
}

/**
 * Credential-bearing header/field names. Exported for transports that must refuse to send
 * credentials over an unsafe channel (e.g. plaintext non-loopback HTTP) rather than
 * re-deriving a narrower local list.
 */
export const SENSITIVE_KEY_PATTERN = /^(?:authorization|proxy-authorization|cookie|set-cookie|set-cookie2|api[-_]?key|x-api-key|x-opencodex-api-key|x-goog-api-key|x-amz-security-token|x-dsh-auth-token|x-openai-agent-assertion|copilot[-_]?session[-_]?token|session[-_]?token|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|client[-_]?secret|password|profile[-_]?arn|exa[-_]?api[-_]?key|keenable[-_]?api[-_]?key)$/i;

/**
 * Colon-labelled credential headers echoed back inside an error body
 * (`x-api-key: <value>`), which the `key=value` rules never match.
 *
 * This is one pass with an explicit decision rather than a stack of regexes
 * that have to reason about each other's output. Three earlier attempts failed
 * exactly there: exempting `Bearer` let anything the Bearer rule could not
 * parse escape both rules; trusting the public `[REDACTED]` marker let a
 * suffix ride along behind it; and splitting into two ordered patterns had the
 * second eat the first one's result.
 *
 * The rule: the value after the label is a credential and gets masked to
 * end-of-line. There is no "keep the readable part" exception, because every
 * round of review found another way to hide a credential inside whatever the
 * previous round chose to preserve — a second label, a repeated `Bearer`
 * scheme, a third token two levels deep. Preserving attacker-controlled text
 * next to a credential is the bug; the scheme word is not worth it.
 *
 * `Bearer` survives only as a fixed prefix on `authorization` /
 * `proxy-authorization`, where it says which scheme failed and carries nothing
 * from the input. `[REDACTED]` is a PUBLIC string an upstream can emit too, so
 * its presence never grants trust.
 *
 * The label boundary is matched over a NORMALIZED VIEW: colon confusables and
 * invisible format characters are folded for matching only, with offsets mapped
 * back so unrelated text keeps its original bytes. Folding the string itself
 * rewrote innocent diagnostics (`ratio∶1` became `ratio:1`).
 */
// Every letter position also accepts \u0001, the placeholder the fold emits for
// an unresolved HTML named reference: `author&ii;zation` is the label with one
// character we cannot name, and that is still the label.
const CREDENTIAL_HEADER_LABEL_RAW = "copilot[_-]?session[_-]?token|session[_-]?token|sessionToken|x-openai-agent-assertion|x-api-key|x-opencodex-api-key|x-goog-api-key|x-amz-security-token|x-dsh-auth-token|api[_-]?key|apiKey|exa[_-]?api[_-]?key|exaApiKey|keenable[_-]?api[_-]?key|keenableApiKey|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|id[_-]?token|client[_-]?secret|clientSecret|authorization|proxy-authorization|cookie|set-cookie|password|secret|token";

const CREDENTIAL_HEADER_LABEL = CREDENTIAL_HEADER_LABEL_RAW
  .replace(/(?<![\[\\])([A-Za-z])(?![\]\-])/g, "[$1\u0001]");


// `\b` is the wrong left boundary for a header name: it matches after a `-` or
// `_`, so `not-authorization:` and `internal_token:` were treated as the
// credential labels they merely end with. Requiring a non-identifier character
// (or start of input) keeps the match to whole field names.
//
// The optional quotes around the label matter: a serialized headers object
// (`{"x-api-key":"<secret>"}`) puts a closing quote between the name and the
// colon, so a bare `label:` pattern never saw it. The pre-existing JSON rules
// below only listed a few field names and did not share this label grammar,
// which is how ordinary JSON serialization — no homoglyphs, no attacker
// alphabet — walked a credential straight through.
const COLON_LABELLED_CREDENTIAL = new RegExp(
  `(?<![A-Za-z0-9_-])["']?(?:${CREDENTIAL_HEADER_LABEL})["']?[^\\S\\r\\n]*:`,
  "gi",
);

/**
 * Framings other than `label: value` that carry the same credential names.
 *
 * An upstream error body is not always a header dump. It can echo the request
 * as a form-encoded string, an XML element, or a multipart part header, and a
 * colon-only matcher sees none of those. Each entry masks the value with the
 * terminator its own grammar defines, so the surrounding structure survives.
 */
const OTHER_FRAMED_CREDENTIALS: Array<[RegExp, string]> = [
  // URL query / form-encoded: `authorization=<value>` up to `&` or `;`.
  // Unconditionally to the separator — a quoted value is NOT allowed to end it
  // early, or `authorization="decoy"<secret>&model=…` leaks the suffix.
  [
    new RegExp(`(?<![A-Za-z0-9_-])(?:${CREDENTIAL_HEADER_LABEL})=[^&;\\r\\n]*`, "gi"),
    "=",
  ],
  // XML/HTML. A tag qualifies when its NAME is a credential (optionally
  // namespace-qualified), or when a whole `name`/`key`/`id` attribute names one
  // — `data-name` does not count, or `<field data-name="authorization">` loses
  // harmless status text.
  //
  // Once a tag qualifies, the mask keeps only the tag name and runs to END OF
  // INPUT. Two stopping points were tried and both leaked: the CLOSING TAG
  // (same-name nesting ended the mask at the inner `</authorization>`, and a
  // self-closing tag had none), then END OF LINE (an opening tag may legally
  // span lines, so `<authorization\n value="…">` left the credential on the
  // next line). XML has no line discipline to borrow, so there is no boundary
  // left worth trusting.
  //
  // Whitespace is allowed around an attribute `=`, which XML permits and an
  // echo may well reproduce.
  [
    new RegExp(
      `(<[^\\S\\r\\n]*(?:[A-Za-z_][\\w.-]*:)?(?:${CREDENTIAL_HEADER_LABEL})(?=[\\s/>]))[\\s\\S]*`,
      "gi",
    ),
    "element",
  ],
  // Multipart part: everything from a credential-named part header to the end
  // of the input. Part-based, not line-based — a body can span lines and the
  // blank line is often missing in a malformed echo.
  //
  // It deliberately does NOT stop at the first `--`: the boundary token is
  // attacker-controlled text, so a body line starting `--not-the-boundary`
  // ended the mask and exposed everything after it. Consuming the remainder
  // costs trailing context in one framing and closes the bypass.
  //
  // Only the part-header name is a regex; the rest of the grammar
  // (`[^\r\n]*\r?\n(?:\r?\n)?` then a non-empty body) is applied by
  // maskMultipartOnce in one pass. As a single regex every candidate on a line
  // without a terminator rescanned that line, quadratic in the input.
  [
    new RegExp(`name=["']?(?:${CREDENTIAL_HEADER_LABEL})["']?`, "gi"),
    "multipart",
  ],
];

/**
 * These run over the FOLDED view too, then map back to the original string.
 *
 * Matching the raw text meant a percent-encoded form key (`author%69zation=`)
 * and an XML character reference (`name="author&#105;zation"`) were invisible,
 * even though both spell the credential name to anything that parses the body.
 * The fold already decodes those, so the grammars are applied there and the
 * mask is written back at the corresponding original offsets.
 */
function maskOtherFramings(value: string): string {
  // Same union rule as the header pass: decoding may add coverage, never
  // remove it.
  const decoded = maskOtherFramingsOnce(value, true);
  const decodedXml = maskXmlIdentifyingAttribute(decoded, true);
  const plain = maskOtherFramingsOnce(decodedXml, false);
  return maskXmlIdentifyingAttribute(plain, false);
}

const XML_TAG_NAME = /<[^\S\r\n]*(?:[A-Za-z_][\w.-]*:)?[A-Za-z_][\w:.-]*/y;
const XML_CREDENTIAL_ATTRIBUTE = new RegExp(
  `(?<![\\w:.-])(?:name|key|id)[^\\S]*=[^\\S]*["']?(?:${CREDENTIAL_HEADER_LABEL})["']?(?=[\\s/>])`,
  "i",
);

/** Find a tag terminator without treating a quoted attribute's `>` as syntax. */
function findXmlTagClose(text: string, from: number): number {
  let quote = "";
  for (let index = from; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  return -1;
}

/** Scan each tag once; a suffix-searching lookahead here makes unterminated tags quadratic. */
function maskXmlIdentifyingAttribute(value: string, decodeEscapes: boolean): string {
  const view = foldForMatching(value, decodeEscapes);
  const { folded } = view;
  let searchFrom = 0;
  while (searchFrom < folded.length) {
    const relativeStart = folded.indexOf("<", searchFrom);
    if (relativeStart === -1) return value;
    const tagStart = relativeStart;
    XML_TAG_NAME.lastIndex = tagStart;
    const tagName = XML_TAG_NAME.exec(folded);
    if (!tagName) {
      searchFrom = tagStart + 1;
      continue;
    }
    const close = findXmlTagClose(folded, tagStart + tagName[0].length);
    const tagEnd = close === -1 ? folded.length : close + 1;
    const attributes = folded.slice(tagStart + tagName[0].length, tagEnd);
    if (XML_CREDENTIAL_ATTRIBUTE.test(attributes)) {
      const start = view.map[tagStart] ?? value.length;
      const headEnd = view.map[tagStart + tagName[0].length] ?? value.length;
      return value.slice(0, start) + value.slice(start, headEnd) + REDACTED_SECRET;
    }
    if (close === -1) return value;
    searchFrom = tagEnd;
  }
  return value;
}

function maskOtherFramingsOnce(value: string, decodeEscapes: boolean): string {
  let current = value;
  for (const [pattern, kind] of OTHER_FRAMED_CREDENTIALS) {
    if (kind === "multipart") {
      current = maskMultipartOnce(current, decodeEscapes, pattern);
      continue;
    }
    const view = foldForMatching(current, decodeEscapes);
    const { folded } = view;
    pattern.lastIndex = 0;
    let out = "";
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(folded)) !== null) {
      const start = view.map[match.index] ?? current.length;
      const end = view.map[match.index + match[0].length] ?? current.length;
      if (start < cursor) continue;
      const head = (() => {
        if (kind === "=") {
          const eq = match[0].indexOf("=");
          const headEnd = view.map[match.index + eq + 1] ?? end;
          return current.slice(start, headEnd);
        }
        const captured = match[1] ?? "";
        const headEnd = view.map[match.index + captured.length] ?? end;
        return current.slice(start, headEnd);
      })();
      const body = current.slice(start + head.length, end);
      if (kind === "multipart" && !body.trim()) continue;
      out += current.slice(cursor, start) + head + REDACTED_SECRET;
      cursor = end;
      if (pattern.lastIndex === match.index) pattern.lastIndex += 1;
    }
    current = out + current.slice(cursor);
  }
  return current;
}

/**
 * The multipart rule: a credential-named part header, the rest of its line, its line break, an
 * optional blank line, then a non-empty body masked to the end of the input. Equivalent to the
 * regex `(name=["']?(?:LABEL)["']?[^\r\n]*\r?\n(?:\r?\n)?)([\s\S]+)`, but linear: when one
 * candidate's line has no usable terminator, every later candidate on that line fails the same way,
 * so the search resumes past the line instead of rescanning it from each candidate.
 */
function maskMultipartOnce(current: string, decodeEscapes: boolean, partHeader: RegExp): string {
  const view = foldForMatching(current, decodeEscapes);
  const { folded } = view;
  partHeader.lastIndex = 0;
  let lineEnd = -1;
  for (let match = partHeader.exec(folded); match !== null; match = partHeader.exec(folded)) {
    const nameEnd = match.index + match[0].length;
    if (nameEnd > lineEnd) {
      lineEnd = nameEnd;
      while (lineEnd < folded.length && folded[lineEnd] !== "\r" && folded[lineEnd] !== "\n") lineEnd++;
    }
    let headEnd = folded[lineEnd] === "\n" ? lineEnd + 1
      : folded[lineEnd] === "\r" && folded[lineEnd + 1] === "\n" ? lineEnd + 2 : -1;
    if (headEnd < 0 || headEnd >= folded.length) {
      partHeader.lastIndex = lineEnd + 1;
      continue;
    }
    const blank = folded[headEnd] === "\n" ? 1 : folded[headEnd] === "\r" && folded[headEnd + 1] === "\n" ? 2 : 0;
    if (headEnd + blank < folded.length) headEnd += blank;
    const start = view.map[match.index] ?? current.length;
    const end = view.map[folded.length] ?? current.length;
    const head = current.slice(start, view.map[headEnd] ?? end);
    if (!current.slice(start + head.length, end).trim()) return current;
    return current.slice(0, start) + head + REDACTED_SECRET;
  }
  return current;
}


/**
 * Run the header rule over BOTH matching views and take the union.
 *
 * Decoding may only ADD coverage. Applying it unconditionally removed some:
 * `&#x1d569;x-api-key: <secret>` decoded to `𝕩x-api-key:`, which folds to
 * `xx-api-key:` and no longer matches the label boundary — so a decode-only
 * view masked LESS than the plain view did. Running both and masking whatever
 * either one finds makes the direction of the change one-way.
 */
function maskCredentialHeaders(value: string): string {
  const decoded = maskCredentialHeadersOnce(value, true);
  return maskCredentialHeadersOnce(decoded, false);
}

function maskCredentialHeadersOnce(value: string, decodeEscapes: boolean): string {
  const view = foldForMatching(value, decodeEscapes);
  const { folded } = view;
  COLON_LABELLED_CREDENTIAL.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = COLON_LABELLED_CREDENTIAL.exec(folded)) !== null) {
    const start = view.map[match.index] ?? value.length;
    const afterLabel = view.map[match.index + match[0].length] ?? value.length;
    if (start < cursor) continue;
    const lineEnd = (() => {
      const nl = value.slice(afterLabel).search(/[\r\n]/);
      return nl === -1 ? value.length : afterLabel + nl;
    })();
    // THE VALUE ALWAYS RUNS TO END-OF-LINE. There is no early termination and
    // no attempt to preserve sibling fields.
    //
    // Three attempts tried to be smarter, and each one leaked: stop at the
    // first closing quote; stop at a closing quote followed by punctuation;
    // stop only when the LABEL was quoted. The third still leaked on an
    // unmatched opening quote (`"x-api-key: "decoy",<secret>`) and on a
    // correctly quoted key whose value quote was a decoy
    // (`{"x-api-key":"decoy"<secret>}`).
    //
    // The pattern is the lesson: any rule that stops early is reading
    // attacker-controlled text to decide where a secret ends, and the attacker
    // gets to write that text. Losing the siblings in a serialized object
    // makes a diagnostic less pretty; stopping early makes it leak. Monotonic
    // and blunt wins.
    const valueEnd = lineEnd;
    const rawValue = value.slice(afterLabel, valueEnd);
    if (!rawValue.trim()) continue;
    // Keep the original separator spacing so a diagnostic still reads as
    // `header: [REDACTED]` rather than `header:[REDACTED]`.
    const gap = /^[^\S\r\n]*/.exec(rawValue)?.[0] ?? "";
    const quote = "";
    // `Bearer` is a fixed prefix, reproduced from a literal — never copied from
    // the input — and only where an auth scheme is meaningful.
    const label = match[0].replace(/[^\S\r\n]*:$/, "").trim();
    const isAuthHeader = /^(?:proxy-)?authorization$/i.test(label);
    const prefix = isAuthHeader && new RegExp(`^[^\\S\\r\\n]*${quote}?Bearer[^\\S\\r\\n]`, "i").test(rawValue)
      ? "Bearer "
      : "";
    out += value.slice(cursor, afterLabel) + gap + quote + prefix + REDACTED_SECRET + quote;
    cursor = valueEnd;
  }
  return out + value.slice(cursor);
}

const SECRET_VALUE_PATTERNS: Array<[RegExp, string] | ((value: string) => string)> = [
  [HUB_RELAY_TOKEN_PATTERN, REDACTED_SECRET],
  // A Bearer token outside a labelled header (prose, JSON fragments, logs).
  // Horizontal whitespace only: `\s+` crossed line boundaries and masked the
  // first word of the NEXT line when a header was quoted with a trailing break.
  [/\b(Bearer)([^\S\r\n]+)[A-Za-z0-9._~+/=-]{8,}\b/gi, `$1$2${REDACTED_SECRET}`],
  [/\b(sk-[A-Za-z0-9][A-Za-z0-9._-]{6,})\b/g, REDACTED_SECRET],
  // GitHub tokens (classic + fine-grained + OAuth/refresh): ghp_/gho_/ghu_/ghs_/ghr_/github_pat_.
  [/\b(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{20,})\b/g, REDACTED_SECRET],
  // GitHub Copilot API tokens: semicolon-joined k=v grammar starting with tid=…
  // (e.g. "tid=abc123;exp=1699999999;sku=copilot_pro;…:sig"). Redact the whole token —
  // a Bearer-prefix rule alone leaves the suffix intact.
  [/\btid=[A-Za-z0-9-]+(?:;[A-Za-z0-9_.-]+=[^;\s"']*)+(?::[A-Za-z0-9+/=_-]+)?/g, REDACTED_SECRET],
  [/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|refreshToken|accessToken|clientSecret|apiKey)=)([^&\s"',;]+)/gi, `$1${REDACTED_SECRET}`],
  [/((?:"(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|refreshToken|accessToken|clientSecret|apiKey)"\s*:\s*"))([^"]+)(")/gi, `$1${REDACTED_SECRET}$3`],
  // Raw JSON "token" field values (Copilot token exchange bodies echo the credential here).
  [/(("token"\s*:\s*"))([^"]+)(")/gi, `$1${REDACTED_SECRET}$4`],
  // Cognition/Devin session keys, and the bare JWTs several providers hand out.
  // A Connect EOS trailer can quote the request that carried the key, and the
  // rules above only fire on a label — `Bearer`, `api_key=`, `"token":` — which
  // a quoted proto field does not have. `eyJ` is the base64url of `{"`, so the
  // JWT rule needs a real three-segment shape and does not match ordinary prose.
  [/\bdevin-session-token\$[A-Za-z0-9._~+/=-]{8,}/g, REDACTED_SECRET],
  maskJwts,
  [/\b(arn:aws:[A-Za-z0-9_-]+:[A-Za-z0-9-]*:\d{12}:[A-Za-z0-9_/:+=,.@-]+)\b/g, REDACTED_SECRET],
];

/**
 * The JWT rule `\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*` applied in one pass. Each
 * segment class excludes the dot, so a segment always runs to the end of its run of token
 * characters and the dot must follow that run. As a regex, every `eyJ` inside one long run without a
 * dot after it rescanned the rest of the run: quadratic. Here a candidate that fails skips past the
 * run, because every later candidate in it ends the same run and fails the same way.
 */
function maskJwts(value: string): string {
  if (!value.includes("eyJ")) return value;
  const start = /\beyJ/g;
  const runEnd = (from: number): number => {
    let at = from;
    while (at < value.length && JWT_SEGMENT_CHAR.test(value[at]!)) at++;
    return at;
  };
  let out = "";
  let cursor = 0;
  for (let match = start.exec(value); match !== null; match = start.exec(value)) {
    const first = match.index + 3;
    const firstEnd = runEnd(first);
    const second = firstEnd + 1;
    const secondEnd = value[firstEnd] === "." && firstEnd - first >= 8 ? runEnd(second) : -1;
    if (secondEnd < 0 || secondEnd - second < 8 || value[secondEnd] !== ".") {
      start.lastIndex = Math.max(firstEnd, secondEnd);
      continue;
    }
    const end = runEnd(secondEnd + 1);
    out += value.slice(cursor, match.index) + REDACTED_SECRET;
    cursor = end;
    start.lastIndex = end;
  }
  return cursor === 0 ? value : out + value.slice(cursor);
}

const JWT_SEGMENT_CHAR = /[A-Za-z0-9_-]/;

type HeaderRecord = Record<string, string | string[] | undefined>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function redactSecretString(value: string): string {
  // Every labelled grammar needs ':', '=' or '<'. Only literal ASCII without escape introducers
  // can rule those out before folding; encoded or Unicode aliases must keep both matching views.
  // Minted OpenCodex credentials need no label, so their mask runs on both paths.
  let redacted = redactOpenCodexCredentials(/[<:=\\%&]|[^\x00-\x7f]/.test(value)
    ? maskOtherFramings(maskCredentialHeaders(value)) : value);
  for (const rule of SECRET_VALUE_PATTERNS) {
    redacted = typeof rule === "function" ? rule(redacted) : redacted.replace(rule[0], rule[1]);
  }
  return redacted;
}

/** Shared bounded representation for caller-controlled scalar metadata stored in logs. */
export function sanitizeLogMetadataString(value: unknown, maxLength = 64): string | undefined {
  if (typeof value !== "string" || !Number.isInteger(maxLength) || maxLength < 1) return undefined;
  // Remove every control/line-separator code point that common terminals and log viewers
  // can render as a record boundary before the value reaches a single-line log field.
  const filtered = value.trim().replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "");
  if (!filtered) return undefined;
  const redacted = redactSecretString(filtered).trim();
  return redacted ? redacted.slice(0, maxLength) : undefined;
}

export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") return redactSecretString(value);
  if (Array.isArray(value)) return value.map(item => redactSecrets(item));
  if (value instanceof Date) return value;
  if (!isPlainObject(value)) return value;

  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    result[key] = isSensitiveKey(key) ? REDACTED_SECRET : redactSecrets(entryValue);
  }
  return result;
}

export function redactHeaders(headers: Headers | HeaderRecord): Record<string, string> {
  const result: Record<string, string> = {};
  const entries = headers instanceof Headers ? headers.entries() : Object.entries(headers);

  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.toLowerCase();
    if (rawValue === undefined) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(", ") : String(rawValue);
    result[key] = isSensitiveKey(key) ? REDACTED_SECRET : redactSecretString(value);
  }

  return result;
}

export function redactUrlForLog(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(HUB_RELAY_TOKEN_PATTERN, REDACTED_SECRET);
  } catch {
    return redactSecretString(url.split("?")[0] ?? url);
  }
}

const USER_HOME_PATH_PATTERNS: Array<[RegExp, string]> = [
  // Windows: C:\Users\<name>\...  ->  C:\Users\[USER]\...
  [/([A-Za-z]:\\Users\\)[^\\/]+/gi, "$1[USER]"],
  // POSIX: /Users/<name>/... (macOS) and /home/<name>/... (Linux)
  [/(\/(?:Users|home)\/)[^/]+/gi, "$1[USER]"],
];

// Path segments whose name alone looks sensitive. Masked so a configured path
// cannot surface a secret-flavored substring in diagnostics or logs.
const SENSITIVE_SEGMENT_PATTERN = /(^|[\\/])([^\\/]*(?:secret|password|passwd|token|api[-_]?key|apikey|credential|email)[^\\/]*)(?=[\\/]|$)/gi;

/**
 * Mask the username segment of an absolute home path so diagnostics can print
 * paths without leaking the OS account name, and mask any path segment whose
 * name looks sensitive (token/secret/password/credential/email/...). Path-focused
 * and secret-safe: also runs {@link redactSecretString} for token-shaped values.
 */
export function redactUserPath(path: string): string {
  let masked = path;
  for (const [pattern, replacement] of USER_HOME_PATH_PATTERNS) {
    masked = masked.replace(pattern, replacement);
  }
  masked = masked.replace(SENSITIVE_SEGMENT_PATTERN, (_m, sep: string) => `${sep}[REDACTED]`);
  return redactSecretString(masked);
}
