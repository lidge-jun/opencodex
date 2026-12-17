/**
 * String-aware TOML value scanner used by the Codex feature-flag editor.
 *
 * `src/codex/features.ts` owns which flags are read and written. This file owns
 * how a value is encoded, decoded, and located without disturbing the bytes
 * around it. It stays separate so the feature module does not also carry a lexer.
 */

/**
 * Encode a string as a TOML single-line basic string.
 *
 * Character-by-character on purpose. A chained-replace implementation
 * (`.replace(/\\/g, "\\\\").replace(/\t/g, "\\t")`) corrupts input: the backslash
 * pass runs first, then later passes insert NEW backslashes the first pass can no
 * longer protect. Single-line basic strings handle every case including embedded
 * `"""`, which a multi-line `"""..."""` form cannot.
 */
export function encodeTomlBasicString(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case "\\": out += "\\\\"; break;
      case '"': out += '\\"'; break;
      case "\n": out += "\\n"; break;
      case "\r": out += "\\r"; break;
      case "\t": out += "\\t"; break;
      case "\b": out += "\\b"; break;
      case "\f": out += "\\f"; break;
      default: {
        const code = ch.codePointAt(0)!;
        out += code < 0x20 || code === 0x7f
          ? `\\u${code.toString(16).padStart(4, "0")}`
          : ch;
      }
    }
  }
  return out + '"';
}

/**
 * Decode one TOML string token INCLUDING its quotes. Basic strings (`"..."`)
 * unescape; literal strings (`'...'`) are verbatim — a backslash is not special
 * there. Returns null for anything that is not a string token.
 */
export function decodeTomlStringToken(token: string): string | null {
  if (token.length < 2) return null;
  // Multi-line literal string: `'''...'''` verbatim (backslashes not special).
  if (token.startsWith("'''")) {
    return token.endsWith("'''") && token.length >= 6
      ? normalizeTomlMultilineBody(token.slice(3, -3))
      : null;
  }
  // Multi-line basic string: `"""..."""` with escapes.
  if (token.startsWith('"""')) {
    if (!token.endsWith('"""') || token.length < 6) return null;
    return decodeBasicStringBody(normalizeTomlMultilineBody(token.slice(3, -3)), true);
  }
  if (token.startsWith("'")) {
    return token.endsWith("'") ? token.slice(1, -1) : null;
  }
  if (!token.startsWith('"') || !token.endsWith('"')) return null;
  return decodeBasicStringBody(token.slice(1, -1));
}

/** Apply TOML's multi-line newline rules before string-body decoding. */
function normalizeTomlMultilineBody(body: string): string {
  const normalized = body.replace(/\r\n/g, "\n");
  return normalized.startsWith("\n") ? normalized.slice(1) : normalized;
}

/** Unescape the body of a TOML basic string (single- or multi-line). */
function decodeBasicStringBody(body: string, multiline = false): string | null {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") { out += ch; continue; }
    const esc = body[++i];
    if (multiline) {
      let newline = i;
      while (body[newline] === " " || body[newline] === "\t") newline++;
      if (body[newline] === "\n") {
        i = newline;
        while (body[i + 1] === " " || body[i + 1] === "\t" || body[i + 1] === "\n") i++;
        continue;
      }
    }
    switch (esc) {
      case "\\": out += "\\"; break;
      case '"': out += '"'; break;
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "u": {
        const code = parseInt(body.slice(i + 1, i + 5), 16);
        if (Number.isNaN(code)) return null;
        out += String.fromCodePoint(code);
        i += 4;
        break;
      }
      case "U": {
        const code = parseInt(body.slice(i + 1, i + 9), 16);
        if (Number.isNaN(code)) return null;
        out += String.fromCodePoint(code);
        i += 8;
        break;
      }
      default: return null;
    }
  }
  return out;
}

/**
 * End index (exclusive) of the TOML value starting at or after `start` in `text`.
 * String-aware: basic strings honor backslash escapes, literal strings do not.
 * Inline tables and arrays nest and are scanned with the same awareness.
 */
