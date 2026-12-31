/**
 * Lexical rule scanner for `scripts/check-test-quality.ts`.
 *
 * Uses `scripts/lib/ts-lexer.ts` so comments, strings, templates, and regex
 * literals never cause false matches or spoof exemption/rationale comments.
 */
import {
  indexComments,
  matchingClose,
  parseNumericToken,
  splitTopLevelArgs,
  tokenizeSource,
  type CommentIndex,
  type CommentToken,
  type Token,
} from "./ts-lexer";

export const TIMEOUT_THRESHOLD_MS = 15_000;

export const HARD_BAN_RULES = ["focused-test", "test-self-assertion"] as const;
export type HardBanRule = (typeof HARD_BAN_RULES)[number];

export const RATCHET_RULES = [
  "mock-module",
  "unquarantined-skip",
  "unreasoned-timeout",
  "wall-clock-sleep",
  "brittle-assertion",
  "static-markup-render",
] as const;
export type RatchetRule = (typeof RATCHET_RULES)[number];

export type TestQualityRule = HardBanRule | RatchetRule;

export interface Finding {
  rule: TestQualityRule;
  path: string;
  line: number;
  detail: string;
}

const TEST_SOURCE_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const RUNNER_ROOTS = new Set(["test", "it", "describe", "xtest", "xit", "xdescribe"]);
const SKIP_ALIAS_ROOTS = new Set(["xtest", "xit", "xdescribe"]);
const CASE_ROOTS = new Set(["test", "it", "xtest", "xit"]);
const CHAIN_MODIFIERS = new Set(["serial", "concurrent", "failing", "only", "skip", "todo"]);
const CALL_MODIFIERS = new Set(["each", "skipIf", "todoIf", "if", "runIf"]);
const SELF_ASSERT_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual"]);
const SLEEP_EXEMPT_PATH_RE =
  /^tests\/e2e-style\/|(?:^|[/\-_.])(?:e2e|lifecycle|live)(?:[\-_.]|\.test\.)/i;
