/**
 * Fast, zero-dependency TypeScript / TSX / JavaScript lexical scanner producing
 * code tokens and real lexical comment tokens in one state machine.
 */

export type TokenKind = "ident" | "number" | "string" | "template" | "regex" | "punct";

export interface Token {
  kind: TokenKind;
  value: string;
  start: number;
  end: number;
  line: number;
  endLine: number;
}

export interface CommentToken {
  kind: "line" | "block";
  text: string;
  start: number;
  end: number;
  line: number;
  endLine: number;
}

export interface LexResult {
  tokens: Token[];
  comments: CommentToken[];
}

export interface LexOptions {
  /** Enables JSX-aware lexing (`</` never starts a regex; in-word apostrophes stay text). */
  jsx?: boolean;
}

const REGEX_AFTER_WORD = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "delete",
  "void",
  "throw",
  "new",
  "else",
  "do",
  "await",
  "yield",
  "instanceof",
  "default",
]);

const CONDITION_WORD = new Set(["if", "while", "for", "with"]);

const THREE_CHAR_PUNCT = new Set(["...", "===", "!==", ">>>", "<<=", ">>=", "&&=", "||=", "??=", "**="]);
const TWO_CHAR_PUNCT = new Set([
  "=>",
  "?.",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "??",
  "++",
  "--",
  "**",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "<<",
  ">>",
]);

const isIdentStart = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 36 || // $
    code >= 128
  );
};

const isIdentPart = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
};

const isHexOrUnderscore = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102) ||
    code === 95
  );
};

const isDigitOrUnderscore = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || code === 95;
};

const isAsciiAlpha = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
};

const isDigit = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
};

interface LexerState {
  source: string;
  len: number;
  jsx: boolean;
  tokens: Token[];
  comments: CommentToken[];
  at: number;
  line: number;
  afterValue: boolean;
  prevIdent: string;
  prevPrevIdent: string;
  afterDot: boolean;
  lastIdentWasProp: boolean;
  prevWasLessThan: boolean;
  prevWasGreaterThan: boolean;
  conditions: boolean[];
  templateBraceDepths: number[];
}

const RADIX_PREFIXES = new Set(["x", "X", "b", "B", "o", "O"]);
const HORIZONTAL_WS = new Set([" ", "\t", "\r", "\f", "\v"]);

function resetAfterLiteral(st: LexerState): void {
  st.afterValue = true;
  st.prevIdent = "";
  st.afterDot = false;
  st.prevWasLessThan = false;
  st.prevWasGreaterThan = false;
}

function advanceEscape(st: LexerState): void {
  const { source, len } = st;
  if (st.at + 1 < len && source[st.at + 1] === "\r" && source[st.at + 2] === "\n") {
    st.line += 1;
    st.at += 3;
    return;
  }
  if (st.at + 1 < len && source[st.at + 1] === "\n") st.line += 1;
  st.at = Math.min(len, st.at + 2);
}

function scanRegexEnd(source: string, slashPos: number): number {
  const len = source.length;
  let i = slashPos + 1;
  let inClass = false;
  while (i < len) {
    const ch = source[i]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      if (i + 1 >= len || source[i + 1] === "\n" || source[i + 1] === "\r") return -1;
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i += 1;
      while (i < len && isAsciiAlpha(source[i]!)) i += 1;
      return i;
    }
    i += 1;
  }
  return -1;
}

function scanTemplateChunk(st: LexerState, startPos: number, startLine: number): void {
  const { source, len } = st;
  while (st.at < len) {
    const ch = source[st.at]!;
    if (ch === "\\") {
      advanceEscape(st);
      continue;
    }
    if (ch === "\n") {
      st.line += 1;
      st.at += 1;
      continue;
    }
    if (ch === "`") {
      st.at += 1;
      st.tokens.push({ kind: "template", value: source.slice(startPos, st.at), start: startPos, end: st.at, line: startLine, endLine: st.line });
      resetAfterLiteral(st);
      return;
    }
    if (ch === "$" && source[st.at + 1] === "{") {
      st.at += 2;
      st.tokens.push({ kind: "template", value: source.slice(startPos, st.at), start: startPos, end: st.at, line: startLine, endLine: st.line });
      st.templateBraceDepths.push(0);
      resetAfterLiteral(st);
      st.afterValue = false;
      return;
    }
    st.at += 1;
  }
  st.tokens.push({ kind: "template", value: source.slice(startPos, st.at), start: startPos, end: st.at, line: startLine, endLine: st.line });
  st.afterValue = true;
}

