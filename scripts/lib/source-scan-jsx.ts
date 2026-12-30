/**
 * JSX-aware single-pass lexical scanner for `.tsx` and `.jsx` files.
 *
 * Maintains an explicit context stack separating TypeScript/JavaScript code,
 * template literals, JSX opening tags (attributes + `{expr}` + tag comments),
 * and JSX child text (where apostrophes, quotes, and `/*` / `//` are rendered
 * text rather than TS syntax, while `{/* ... *\/}` is a real comment and
 * `{expr}` re-enters TS code mode).
 */
import type { ScanOptions, SourceScanResult } from "./source-scan";

export interface TsxScanDeps {
  FLAG_CODE: number;
  FLAG_COMMENT: number;
  isIdentChar: (ch: number) => boolean;
  isSpace: (ch: number) => boolean;
  markRange: (
    source: string,
    from: number,
    to: number,
    startLine: number,
    flags: Uint8Array,
    flag: number,
    skipWhitespace: boolean,
  ) => number;
  startsRegexAt: (source: string, slash: number, commentsByEnd: Map<number, number>, isTsx: boolean) => boolean;
  regexLengthAt: (source: string, start: number) => number;
  createScanState: (source: string, options: ScanOptions) => {
    flags: Uint8Array;
    emitCode: (end: number) => void;
    emitMaskedOnly: (end: number) => void;
    recordComment: (
      kind: "line" | "block" | "hashbang",
      start: number,
      end: number,
      startLine: number,
      endLine: number,
      markFlags: boolean,
    ) => void;
    consumeQuoted: (at: number, line: number, quote: number, multiline: boolean) => { at: number; line: number };
    finish: () => SourceScanResult;
  };
}

type Frame =
  | { kind: "template"; braceDepth: number }
  | { kind: "jsxExpr"; braceDepth: number }
  | { kind: "jsxAttrExpr"; braceDepth: number }
  | { kind: "jsxTag"; tag: string }
  | { kind: "jsxText"; tag: string };

const JSX_PREFIX_WORD = new Set([
  "return", "case", "else", "do", "yield", "await", "throw", "default", "in", "of",
]);

function isJsxNameStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36;
}

function isJsxNameChar(ch: number): boolean {
  return isJsxNameStart(ch) || (ch >= 48 && ch <= 57) || ch === 45 || ch === 58 || ch === 46;
}

function isSpaceChar(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13;
}

function skipWsAndComments(source: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < source.length && isSpaceChar(source.charCodeAt(i))) i += 1;
    if (source.charCodeAt(i) === 47 && source.charCodeAt(i + 1) === 47) {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (source.charCodeAt(i) === 47 && source.charCodeAt(i + 1) === 42) {
      const close = source.indexOf("*/", i + 2);
      i = close === -1 ? source.length : close + 2;
      continue;
    }
    return i;
  }
}