const QUARANTINE_COMMENT_RE = /\bquarantine\b[^#\r\n]*#\d+/i;
const PLACEHOLDER_ONLY_COMMENT_RE = /^(?:todo|fixme|hack|xxx|note|timeout|sleep|skip)\b[\s:.-]*$/i;

export function isScannedTestPath(path: string): boolean {
  if (!TEST_SOURCE_RE.test(path)) return false;
  if (path.startsWith("tests/fixtures/")) return false;
  return path.startsWith("tests/") || path.startsWith("gui/tests/");
}

export function isSleepExemptPath(path: string): boolean {
  return SLEEP_EXEMPT_PATH_RE.test(path);
}

function isPropertyAccess(tokens: readonly Token[], index: number): boolean {
  const prev = tokens[index - 1];
  return prev !== undefined && prev.kind === "punct" && (prev.value === "." || prev.value === "?.");
}

function isFunctionDeclarationName(tokens: readonly Token[], index: number): boolean {
  const prev = tokens[index - 1];
  if (!prev) return false;
  if (prev.kind === "ident" && prev.value === "function") return true;
  if (prev.kind === "punct" && prev.value === "*") {
    const beforeStar = tokens[index - 2];
    return beforeStar?.kind === "ident" && beforeStar.value === "function";
  }
  return false;
}

function skipTypeArguments(tokens: readonly Token[], index: number): number {
  if (tokens[index]?.kind !== "punct" || tokens[index]!.value !== "<") return index;
  let depth = 0;
  for (let i = index; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct" && tok.value === "<") depth += 1;
    else if (tok.kind === "punct" && tok.value === ">") {
      depth -= 1;
      if (depth === 0) return i + 1;
    } else if (tok.kind === "punct" && (tok.value === ";" || tok.value === "{")) {
      return index;
    }
  }
  return index;
}

function hasMeaningfulComment(comments: readonly CommentToken[]): boolean {
  for (const comment of comments) {
    const cleaned = comment.text
      .replace(/^\s*\*+/gm, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || PLACEHOLDER_ONLY_COMMENT_RE.test(cleaned)) continue;
    const words = cleaned.match(/[A-Za-z0-9]{2,}/g) ?? [];
    if (words.length >= 2) return true;
  }
  return false;
}

function hasQuarantineComment(comments: readonly CommentToken[]): boolean {
  return comments.some((comment) => QUARANTINE_COMMENT_RE.test(comment.text));
}

/** Evaluates a simple constant numeric expression (`30000`, `30_000`, `+20000`, `30 * 1000`). */
function evalNumericExpression(tokens: readonly Token[], start: number, end: number): number | null {
  let lo = start;
  let hi = end;
  while (
    lo + 1 < hi &&
    tokens[lo]?.kind === "punct" &&
    tokens[lo]!.value === "(" &&
    matchingClose(tokens, lo) === hi - 1
  ) {
    lo += 1;
    hi -= 1;
  }
  if (lo >= hi) return null;
  if (tokens[lo]?.kind === "punct" && tokens[lo]!.value === "+") lo += 1;
  if (lo + 1 === hi) return parseNumericToken(tokens[lo]!);
  let product = 1;
  let expectNumber = true;
  for (let i = lo; i < hi; i += 1) {
    const tok = tokens[i]!;
    if (expectNumber) {
      const value = parseNumericToken(tok);
      if (value === null) return null;
      product *= value;
      expectNumber = false;
    } else {
      if (tok.kind !== "punct" || tok.value !== "*") return null;
      expectNumber = true;
    }
  }
  return expectNumber ? null : product;
}

/** Extracts numeric timeout value from a test arg (number or `{ timeout: number }`). */
function extractTimeoutMs(
  tokens: readonly Token[],
  argStart: number,
  argEnd: number,
): { ms: number; startToken: Token; endToken: Token } | null {
  const direct = evalNumericExpression(tokens, argStart, argEnd);
  if (direct !== null) {
    return { ms: direct, startToken: tokens[argStart]!, endToken: tokens[argEnd - 1]! };
  }
  if (
    tokens[argStart]?.kind === "punct" &&
    tokens[argStart]!.value === "{" &&
    matchingClose(tokens, argStart) === argEnd - 1
  ) {
    const entries = splitTopLevelArgs(tokens, argStart, argEnd - 1);
    for (const entry of entries) {
      const key = tokens[entry.start];
      const colon = tokens[entry.start + 1];
      if (
        key &&
        ((key.kind === "ident" && key.value === "timeout") ||
          (key.kind === "string" && (key.value === '"timeout"' || key.value === "'timeout'"))) &&
        colon?.kind === "punct" &&
        colon.value === ":"
      ) {
        const value = evalNumericExpression(tokens, entry.start + 2, entry.end);
        if (value !== null) {
          return { ms: value, startToken: key, endToken: tokens[entry.end - 1]! };
        }
      }
    }
  }
  return null;
}

function stripOuterParens(tokens: readonly Token[], start: number, end: number): { start: number; end: number } {
  let lo = start;
  let hi = end;
  while (
    lo + 1 < hi &&
    tokens[lo]?.kind === "punct" &&
    tokens[lo]!.value === "(" &&
    matchingClose(tokens, lo) === hi - 1
  ) {
    lo += 1;
    hi -= 1;
  }
  return { start: lo, end: hi };
}

/**
 * Returns true for pure value expressions (no function calls, `new`, `await`, or `++`/`--`).
 * Determinism checks like `expect(hash(x)).toBe(hash(x))` are not trivial self-assertions.
 */
function isTrivialExpression(tokens: readonly Token[], start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "ident" && (tok.value === "new" || tok.value === "await")) return false;
    if (tok.kind === "punct" && (tok.value === "++" || tok.value === "--")) return false;
    if (tok.kind === "punct" && tok.value === "(" && i > start) {
      const prev = tokens[i - 1]!;
      if (
        prev.kind === "ident" ||
        prev.kind === "template" ||
        (prev.kind === "punct" && (prev.value === ")" || prev.value === "]" || prev.value === ">"))
      ) {
        return false;
      }
    }
  }
  return true;
}