function scanSlash(st: LexerState): boolean {
  const { source, len } = st;
  const next = source[st.at + 1];
  if (next === "/") {
    const start = st.at;
    const startLine = st.line;
    st.at += 2;
    while (st.at < len && source[st.at] !== "\n") st.at += 1;
    st.comments.push({ kind: "line", text: source.slice(start + 2, st.at), start, end: st.at, line: startLine, endLine: startLine });
    return true;
  }
  if (next === "*") {
    const start = st.at;
    const startLine = st.line;
    st.at += 2;
    while (st.at < len && !(source[st.at] === "*" && source[st.at + 1] === "/")) {
      if (source[st.at] === "\n") st.line += 1;
      st.at += 1;
    }
    const bodyEnd = st.at;
    if (st.at < len) st.at += 2;
    st.comments.push({ kind: "block", text: source.slice(start + 2, bodyEnd), start, end: st.at, line: startLine, endLine: st.line });
    return true;
  }
  if (!st.afterValue && !(st.jsx && (st.prevWasLessThan || st.prevWasGreaterThan || next === ">"))) {
    const regexEnd = scanRegexEnd(source, st.at);
    if (regexEnd !== -1) {
      st.tokens.push({ kind: "regex", value: source.slice(st.at, regexEnd), start: st.at, end: regexEnd, line: st.line, endLine: st.line });
      st.at = regexEnd;
      resetAfterLiteral(st);
      return true;
    }
  }
  return false;
}

function scanStringLiteral(st: LexerState, quote: string): void {
  const { source, len } = st;
  if (st.jsx && quote === "'" && st.at > 0 && isIdentPart(source[st.at - 1]!)) {
    st.tokens.push({ kind: "punct", value: "'", start: st.at, end: st.at + 1, line: st.line, endLine: st.line });
    st.at += 1;
    st.prevWasLessThan = false;
    st.prevWasGreaterThan = false;
    return;
  }
  const start = st.at;
  const startLine = st.line;
  st.at += 1;
  while (st.at < len) {
    const cur = source[st.at]!;
    if (cur === "\\") {
      advanceEscape(st);
      continue;
    }
    if (cur === quote) {
      st.at += 1;
      break;
    }
    if (cur === "\n") break;
    st.at += 1;
  }
  st.tokens.push({ kind: "string", value: source.slice(start, st.at), start, end: st.at, line: startLine, endLine: st.line });
  resetAfterLiteral(st);
}

function scanNumberLiteral(st: LexerState, ch: string): void {
  const { source, len } = st;
  const start = st.at;
  if (ch === "0" && RADIX_PREFIXES.has(source[st.at + 1] ?? "")) {
    st.at += 2;
    while (st.at < len && isHexOrUnderscore(source[st.at]!)) st.at += 1;
  } else {
    while (st.at < len && isDigitOrUnderscore(source[st.at]!)) st.at += 1;
    if (source[st.at] === "." && source[st.at + 1] !== ".") {
      st.at += 1;
      while (st.at < len && isDigitOrUnderscore(source[st.at]!)) st.at += 1;
    }
    if (source[st.at] === "e" || source[st.at] === "E") {
      const expStart = st.at;
      st.at += 1;
      if (source[st.at] === "+" || source[st.at] === "-") st.at += 1;
      if (st.at < len && isDigit(source[st.at]!)) {
        while (st.at < len && isDigitOrUnderscore(source[st.at]!)) st.at += 1;
      } else {
        st.at = expStart;
      }
    }
  }
  if (source[st.at] === "n") st.at += 1;
  st.tokens.push({ kind: "number", value: source.slice(start, st.at), start, end: st.at, line: st.line, endLine: st.line });
  resetAfterLiteral(st);
}