function skipBalancedTypeArgs(source: string, openLt: number): number {
  let depth = 0;
  let braceDepth = 0;
  let quote = 0;
  for (let i = openLt; i < source.length; i += 1) {
    const c = source.charCodeAt(i);
    if (quote !== 0) {
      if (c === 92) { i += 1; continue; }
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 47 && source.charCodeAt(i + 1) === 47) {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (c === 47 && source.charCodeAt(i + 1) === 42) {
      const close = source.indexOf("*/", i + 2);
      i = close === -1 ? source.length : close + 1;
      continue;
    }
    if (c === 34 || c === 39 || c === 96) { quote = c; continue; }
    if (c === 123) { braceDepth += 1; continue; }
    if (c === 125) { if (braceDepth > 0) braceDepth -= 1; continue; }
    if (c === 59 && braceDepth === 0) return -1;
    if (c === 60) depth += 1;
    else if (c === 62) {
      if (i > 0 && source.charCodeAt(i - 1) === 61) continue; // `=>` inside function type arg
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** True when `(...)` at `openParen` is followed by `=>` or `:` (a TS generic call/arrow signature). */
function isGenericCallSignature(source: string, openParen: number): boolean {
  let depth = 0;
  let quote = 0;
  for (let i = openParen; i < source.length; i += 1) {
    const c = source.charCodeAt(i);
    if (quote !== 0) {
      if (c === 92) { i += 1; continue; }
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 47 && source.charCodeAt(i + 1) === 47) {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (c === 47 && source.charCodeAt(i + 1) === 42) {
      const close = source.indexOf("*/", i + 2);
      i = close === -1 ? source.length : close + 1;
      continue;
    }
    if (c === 34 || c === 39 || c === 96) { quote = c; continue; }
    if (c === 40) depth += 1;
    else if (c === 41) {
      depth -= 1;
      if (depth === 0) {
        const after = skipWsAndComments(source, i + 1);
        if (source.charCodeAt(after) === 58) return true; // `(...): ReturnType`
        if (source.charCodeAt(after) === 61 && source.charCodeAt(after + 1) === 62) return true; // `(...) =>`
        return false;
      }
    }
  }
  return false;
}

/**
 * Validates the attribute-head grammar right after `<TagName` (never scanning inside `{...}`
 * attribute expressions, which the main state machine handles with full JSX/regex/template support).
 */
function looksLikeValidJsxTagHead(source: string, from: number, tag: string): boolean {
  let i = skipWsAndComments(source, from);
  const firstCh = source.charCodeAt(i);
  if (firstCh === 61) return false; // `<T = Default>` TS default type parameter
  if (firstCh === 62) {
    const afterGt = skipWsAndComments(source, i + 1);
    if (source.charCodeAt(afterGt) === 40) {
      if (isGenericCallSignature(source, afterGt)) return false;
      if (source.indexOf(`</${tag}`, i + 1) === -1) return false;
    }
    return true;
  }
  if (firstCh === 47 && source.charCodeAt(i + 1) === 62) return true;

  // Reject TS 5.0 `<const T ...>` type parameters (never valid JSX attributes).
  if (tag === "const" && isJsxNameStart(firstCh)) {
    let end = i + 1;
    while (end < source.length && isJsxNameChar(source.charCodeAt(end))) end += 1;
    const afterIdent = skipWsAndComments(source, end);
    const ac = source.charCodeAt(afterIdent);
    if (ac === 62 || ac === 44 || ac === 61 || source.startsWith("extends", afterIdent)) return false;
  }

  // Reject `<T extends Foo>` generic arrow functions (allow JSX `extends=` attribute).
  if (source.startsWith("extends", i) && !isJsxNameChar(source.charCodeAt(i + 7))) {
    const afterExt = skipWsAndComments(source, i + 7);
    if (source.charCodeAt(afterExt) !== 61) return false;
  }

  // Walk attribute tokens until `>`, `/>`, `{`, or an explicit `attr=` with a JSX value (`"`, `'`, `{`).
  let steps = 0;
  while (i < source.length && steps < 64) {
    steps += 1;
    i = skipWsAndComments(source, i);
    const c = source.charCodeAt(i);
    if (c === 62) return true;
    if (c === 47 && source.charCodeAt(i + 1) === 62) return true;
    if (c === 123) return true; // `{...spread}` attribute
    if (!isJsxNameStart(c)) return false;
    let nameEnd = i + 1;
    while (nameEnd < source.length && isJsxNameChar(source.charCodeAt(nameEnd))) nameEnd += 1;
    const afterName = skipWsAndComments(source, nameEnd);
    const next = source.charCodeAt(afterName);
    if (next === 61) {
      const valStart = skipWsAndComments(source, afterName + 1);
      const vc = source.charCodeAt(valStart);
      return vc === 34 || vc === 39 || vc === 123;
    }
    if (next === 62 || (next === 47 && source.charCodeAt(afterName + 1) === 62) || next === 123) {
      return true;
    }
    if (!isJsxNameStart(next)) return false;
    i = afterName;
  }
  return false;
}

export function scanTsx(source: string, options: ScanOptions, deps: TsxScanDeps): SourceScanResult {
  const { FLAG_CODE, FLAG_COMMENT, isIdentChar, isSpace, markRange, startsRegexAt, regexLengthAt, createScanState } = deps;
  const state = createScanState(source, options);
  const { flags } = state;
  const commentsByEnd = new Map<number, number>();
  const frames: Frame[] = [];
  let at = 0;
  let line = 0;

  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    const end = nl === -1 ? source.length : nl;
    state.recordComment("hashbang", 0, end, 0, 0, false);
    commentsByEnd.set(end, 0);
    at = end;
  }

  const skipBackTrivia = (pos: number): number => {
    let i = pos;
    for (;;) {
      while (i > 0 && isSpace(source.charCodeAt(i - 1))) i -= 1;
      const start = commentsByEnd.get(i);
      if (start === undefined) return i;
      i = start;
    }
  };

  const startsJsxAt = (lt: number): boolean => {
    const i = skipBackTrivia(lt);
    if (i === 0) return true;
    const prev = source.charCodeAt(i - 1);
    if (isIdentChar(prev)) {
      let start = i;
      while (start > 0 && isIdentChar(source.charCodeAt(start - 1))) start -= 1;
      const before = skipBackTrivia(start);
      if (before > 0 && source.charCodeAt(before - 1) === 46 && (before < 2 || source.charCodeAt(before - 2) !== 46)) {
        return false;
      }
      return JSX_PREFIX_WORD.has(source.slice(start, i));
    }
    if (prev === 33) {
      // Distinguish TS postfix non-null `a! < b` from prefix logical `! <Tag>`.
      const beforeBang = skipBackTrivia(i - 1);
      if (beforeBang === 0) return true;
      const b = source.charCodeAt(beforeBang - 1);
      return !(isIdentChar(b) || b === 93 || b === 41);
    }
    if (prev === 62) return i >= 2 && source.charCodeAt(i - 2) === 61; // `=> <Tag>`
    return prev !== 41 && prev !== 93 && prev !== 125 && prev !== 34 && prev !== 39 && prev !== 96;
  };

  const scanTemplateTail = (): void => {
    const stop = /[`\\]|\$\{/g;
    let from = at;
    for (;;) {
      stop.lastIndex = from;
      const hit = stop.exec(source);
      if (!hit) {
        line = markRange(source, at, source.length, line, flags, FLAG_CODE, true);
        state.emitMaskedOnly(source.length);
        at = source.length;
        return;
      }
      if (hit[0] === "\\") { from = hit.index + 2; continue; }
      line = markRange(source, at, hit.index, line, flags, FLAG_CODE, true);
      state.emitMaskedOnly(hit.index);
      const tokenEnd = hit.index + hit[0].length;
      line = markRange(source, hit.index, tokenEnd, line, flags, FLAG_CODE, false);
      state.emitCode(tokenEnd);
      at = tokenEnd;
      if (hit[0] === "${") frames.push({ kind: "template", braceDepth: 0 });
      return;
    }
  };

  const tryOpenJsx = (lt: number, inChildText: boolean): boolean => {
    let j = lt + 1;
    while (j < source.length && isSpace(source.charCodeAt(j))) j += 1;
    if (source.charCodeAt(j) === 62) {
      line = markRange(source, lt, j + 1, line, flags, FLAG_CODE, true);
      state.emitCode(j + 1);
      at = j + 1;
      frames.push({ kind: "jsxText", tag: "" });
      return true;
    }
    if (!isJsxNameStart(source.charCodeAt(lt + 1))) return false;
    let nameEnd = lt + 2;
    while (nameEnd < source.length && isJsxNameChar(source.charCodeAt(nameEnd))) nameEnd += 1;
    const tag = source.slice(lt + 1, nameEnd);
    let headEnd = nameEnd;
    if (source.charCodeAt(headEnd) === 60) {
      const afterArgs = skipBalancedTypeArgs(source, headEnd);
      if (afterArgs === -1) return false;
      headEnd = afterArgs;
    }
    const nextCh = source.charCodeAt(headEnd);
    if (nextCh !== 62 && nextCh !== 47 && !isSpace(nextCh)) return false;
    if (!inChildText && !looksLikeValidJsxTagHead(source, headEnd, tag)) return false;
    line = markRange(source, lt, headEnd, line, flags, FLAG_CODE, true);
    state.emitCode(headEnd);
    at = headEnd;
    frames.push({ kind: "jsxTag", tag });
    return true;
  };

  const tryConsumeJsxCommentBlock = (openBrace: number): boolean => {
    let p = openBrace + 1;
    const spans: Array<[number, number]> = [];
    for (;;) {
      while (p < source.length && isSpace(source.charCodeAt(p))) p += 1;
      if (source.charCodeAt(p) === 47 && source.charCodeAt(p + 1) === 42) {
        const close = source.indexOf("*/", p + 2);
        if (close === -1) return false;
        spans.push([p, close + 2]);
        p = close + 2;
        continue;
      }
      if (source.charCodeAt(p) === 125 && spans.length > 0) {
        let cursor = openBrace;
        for (const [cStart, cEnd] of spans) {
          line = markRange(source, cursor, cStart, line, flags, FLAG_COMMENT, true);
          state.emitCode(cStart);
          const startLine = line;
          line = markRange(source, cStart, cEnd, line, flags, FLAG_COMMENT, false);
          state.recordComment("block", cStart, cEnd, startLine, line, true);
          commentsByEnd.set(cEnd, cStart);
          cursor = cEnd;
        }
        line = markRange(source, cursor, p + 1, line, flags, FLAG_COMMENT, true);
        state.emitCode(p + 1);
        at = p + 1;
        return true;
      }
      return false;
    }
  };

  const jsxTextBoundary = /[<{]/g;
  const jsxTagBoundary = /["'/{}>]/g;
  const codeBoundary = /["'`/{}<]/g;

  while (at < source.length) {
    const top = frames[frames.length - 1];

    if (top?.kind === "jsxText") {
      jsxTextBoundary.lastIndex = at;
      const hit = jsxTextBoundary.exec(source);
      if (!hit) {
        line = markRange(source, at, source.length, line, flags, FLAG_CODE, true);
        state.emitMaskedOnly(source.length);
        break;
      }
      if (hit.index > at) {
        line = markRange(source, at, hit.index, line, flags, FLAG_CODE, true);
        state.emitMaskedOnly(hit.index);
        at = hit.index;
      }
      const ch = source.charCodeAt(at);
      if (ch === 123) {
        if (tryConsumeJsxCommentBlock(at)) continue;
        if (line < flags.length) flags[line]! |= FLAG_CODE;
        state.emitCode(at + 1);
        at += 1;
        frames.push({ kind: "jsxExpr", braceDepth: 0 });
      } else if (source.charCodeAt(at + 1) === 47) {
        let p = at + 2;
        while (p < source.length && isSpace(source.charCodeAt(p))) p += 1;
        const nameStart = p;
        while (p < source.length && isJsxNameChar(source.charCodeAt(p))) p += 1;
        const closeName = source.slice(nameStart, p);
        while (p < source.length && isSpace(source.charCodeAt(p))) p += 1;
        if (source.charCodeAt(p) === 62) {
          line = markRange(source, at, p + 1, line, flags, FLAG_CODE, true);
          state.emitCode(p + 1);
          at = p + 1;
          for (let idx = frames.length - 1; idx >= 0; idx -= 1) {
            const f = frames[idx]!;
            if (f.kind !== "jsxText") break;
            if (f.tag === closeName) { frames.length = idx; break; }
          }
        } else {
          if (line < flags.length) flags[line]! |= FLAG_CODE;
          state.emitMaskedOnly(at + 1);
          at += 1;
        }
      } else if (!tryOpenJsx(at, true)) {
        if (line < flags.length) flags[line]! |= FLAG_CODE;
        state.emitMaskedOnly(at + 1);
        at += 1;
      }
      continue;
    }

    if (top?.kind === "jsxTag") {
      jsxTagBoundary.lastIndex = at;
      const hit = jsxTagBoundary.exec(source);
      if (!hit) {
        line = markRange(source, at, source.length, line, flags, FLAG_CODE, true);
        state.emitCode(source.length);
        break;
      }
      if (hit.index > at) {
        line = markRange(source, at, hit.index, line, flags, FLAG_CODE, true);
        state.emitCode(hit.index);
        at = hit.index;
      }
      const ch = source.charCodeAt(at);
      if (ch === 34 || ch === 39) {
        if (line < flags.length) flags[line]! |= FLAG_CODE;
        state.emitCode(at + 1);
        const bodyStart = at + 1;
        const closeQuote = source.indexOf(ch === 34 ? '"' : "'", bodyStart);
        const end = closeQuote === -1 ? source.length : closeQuote;
        line = markRange(source, bodyStart, end, line, flags, FLAG_CODE, true);
        state.emitMaskedOnly(end);
        if (closeQuote !== -1) {
          if (line < flags.length) flags[line]! |= FLAG_CODE;
          at = end + 1;
          state.emitCode(at);
        } else {
          at = end;
        }
      } else if (ch === 47 && source.charCodeAt(at + 1) === 47) {
        const nl = source.indexOf("\n", at + 2);
        const end = nl === -1 ? source.length : nl;
        state.recordComment("line", at, end, line, line, true);
        commentsByEnd.set(end, at);
        at = end;
      } else if (ch === 47 && source.charCodeAt(at + 1) === 42) {
        const close = source.indexOf("*/", at + 2);
        const end = close === -1 ? source.length : close + 2;
        const startLine = line;
        line = markRange(source, at, end, line, flags, FLAG_COMMENT, false);
        state.recordComment("block", at, end, startLine, line, true);
        commentsByEnd.set(end, at);
        at = end;
      } else if (ch === 123) {
        if (line < flags.length) flags[line]! |= FLAG_CODE;
        state.emitCode(at + 1);
        at += 1;
        frames.push({ kind: "jsxAttrExpr", braceDepth: 0 });
      } else if (ch === 47 && source.charCodeAt(at + 1) === 62) {
        if (line < flags.length) flags[line]! |= FLAG_CODE;
        state.emitCode(at + 2);
        at += 2;
        frames.pop();
      } else if (ch === 62) {
        if (line < flags.length) flags[line]! |= FLAG_CODE;
        state.emitCode(at + 1);
        at += 1;
        frames[frames.length - 1] = { kind: "jsxText", tag: top.tag };
      } else {
        if (line < flags.length) flags[line]! |= FLAG_CODE;
        state.emitCode(at + 1);
        at += 1;
      }
      continue;
    }

    codeBoundary.lastIndex = at;
    const hit = codeBoundary.exec(source);
    if (!hit) {
      line = markRange(source, at, source.length, line, flags, FLAG_CODE, true);
      state.emitCode(source.length);
      break;
    }
    if (hit.index > at) {
      line = markRange(source, at, hit.index, line, flags, FLAG_CODE, true);
      state.emitCode(hit.index);
      at = hit.index;
    }
    const ch = source.charCodeAt(at);

    if (ch === 60) {
      if (startsJsxAt(at) && tryOpenJsx(at, false)) continue;
      if (line < flags.length) flags[line]! |= FLAG_CODE;
      state.emitCode(at + 1);
      at += 1;
    } else if (ch === 123 || ch === 125) {
      if (line < flags.length) flags[line]! |= FLAG_CODE;
      state.emitCode(at + 1);
      at += 1;
      if (top && (top.kind === "template" || top.kind === "jsxExpr" || top.kind === "jsxAttrExpr")) {
        if (ch === 123) top.braceDepth += 1;
        else if (top.braceDepth > 0) top.braceDepth -= 1;
        else {
          frames.pop();
          if (top.kind === "template") scanTemplateTail();
        }
      }
    } else if (ch === 96) {
      if (line < flags.length) flags[line]! |= FLAG_CODE;
      state.emitCode(at + 1);
      at += 1;
      scanTemplateTail();
    } else if (ch === 34 || ch === 39) {
      ({ at, line } = state.consumeQuoted(at, line, ch, false));
    } else if (source.charCodeAt(at + 1) === 47) {
      const nl = source.indexOf("\n", at + 2);
      const end = nl === -1 ? source.length : nl;
      state.recordComment("line", at, end, line, line, true);
      commentsByEnd.set(end, at);
      at = end;
    } else if (source.charCodeAt(at + 1) === 42) {
      const close = source.indexOf("*/", at + 2);
      const end = close === -1 ? source.length : close + 2;
      const startLine = line;
      line = markRange(source, at, end, line, flags, FLAG_COMMENT, false);
      state.recordComment("block", at, end, startLine, line, true);
      commentsByEnd.set(end, at);
      at = end;
    } else {
      const len = startsRegexAt(source, at, commentsByEnd, true) ? regexLengthAt(source, at + 1) : 0;
      if (line < flags.length) flags[line]! |= FLAG_CODE;
      if (len > 0) {
        const end = at + 1 + len;
        state.emitCode(at + 1);
        state.emitMaskedOnly(end);
        at = end;
      } else {
        state.emitCode(at + 1);
        at += 1;
      }
    }
  }

  return state.finish();
}
