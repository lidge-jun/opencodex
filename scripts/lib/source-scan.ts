/**
 * Single-pass lexical scanner for TypeScript/TSX/JS, CSS, and Rust sources.
 *
 * Uses boundary-jump scanning (matching only quotes, templates, slashes, and braces)
 * so scanning the entire repository stays well under one second while preserving
 * exact comment spans, SLOC, comment block lengths, and masked/stripped views.
 */

import { scanTsx } from "./source-scan-jsx";

export type ScanLanguage = "ts" | "css" | "rust";

export interface CommentSpan {
  kind: "line" | "block" | "hashbang";
  startLine: number;
  endLine: number;
  start: number;
  end: number;
  text: string;
}

export interface ScanOptions {
  isTsx?: boolean;
  includeMasked?: boolean;
  includeStripped?: boolean;
}

export interface SourceScanResult {
  rawLines: number;
  sloc: number;
  commentOnlyLines: number;
  commentLines: number;
  commentBlockRuns: number[];
  comments: CommentSpan[];
  masked?: string;
  stripped?: string;
}

const FLAG_CODE = 1;
const FLAG_COMMENT = 2;

const REGEX_AFTER_WORD = new Set([
  "return", "typeof", "case", "in", "of", "do", "else", "void",
  "delete", "await", "yield", "new", "throw", "instanceof", "default",
]);
const CONDITION_WORD = new Set(["if", "while", "for", "with"]);

export function countRawLines(text: string): number {
  if (text.length === 0) return 1;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return text.charCodeAt(text.length - 1) === 10 ? count - 1 : count;
}

function isIdentChar(ch: number): boolean {
  return (ch >= 65 && ch <= 90)
    || (ch >= 97 && ch <= 122)
    || (ch >= 48 && ch <= 57)
    || ch === 95
    || ch === 36;
}

function isSpace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13;
}

function blankSpan(text: string): string {
  if (!text.includes("\n")) return " ".repeat(text.length);
  return text.split("\n").map((part) => " ".repeat(part.length)).join("\n");
}

function summarizeLines(flags: Uint8Array) {
  let sloc = 0;
  let commentOnlyLines = 0;
  let commentLines = 0;
  const commentBlockRuns: number[] = [];
  let run = 0;
  for (let i = 0; i < flags.length; i += 1) {
    const f = flags[i]!;
    const hasCode = (f & FLAG_CODE) !== 0;
    const hasComment = (f & FLAG_COMMENT) !== 0;
    if (hasCode) sloc += 1;
    if (hasComment) commentLines += 1;
    if (!hasCode && hasComment) {
      commentOnlyLines += 1;
      run += 1;
    } else if (run > 0) {
      commentBlockRuns.push(run);
      run = 0;
    }
  }
  if (run > 0) commentBlockRuns.push(run);
  return { sloc, commentOnlyLines, commentLines, commentBlockRuns };
}

function markRange(
  source: string,
  from: number,
  to: number,
  startLine: number,
  flags: Uint8Array,
  flag: number,
  skipWhitespace: boolean,
): number {
  let line = startLine;
  for (let i = from; i < to; i += 1) {
    const ch = source.charCodeAt(i);
    if (ch === 10) line += 1;
    else if ((!skipWhitespace || (ch !== 32 && ch !== 9 && ch !== 13)) && line < flags.length) {
      flags[line]! |= flag;
    }
  }
  return line;
}

function markCommentLines(startLine: number, endLine: number, flags: Uint8Array): void {
  const limit = Math.min(endLine, flags.length - 1);
  for (let l = startLine; l <= limit; l += 1) flags[l]! |= FLAG_COMMENT;
}

function scanQuoted(source: string, startAfterQuote: number, quoteCode: number, allowMultiline: boolean) {
  let at = startAfterQuote;
  while (at < source.length) {
    const c = source.charCodeAt(at);
    if (c === 92) { at = Math.min(at + 2, source.length); continue; }
    if (c === quoteCode) return { end: at, closed: true };
    if (!allowMultiline && c === 10) return { end: at, closed: false };
    at += 1;
  }
  return { end: at, closed: false };
}