export function scanTomlValueEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  const first = text[i];
  if (first === '"') {
    // Multi-line basic string: `"""..."""`. The closing delimiter is a triple
    // quote; a single or double quote inside the body does not end the token.
    if (text[i + 1] === '"' && text[i + 2] === '"') {
      i += 3;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
          // TOML permits up to two quotes immediately inside the closing
          // delimiter, so a 4- or 5-quote run means the extra one or two
          // quotes are part of the value. Consume the full valid run and
          // keep the surplus quotes in the body.
          let end = i + 3;
          if (text[end] === '"') {
            end++;
            if (text[end] === '"') end++;
          }
          return end;
        }
        i++;
      }
      return text.length;
    }
    i++;
    while (i < text.length) {
      if (text[i] === "\\") { i += 2; continue; }
      if (text[i] === '"') return i + 1;
      i++;
    }
    return text.length;
  }
  if (first === "'") {
    // Multi-line literal string: `'''...'''`.
    if (text[i + 1] === "'" && text[i + 2] === "'") {
      i += 3;
      while (i < text.length) {
        if (text[i] === "'" && text[i + 1] === "'" && text[i + 2] === "'") {
          // Same as multi-line basic: up to two surplus single quotes can
          // precede the closing delimiter and remain part of the value.
          let end = i + 3;
          if (text[end] === "'") {
            end++;
            if (text[end] === "'") end++;
          }
          return end;
        }
        i++;
      }
      return text.length;
    }
    const close = text.indexOf("'", i + 1);
    return close === -1 ? text.length : close + 1;
  }
  if (first === "{") {
    const close = findInlineTableEnd(text, i);
    return close === -1 ? text.length : close + 1;
  }
  if (first === "[") {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"' || c === "'") { i = scanTomlValueEnd(text, i); continue; }
      if (c === "[") depth++;
      else if (c === "]") { depth--; if (depth === 0) return i + 1; }
      i++;
    }
    return text.length;
  }
  while (i < text.length && !/[\s,}\]#]/.test(text[i])) i++;
  return i;
}

/** Index of the `}` matching the `{` at `openIdx`, string-aware, or -1. */
export function findInlineTableEnd(text: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") { i = scanTomlValueEnd(text, i); continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}

export interface InlineEntry { keyStart: number; valueStart: number; valueEnd: number }

/** Locate a top-level assignment while skipping complete (possibly multiline) values. */
export function findTomlAssignment(text: string, key: string): InlineEntry | null {
  let lineStart = 0;
  while (lineStart < text.length) {
    let i = lineStart;
    while (text[i] === " " || text[i] === "\t") i++;
    const keyStart = i;
    let keyText = "";
    if (text[i] === '"' || text[i] === "'") {
      const keyEnd = scanTomlValueEnd(text, i);
      keyText = decodeTomlStringToken(text.slice(i, keyEnd)) ?? "";
      i = keyEnd;
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(text.slice(i));
      if (match) {
        keyText = match[0];
        i += match[0].length;
      }
    }
    while (text[i] === " " || text[i] === "\t") i++;
    if (keyText && text[i] === "=") {
      const valueStart = i + 1;
      const valueEnd = scanTomlValueEnd(text, valueStart);
      if (keyText === key) return { keyStart, valueStart, valueEnd };
      const nextLine = text.indexOf("\n", valueEnd);
      lineStart = nextLine === -1 ? text.length : nextLine + 1;
      continue;
    }
    const nextLine = text.indexOf("\n", lineStart);
    lineStart = nextLine === -1 ? text.length : nextLine + 1;
  }
  return null;
}

/**
 * Locate `key = value` inside the inline-table body spanning [bodyStart, bodyEnd)
 * (exclusive of the braces), string-aware on both keys and values, or null.
 */
export function findInlineEntry(text: string, bodyStart: number, bodyEnd: number, key: string): InlineEntry | null {
  let i = bodyStart;
  while (i < bodyEnd) {
    while (i < bodyEnd && /[\s,]/.test(text[i])) i++;
    if (i >= bodyEnd) break;
    const entryStart = i;
    let keyText: string;
    if (text[i] === '"' || text[i] === "'") {
      const keyEnd = scanTomlValueEnd(text, i);
      keyText = decodeTomlStringToken(text.slice(i, keyEnd)) ?? "";
      i = keyEnd;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i, bodyEnd));
      if (!m) break;
      keyText = m[0];
      i += m[0].length;
    }
    while (i < bodyEnd && /\s/.test(text[i])) i++;
    if (text[i] !== "=") { i = entryStart + 1; continue; }
    i++;
    while (i < bodyEnd && /\s/.test(text[i])) i++;
    const valueStart = i;
    const valueEnd = Math.min(scanTomlValueEnd(text, valueStart), bodyEnd);
    if (keyText === key) return { keyStart: entryStart, valueStart, valueEnd };
    i = valueEnd;
  }
  return null;
}

/** Whether a TOML assignment's value starts with a triple-quoted string. */
export function isMultilineTomlString(text: string, valueStart: number): boolean {
  let start = valueStart;
  while (text[start] === " " || text[start] === "\t") start++;
  return text.startsWith('"""', start) || text.startsWith("'''", start);
}

/** Whether one field in a supported inline `multi_agent_v2` table is triple-quoted. */
export function hasInlineMultilineTomlString(text: string, assignment: InlineEntry, key: string): boolean {
  let openIdx = assignment.valueStart;
  while (text[openIdx] === " " || text[openIdx] === "\t") openIdx++;
  if (text[openIdx] !== "{") return false;
  const closeIdx = findInlineTableEnd(text, openIdx);
  if (closeIdx === -1) return false;
  const entry = findInlineEntry(text, openIdx + 1, closeIdx, key);
  return entry !== null && isMultilineTomlString(text, entry.valueStart);
}