function sameTokenSequence(
  tokens: readonly Token[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  const a = stripOuterParens(tokens, aStart, aEnd);
  const b = stripOuterParens(tokens, bStart, bEnd);
  const len = a.end - a.start;
  if (len <= 0 || len !== b.end - b.start) return false;
  if (!isTrivialExpression(tokens, a.start, a.end)) return false;
  for (let offset = 0; offset < len; offset += 1) {
    const left = tokens[a.start + offset]!;
    const right = tokens[b.start + offset]!;
    if (left.kind !== right.kind || left.value !== right.value) return false;
  }
  return true;
}

function formatSlice(tokens: readonly Token[], start: number, end: number): string {
  return tokens
    .slice(start, end)
    .map((t) => t.value)
    .join(" ")
    .slice(0, 60);
}

/** Skips a tagged template literal starting at `index` (including `${...}` interpolations). */
function skipTemplateLiteral(tokens: readonly Token[], index: number): number {
  const first = tokens[index];
  if (!first || first.kind !== "template") return index;
  if (first.value.endsWith("`")) return index + 1;
  let i = index + 1;
  let depth = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === "{") depth += 1;
      else if (tok.value === "}" && depth > 0) depth -= 1;
    } else if (tok.kind === "template" && depth === 0) {
      if (tok.value.endsWith("`")) return i + 1;
    }
    i += 1;
  }
  return tokens.length;
}

function isIdent(token: Token | undefined, value?: string): boolean {
  return token !== undefined && token.kind === "ident" && (value === undefined || token.value === value);
}

function isPunct(token: Token | undefined, value: string): boolean {
  return token !== undefined && token.kind === "punct" && token.value === value;
}

const GLOBAL_OBJECT_ROOTS = new Set(["globalThis", "global"]);
const TIMER_GLOBAL_ROOTS = new Set(["globalThis", "window", "global"]);

interface RunnerChain {
  cursor: number;
  hasOnly: boolean;
  directSkipOrTodo: Token | null;
  lastModifierName: string;
}

function walkRunnerChain(tokens: readonly Token[], rootIndex: number): RunnerChain | null {
  const rootToken = tokens[rootIndex]!;
  let cursor = rootIndex + 1;
  let hasOnly = false;
  let directSkipOrTodo: Token | null = SKIP_ALIAS_ROOTS.has(rootToken.value) ? rootToken : null;
  let lastModifierName = "";

  // Walk runner modifier chains (skipIf, each, serial, only, skip, deferred).
  while (cursor < tokens.length && isPunct(tokens[cursor], ".")) {
    const prop = tokens[cursor + 1];
    if (!isIdent(prop)) break;
    lastModifierName = prop!.value;
    if (prop!.value === "only") hasOnly = true;
    if (prop!.value === "skip" || prop!.value === "todo") directSkipOrTodo = prop!;
    cursor = skipTypeArguments(tokens, cursor + 2);
    if (CALL_MODIFIERS.has(prop!.value)) {
      if (isPunct(tokens[cursor], "(")) {
        const close = matchingClose(tokens, cursor);
        if (close >= tokens.length) return null;
        cursor = close + 1;
        continue;
      }
      if (prop!.value === "each" && tokens[cursor]?.kind === "template") {
        cursor = skipTemplateLiteral(tokens, cursor);
        continue;
      }
    }
    if (!CHAIN_MODIFIERS.has(prop!.value)) return null;
  }

  return { cursor, hasOnly, directSkipOrTodo, lastModifierName };
}

function checkDirectSkipOrTodo(
  path: string,
  tokens: readonly Token[],
  rootToken: Token,
  directSkipOrTodo: Token,
  args: ReadonlyArray<{ start: number; end: number }>,
  closeParen: number,
  getComments: () => CommentIndex,
  findings: Finding[],
): void {
  const comments = getComments();
  // Scope withinSpan to the call header so an inner quarantine comment never exempts an outer group skip.
  const headerEndOffset = args.length >= 2 ? tokens[args[1]!.start]!.start : tokens[closeParen]!.end;
  const attached = [
    ...comments.attachedToLine(rootToken.line),
    ...comments.attachedToLine(directSkipOrTodo.line),
    ...comments.withinSpan(rootToken.start, headerEndOffset),
  ];
  if (hasQuarantineComment(attached)) return;
  const label =
    directSkipOrTodo === rootToken
      ? `${rootToken.value}(`
      : `${rootToken.value}.${directSkipOrTodo.value}(`;
  findings.push({ rule: "unquarantined-skip", path, line: directSkipOrTodo.line, detail: label });
}