function createScanState(source: string, options: ScanOptions) {
  const rawLines = source.length === 0 ? 0 : countRawLines(source);
  const flags = new Uint8Array(rawLines);
  const comments: CommentSpan[] = [];
  const wantMasked = options.includeMasked === true;
  const wantStripped = options.includeStripped === true;
  const maskedParts: string[] = [];
  const strippedParts: string[] = [];
  let copied = 0;

  const emitCode = (end: number): void => {
    if (end <= copied) return;
    if (wantMasked || wantStripped) {
      const slice = source.slice(copied, end);
      if (wantMasked) maskedParts.push(slice);
      if (wantStripped) strippedParts.push(slice);
    }
    copied = end;
  };
  const emitMaskedOnly = (end: number): void => {
    if (end <= copied) return;
    if (wantMasked || wantStripped) {
      const slice = source.slice(copied, end);
      if (wantMasked) maskedParts.push(blankSpan(slice));
      if (wantStripped) strippedParts.push(slice);
    }
    copied = end;
  };
  const emitBlankBoth = (end: number): void => {
    if (end <= copied) return;
    if (wantMasked || wantStripped) {
      const blanked = blankSpan(source.slice(copied, end));
      if (wantMasked) maskedParts.push(blanked);
      if (wantStripped) strippedParts.push(blanked);
    }
    copied = end;
  };

  const recordComment = (
    kind: CommentSpan["kind"],
    start: number,
    end: number,
    startLine: number,
    endLine: number,
    markFlags: boolean,
  ): void => {
    if (markFlags) markCommentLines(startLine, endLine, flags);
    comments.push({
      kind,
      startLine: startLine + 1,
      endLine: endLine + 1,
      start,
      end,
      text: source.slice(start, end),
    });
    emitBlankBoth(end);
  };

  const consumeQuoted = (at: number, line: number, quote: number, multiline: boolean): { at: number; line: number } => {
    if (line < flags.length) flags[line]! |= FLAG_CODE;
    emitCode(at + 1);
    const bodyStart = at + 1;
    const { end, closed } = scanQuoted(source, bodyStart, quote, multiline);
    const nextLine = markRange(source, bodyStart, end, line, flags, FLAG_CODE, true);
    emitMaskedOnly(end);
    const nextAt = closed ? end + 1 : end;
    if (closed) emitCode(nextAt);
    return { at: nextAt, line: nextLine };
  };

  const finish = (): SourceScanResult => {
    const result: SourceScanResult = { rawLines, ...summarizeLines(flags), comments };
    if (wantMasked) result.masked = maskedParts.join("");
    if (wantStripped) result.stripped = strippedParts.join("");
    return result;
  };

  return { flags, comments, emitCode, emitMaskedOnly, recordComment, consumeQuoted, finish };
}

function skipBackTriviaAt(source: string, pos: number, commentsByEnd: Map<number, number>): number {
  let i = pos;
  for (;;) {
    while (i > 0 && isSpace(source.charCodeAt(i - 1))) i -= 1;
    const start = commentsByEnd.get(i);
    if (start === undefined) return i;
    i = start;
  }
}

function isPropertyDotBeforeAt(source: string, wordStart: number, commentsByEnd: Map<number, number>): boolean {
  const i = skipBackTriviaAt(source, wordStart, commentsByEnd);
  return i > 0 && source.charCodeAt(i - 1) === 46 && (i < 2 || source.charCodeAt(i - 2) !== 46);
}

function wordEndingIn(source: string, end: number): { word: string; start: number } | null {
  let start = end;
  while (start > 0 && isIdentChar(source.charCodeAt(start - 1))) start -= 1;
  return start === end ? null : { word: source.slice(start, end), start };
}