function scanIdentifier(st: LexerState): void {
  const { source, len } = st;
  const start = st.at;
  st.at += 1;
  while (st.at < len && isIdentPart(source[st.at]!)) st.at += 1;
  const value = source.slice(start, st.at);
  st.tokens.push({ kind: "ident", value, start, end: st.at, line: st.line, endLine: st.line });
  st.prevPrevIdent = st.prevIdent;
  st.prevIdent = value;
  st.lastIdentWasProp = st.afterDot;
  st.afterDot = false;
  st.afterValue = st.lastIdentWasProp || !REGEX_AFTER_WORD.has(value);
  if (value === "await" && st.prevPrevIdent === "for") st.prevIdent = "for";
  st.prevWasLessThan = false;
  st.prevWasGreaterThan = false;
}

function scanTemplateBrace(st: LexerState, ch: string): boolean {
  const depths = st.templateBraceDepths;
  if (depths.length === 0) return false;
  const top = depths.length - 1;
  if (ch === "{") {
    depths[top]! += 1;
    return false;
  }
  if (ch !== "}") return false;
  if (depths[top]! > 0) {
    depths[top]! -= 1;
    return false;
  }
  depths.pop();
  const start = st.at;
  const startLine = st.line;
  st.at += 1;
  scanTemplateChunk(st, start, startLine);
  return true;
}

function scanPunctuator(st: LexerState, ch: string): void {
  const { source } = st;
  const three = source.slice(st.at, st.at + 3);
  const two = source.slice(st.at, st.at + 2);
  let punct = ch;
  if (THREE_CHAR_PUNCT.has(three)) punct = three;
  else if (TWO_CHAR_PUNCT.has(two)) punct = two;

  st.tokens.push({ kind: "punct", value: punct, start: st.at, end: st.at + punct.length, line: st.line, endLine: st.line });
  st.at += punct.length;

  const prevAfterValue = st.afterValue;
  if (punct === "(") {
    st.conditions.push(!st.lastIdentWasProp && CONDITION_WORD.has(st.prevIdent));
  }
  if (punct === ")") {
    st.afterValue = !(st.conditions.pop() ?? false);
  } else {
    st.afterValue = punct === "]" || punct === "++" || punct === "--" || (punct === "!" && prevAfterValue);
  }
  st.afterDot = punct === "." || punct === "?.";
  st.prevWasLessThan = punct === "<";
  st.prevWasGreaterThan = punct === ">";
  st.prevIdent = "";
  st.lastIdentWasProp = false;
}

/** Lexes TypeScript / TSX / JavaScript source into tokens and real comment tokens. */
export function tokenizeSource(source: string, options: LexOptions = {}): LexResult {
  const st: LexerState = {
    source,
    len: source.length,
    jsx: options.jsx === true,
    tokens: [],
    comments: [],
    at: 0,
    line: 1,
    afterValue: false,
    prevIdent: "",
    prevPrevIdent: "",
    afterDot: false,
    lastIdentWasProp: false,
    prevWasLessThan: false,
    prevWasGreaterThan: false,
    conditions: [],
    templateBraceDepths: [],
  };

  if (source.startsWith("#!")) {
    while (st.at < st.len && source[st.at] !== "\n") st.at += 1;
  }

  while (st.at < st.len) {
    const ch = source[st.at]!;
    if (HORIZONTAL_WS.has(ch)) {
      st.at += 1;
    } else if (ch === "\n") {
      st.line += 1;
      st.at += 1;
    } else if (ch === "/" && scanSlash(st)) {
      continue;
    } else if (ch === '"' || ch === "'") {
      scanStringLiteral(st, ch);
    } else if (ch === "`") {
      const start = st.at;
      const startLine = st.line;
      st.at += 1;
      scanTemplateChunk(st, start, startLine);
    } else if (isDigit(ch) || (ch === "." && st.at + 1 < st.len && isDigit(source[st.at + 1]!))) {
      scanNumberLiteral(st, ch);
    } else if (isIdentStart(ch)) {
      scanIdentifier(st);
    } else if (!scanTemplateBrace(st, ch)) {
      scanPunctuator(st, ch);
    }
  }

  return { tokens: st.tokens, comments: st.comments };
}