function checkRunnerTimeout(
  path: string,
  tokens: readonly Token[],
  rootToken: Token,
  args: ReadonlyArray<{ start: number; end: number }>,
  getComments: () => CommentIndex,
  findings: Finding[],
): void {
  if (!CASE_ROOTS.has(rootToken.value) || args.length < 3) return;
  const thirdTimeout = extractTimeoutMs(tokens, args[2]!.start, args[2]!.end);
  const timeout = thirdTimeout ?? extractTimeoutMs(tokens, args[1]!.start, args[1]!.end);
  if (timeout === null || timeout.ms <= TIMEOUT_THRESHOLD_MS) return;

  const prevArg = thirdTimeout !== null ? args[1]! : args[0]!;
  const prevArgEndOffset = tokens[prevArg.end - 1]?.end ?? rootToken.start;
  const comments = getComments();
  const rationaleComments = [
    ...comments.attachedToLine(timeout.startToken.line),
    ...comments.attachedToLine(timeout.endToken.line),
    ...comments.attachedToLine(rootToken.line),
    ...comments.withinSpan(prevArgEndOffset, timeout.endToken.end),
  ];
  if (!hasMeaningfulComment(rationaleComments)) {
    findings.push({
      rule: "unreasoned-timeout",
      path,
      line: timeout.startToken.line,
      detail: `${rootToken.value}(..., ${timeout.ms})`,
    });
  }
}

function scanRunnerCall(
  path: string,
  tokens: readonly Token[],
  rootIndex: number,
  getComments: () => CommentIndex,
  findings: Finding[],
): void {
  const rootToken = tokens[rootIndex]!;
  const chain = walkRunnerChain(tokens, rootIndex);
  if (!chain || !isPunct(tokens[chain.cursor], "(")) return;

  const closeParen = matchingClose(tokens, chain.cursor);
  if (closeParen >= tokens.length) return;
  const args = splitTopLevelArgs(tokens, chain.cursor, closeParen);

  if (chain.hasOnly) {
    findings.push({
      rule: "focused-test",
      path,
      line: rootToken.line,
      detail: `${rootToken.value}.${chain.lastModifierName || "only"}(`,
    });
  }
  if (chain.directSkipOrTodo) {
    checkDirectSkipOrTodo(path, tokens, rootToken, chain.directSkipOrTodo, args, closeParen, getComments, findings);
  }
  checkRunnerTimeout(path, tokens, rootToken, args, getComments, findings);
}

function isMockModuleCall(tokens: readonly Token[], i: number): boolean {
  return (
    tokens[i]!.value === "mock" &&
    !isPropertyAccess(tokens, i) &&
    isPunct(tokens[i + 1], ".") &&
    isIdent(tokens[i + 2], "module") &&
    isPunct(tokens[i + 3], "(")
  );
}

function checkSelfAssertion(path: string, tokens: readonly Token[], i: number, findings: Finding[]): void {
  const expectClose = matchingClose(tokens, i + 1);
  if (expectClose >= tokens.length) return;
  const matcher = tokens[expectClose + 2];
  if (
    !isPunct(tokens[expectClose + 1], ".") ||
    !isIdent(matcher) ||
    !SELF_ASSERT_MATCHERS.has(matcher!.value) ||
    !isPunct(tokens[expectClose + 3], "(")
  ) {
    return;
  }
  const matcherClose = matchingClose(tokens, expectClose + 3);
  if (matcherClose >= tokens.length) return;
  const lhsArgs = splitTopLevelArgs(tokens, i + 1, expectClose);
  const rhsArgs = splitTopLevelArgs(tokens, expectClose + 3, matcherClose);
  if (
    lhsArgs.length >= 1 &&
    rhsArgs.length === 1 &&
    sameTokenSequence(tokens, lhsArgs[0]!.start, lhsArgs[0]!.end, rhsArgs[0]!.start, rhsArgs[0]!.end)
  ) {
    findings.push({
      rule: "test-self-assertion",
      path,
      line: tokens[i]!.line,
      detail: `expect(${formatSlice(tokens, lhsArgs[0]!.start, lhsArgs[0]!.end)}).${matcher!.value}(...)`,
    });
  }
}

function hasAllowedGlobalReceiver(tokens: readonly Token[], i: number, roots: ReadonlySet<string>): boolean {
  if (!isPropertyAccess(tokens, i)) return true;
  const receiver = tokens[i - 2];
  return receiver !== undefined && receiver.kind === "ident" && roots.has(receiver.value);
}