function startsRegexAt(source: string, slash: number, commentsByEnd: Map<number, number>, isTsx: boolean): boolean {
  if (isTsx && source.charCodeAt(slash + 1) === 62) return false;
  const i = skipBackTriviaAt(source, slash, commentsByEnd);
  if (i === 0) return true;
  const prev = source.charCodeAt(i - 1);
  if (prev === 60) return false;
  if (prev === 62) return i >= 2 && source.charCodeAt(i - 2) === 61;
  if (isIdentChar(prev)) {
    const w = wordEndingIn(source, i)!;
    return !isPropertyDotBeforeAt(source, w.start, commentsByEnd) && REGEX_AFTER_WORD.has(w.word);
  }
  if (prev === 41) {
    let depth = 1;
    let j = i - 2;
    let inQuote = 0;
    while (j >= 0 && depth > 0) {
      const c = source.charCodeAt(j);
      if (inQuote !== 0) {
        if (c === inQuote) {
          let slashes = 0;
          for (let k = j - 1; k >= 0 && source.charCodeAt(k) === 92; k -= 1) slashes += 1;
          if ((slashes & 1) === 0) inQuote = 0;
        }
        j -= 1;
        continue;
      }
      if (c === 34 || c === 39 || c === 96) {
        let slashes = 0;
        for (let k = j - 1; k >= 0 && source.charCodeAt(k) === 92; k -= 1) slashes += 1;
        if ((slashes & 1) === 0) inQuote = c;
        j -= 1;
        continue;
      }
      if (c === 41) depth += 1;
      else if (c === 40) depth -= 1;
      j -= 1;
    }
    if (depth !== 0) return false;
    const w = wordEndingIn(source, skipBackTriviaAt(source, j + 1, commentsByEnd));
    if (!w) return false;
    if (w.word === "await") {
      const prior = wordEndingIn(source, skipBackTriviaAt(source, w.start, commentsByEnd));
      return prior !== null && prior.word === "for" && !isPropertyDotBeforeAt(source, prior.start, commentsByEnd);
    }
    return CONDITION_WORD.has(w.word) && !isPropertyDotBeforeAt(source, w.start, commentsByEnd);
  }
  if (prev === 33) {
    const beforeBang = skipBackTriviaAt(source, i - 1, commentsByEnd);
    if (beforeBang === 0) return true;
    const b = source.charCodeAt(beforeBang - 1);
    return !(isIdentChar(b) || b === 93 || b === 41);
  }
  if ((prev === 43 || prev === 45) && i >= 2 && source.charCodeAt(i - 2) === prev) {
    const beforeOp = skipBackTriviaAt(source, i - 2, commentsByEnd);
    if (beforeOp > 0) {
      const b = source.charCodeAt(beforeOp - 1);
      if (isIdentChar(b) || b === 93 || b === 41) return false;
    }
    return true;
  }
  return prev !== 93 && prev !== 125 && prev !== 34 && prev !== 39 && prev !== 96;
}

function regexLengthAt(source: string, start: number): number {
  let inClass = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 13) return 0;
    if (ch === 92) {
      if (i + 1 >= source.length) return 0;
      const next = source.charCodeAt(i + 1);
      if (next === 10 || next === 13) return 0;
      i += 1;
    } else if (ch === 91) {
      inClass = true;
    } else if (ch === 93) {
      inClass = false;
    } else if (ch === 47 && !inClass) {
      let end = i + 1;
      while (end < source.length) {
        const fc = source.charCodeAt(end);
        if ((fc >= 97 && fc <= 122) || (fc >= 65 && fc <= 90)) end += 1;
        else break;
      }
      return end - start;
    }
  }
  return 0;
}