/** Returns the index of the matching closing bracket for `(`, `[`, or `{` at `openIndex`. */
export function matchingClose(tokens: readonly Token[], openIndex: number): number {
  const open = tokens[openIndex]?.value;
  const close = open === "(" ? ")" : open === "[" ? "]" : open === "{" ? "}" : null;
  if (!close) return openIndex;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "punct") continue;
    if (token.value === open) depth += 1;
    else if (token.value === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length;
}

/** Splits comma-separated top-level items between `openIndex` and `closeIndex` (exclusive). */
export function splitTopLevelArgs(
  tokens: readonly Token[],
  openIndex: number,
  closeIndex: number,
): Array<{ start: number; end: number }> {
  const items: Array<{ start: number; end: number }> = [];
  let depth = 0;
  let start = openIndex + 1;
  for (let i = openIndex + 1; i < closeIndex; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "punct") {
      if (token.value === "(" || token.value === "[" || token.value === "{") {
        depth += 1;
      } else if (token.value === ")" || token.value === "]" || token.value === "}") {
        depth -= 1;
      } else if (token.value === "," && depth === 0) {
        if (i > start) items.push({ start, end: i });
        start = i + 1;
      }
    }
  }
  if (closeIndex > start) items.push({ start, end: closeIndex });
  return items;
}

/** Unquotes a JS/TS single-, double-, or plain backtick string token. */
export function unquoteToken(token: Token): string | null {
  if (token.kind === "string") {
    const quote = token.value[0];
    if (token.value.length < 2 || token.value[token.value.length - 1] !== quote) return null;
    return token.value.slice(1, -1);
  }
  if (token.kind === "template" && token.value.startsWith("`") && token.value.endsWith("`")) {
    return token.value.slice(1, -1);
  }
  return null;
}

/** Parses a numeric literal token (supporting `_` separators, hex, scientific notation). */
export function parseNumericToken(token: Token): number | null {
  if (token.kind !== "number") return null;
  const cleaned = token.value.replace(/_/g, "").replace(/n$/, "");
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

/**
 * Indexes real lexical comments so callers can look up comments attached to a
 * token line or offset span without ever matching comment-like text inside
 * string, template, or regex literals.
 */
export interface CommentIndex {
  /** Real lexical comments on `line` or immediately preceding contiguous comment lines. */
  attachedToLine(line: number): CommentToken[];
  /** Real lexical comments strictly inside `[startOffset, endOffset]`. */
  withinSpan(startOffset: number, endOffset: number): CommentToken[];
}

export function indexComments(lex: LexResult): CommentIndex {
  const codeLines = new Set<number>();
  for (const token of lex.tokens) {
    for (let l = token.line; l <= token.endLine; l += 1) codeLines.add(l);
  }
  const byLine = new Map<number, CommentToken[]>();
  const byEndLine = new Map<number, CommentToken[]>();
  for (const comment of lex.comments) {
    for (let l = comment.line; l <= comment.endLine; l += 1) {
      const list = byLine.get(l);
      if (list) list.push(comment);
      else byLine.set(l, [comment]);
    }
    const endList = byEndLine.get(comment.endLine);
    if (endList) endList.push(comment);
    else byEndLine.set(comment.endLine, [comment]);
  }

  return {
    attachedToLine(targetLine: number): CommentToken[] {
      const found: CommentToken[] = [];
      const seen = new Set<CommentToken>();
      for (const c of byLine.get(targetLine) ?? []) {
        if (!seen.has(c)) {
          seen.add(c);
          found.push(c);
        }
      }
      // Walk contiguous comment-only lines immediately above targetLine.
      let cursor = targetLine - 1;
      while (cursor >= 1) {
        if (codeLines.has(cursor)) break;
        const onLine = byEndLine.get(cursor);
        if (!onLine || onLine.length === 0) break;
        let earliest = cursor;
        for (const c of onLine) {
          if (!seen.has(c)) {
            seen.add(c);
            found.push(c);
          }
          if (c.line < earliest) earliest = c.line;
        }
        cursor = earliest - 1;
      }
      return found;
    },
    withinSpan(startOffset: number, endOffset: number): CommentToken[] {
      const found: CommentToken[] = [];
      for (const c of lex.comments) {
        if (c.start >= startOffset && c.end <= endOffset) found.push(c);
        else if (c.start > endOffset) break;
      }
      return found;
    },
  };
}