function checkWallClockSleep(path: string, tokens: readonly Token[], i: number, findings: Finding[]): boolean {
  const tok = tokens[i]!;
  if (
    tok.value === "Bun" &&
    hasAllowedGlobalReceiver(tokens, i, GLOBAL_OBJECT_ROOTS) &&
    isPunct(tokens[i + 1], ".") &&
    isIdent(tokens[i + 2]) &&
    (tokens[i + 2]!.value === "sleep" || tokens[i + 2]!.value === "sleepSync") &&
    isPunct(tokens[i + 3], "(")
  ) {
    const close = matchingClose(tokens, i + 3);
    const args = splitTopLevelArgs(tokens, i + 3, close);
    const firstMs = args.length >= 1 ? evalNumericExpression(tokens, args[0]!.start, args[0]!.end) : null;
    if (firstMs !== 0) {
      findings.push({ rule: "wall-clock-sleep", path, line: tok.line, detail: `Bun.${tokens[i + 2]!.value}(` });
    }
    return true;
  }

  if (
    tok.value === "setTimeout" &&
    !isFunctionDeclarationName(tokens, i) &&
    isPunct(tokens[i + 1], "(") &&
    hasAllowedGlobalReceiver(tokens, i, TIMER_GLOBAL_ROOTS)
  ) {
    const close = matchingClose(tokens, i + 1);
    const args = splitTopLevelArgs(tokens, i + 1, close);
    if (args.length >= 2 && evalNumericExpression(tokens, args[1]!.start, args[1]!.end) !== 0) {
      findings.push({ rule: "wall-clock-sleep", path, line: tok.line, detail: "setTimeout(" });
    }
    return true;
  }
  return false;
}

function checkBrittleAssertion(path: string, tokens: readonly Token[], i: number, findings: Finding[]): boolean {
  if (!isPropertyAccess(tokens, i) || !isPunct(tokens[i + 1], "(")) return false;
  const tok = tokens[i]!;
  if (tok.value === "toHaveClass" || tok.value === "toHaveStyle") {
    findings.push({ rule: "brittle-assertion", path, line: tok.line, detail: `.${tok.value}(` });
    return true;
  }
  if (tok.value !== "toHaveBeenCalled") return false;
  const isNegated = isIdent(tokens[i - 2], "not") && isPropertyAccess(tokens, i - 2);
  if (!isNegated) {
    findings.push({ rule: "brittle-assertion", path, line: tok.line, detail: ".toHaveBeenCalled(" });
  }
  return true;
}

/** Scans one test file and returns all quality findings with 1-indexed line numbers. */
export function scanTestSource(path: string, source: string): Finding[] {
  const lex = tokenizeSource(source, { jsx: path.endsWith(".tsx") || path.endsWith(".jsx") });
  const { tokens } = lex;
  let cachedComments: CommentIndex | null = null;
  const getComments = (): CommentIndex => (cachedComments ??= indexComments(lex));
  const findings: Finding[] = [];
  const sleepExempt = isSleepExemptPath(path);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "ident") continue;

    // 1. Runner calls (focus, skip/defer, and unreasoned timeouts).
    if (RUNNER_ROOTS.has(tok.value) && !isPropertyAccess(tokens, i) && !isFunctionDeclarationName(tokens, i)) {
      scanRunnerCall(path, tokens, i, getComments, findings);
      continue;
    }
    if (isMockModuleCall(tokens, i)) {
      findings.push({ rule: "mock-module", path, line: tok.line, detail: "mock.module(" });
      continue;
    }
    if (tok.value === "expect" && !isPropertyAccess(tokens, i) && !isFunctionDeclarationName(tokens, i) && isPunct(tokens[i + 1], "(")) {
      checkSelfAssertion(path, tokens, i, findings);
      continue;
    }
    if (!sleepExempt && checkWallClockSleep(path, tokens, i, findings)) continue;
    if (checkBrittleAssertion(path, tokens, i, findings)) continue;
    if (
      (tok.value === "renderToStaticMarkup" || tok.value === "renderToString") &&
      !isFunctionDeclarationName(tokens, i) &&
      isPunct(tokens[i + 1], "(")
    ) {
      findings.push({ rule: "static-markup-render", path, line: tok.line, detail: `${tok.value}(` });
    }
  }

  return findings;
}