function scanTs(source: string, options: ScanOptions): SourceScanResult {
  const state = createScanState(source, options);
  const { flags } = state;
  const commentsByEnd = new Map<number, number>();
  const templates: number[] = [];
  let at = 0;
  let line = 0;

  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    const end = nl === -1 ? source.length : nl;
    state.recordComment("hashbang", 0, end, 0, 0, false);
    commentsByEnd.set(end, 0);
    at = end;
  }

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
      if (hit[0] === "${") templates.push(0);
      return;
    }
  };

  const boundary = /["'`/{}]/g;
  while (at < source.length) {
    boundary.lastIndex = at;
    const hit = boundary.exec(source);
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

    if (ch === 123 || ch === 125) {
      if (line < flags.length) flags[line]! |= FLAG_CODE;
      state.emitCode(at + 1);
      at += 1;
      if (templates.length > 0) {
        const top = templates.length - 1;
        if (ch === 123) templates[top]! += 1;
        else if (templates[top]! > 0) templates[top]! -= 1;
        else { templates.pop(); scanTemplateTail(); }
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
      const len = startsRegexAt(source, at, commentsByEnd, false) ? regexLengthAt(source, at + 1) : 0;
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

function scanCss(source: string, options: ScanOptions): SourceScanResult {
  const state = createScanState(source, options);
  const { flags } = state;
  let at = 0;
  let line = 0;
  const tokenRe = /\/\*|["']/g;
  while (at < source.length) {
    tokenRe.lastIndex = at;
    const hit = tokenRe.exec(source);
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
    if (hit[0] === "/*") {
      const close = source.indexOf("*/", at + 2);
      const end = close === -1 ? source.length : close + 2;
      const startLine = line;
      line = markRange(source, at, end, line, flags, FLAG_COMMENT, false);
      state.recordComment("block", at, end, startLine, line, true);
      at = end;
    } else {
      ({ at, line } = state.consumeQuoted(at, line, hit[0].charCodeAt(0), false));
    }
  }
  return state.finish();
}

function scanRust(source: string, options: ScanOptions): SourceScanResult {
  const state = createScanState(source, options);
  const { flags } = state;
  let at = 0;
  let line = 0;
  const tokenRe = /\/\/|\/\*|(?:[bc]?r)#*"|"|'/g;
  while (at < source.length) {
    tokenRe.lastIndex = at;
    const hit = tokenRe.exec(source);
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
    const tok = hit[0];
    if (tok === "//") {
      const nl = source.indexOf("\n", at + 2);
      const end = nl === -1 ? source.length : nl;
      state.recordComment("line", at, end, line, line, true);
      at = end;
    } else if (tok === "/*") {
      const start = at;
      const startLine = line;
      let depth = 1;
      at += 2;
      while (at < source.length && depth > 0) {
        const c = source.charCodeAt(at);
        if (c === 10) { line += 1; at += 1; }
        else if (c === 47 && source.charCodeAt(at + 1) === 42) { depth += 1; at += 2; }
        else if (c === 42 && source.charCodeAt(at + 1) === 47) { depth -= 1; at += 2; }
        else at += 1;
      }
      state.recordComment("block", start, at, startLine, line, true);
    } else if (tok.endsWith('"') && tok.length > 1) {
      if (at > 0 && isIdentChar(source.charCodeAt(at - 1))) {
        if (line < flags.length) flags[line]! |= FLAG_CODE;
        state.emitCode(at + 1);
        at += 1;
        continue;
      }
      const hashes = tok.length - tok.indexOf("r") - 2;
      const closer = `"${"#".repeat(hashes)}`;
      const openEnd = at + tok.length;
      if (line < flags.length) flags[line]! |= FLAG_CODE;
      state.emitCode(openEnd);
      const closeIdx = source.indexOf(closer, openEnd);
      if (closeIdx === -1) {
        line = markRange(source, openEnd, source.length, line, flags, FLAG_CODE, true);
        state.emitMaskedOnly(source.length);
        at = source.length;
      } else {
        line = markRange(source, openEnd, closeIdx, line, flags, FLAG_CODE, true);
        state.emitMaskedOnly(closeIdx);
        state.emitCode(closeIdx + closer.length);
        at = closeIdx + closer.length;
      }
    } else if (tok === '"') {
      ({ at, line } = state.consumeQuoted(at, line, 34, true));
    } else {
      if (line < flags.length) flags[line]! |= FLAG_CODE;
      const charMatch = /^'(?:\\(?:[nrt\\'"0]|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,6}\})|[^'\\\n\r])'/.exec(
        source.slice(at, at + 16),
      );
      if (charMatch) {
        state.emitCode(at + 1);
        state.emitMaskedOnly(at + charMatch[0].length - 1);
        state.emitCode(at + charMatch[0].length);
        at += charMatch[0].length;
      } else {
        state.emitCode(at + 1);
        at += 1;
      }
    }
  }
  return state.finish();
}

export function scanSource(source: string, lang: ScanLanguage, options: ScanOptions = {}): SourceScanResult {
  if (lang === "css") return scanCss(source, options);
  if (lang === "rust") return scanRust(source, options);
  if (options.isTsx) {
    return scanTsx(source, options, {
      FLAG_CODE,
      FLAG_COMMENT,
      isIdentChar,
      isSpace,
      markRange,
      startsRegexAt,
      regexLengthAt,
      createScanState,
    });
  }
  return scanTs(source, options);
}
