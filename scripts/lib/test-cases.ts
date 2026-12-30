/**
 * Lists the test cases a set of test files declares, without running them.
 *
 * A case is identified by its `describe > test` path. Its count is the number of times it is declared,
 * multiplied by the rows of an enclosing `each` table or loop when those rows are written in the same
 * file. A title built at run time is recorded as its source text, such as `\`rejects ${name}\``.
 *
 * Cases inside a named function count once per use of that function, so a suite that a helper exports
 * belongs to the test files that call it. `skip` and `todo` cases do not run anywhere and are not
 * counted. Conditional ones (`skipIf`, `if`, or `const posixTest = isWindows ? test.skip : test`) run
 * on some host and are.
 */
import { posix } from "node:path";
import { bracketItems, closingBracket, maskSource, openingBracket } from "./source-mask";

export type Cases = Map<string, number>;
/** Joins the titles of a case and the groups around it, outermost first. */
export const PATH_SEPARATOR = " > ";
export interface TestSource { path: string; source: string }

/** What a name stands for when it is called. `title` is the argument that holds the case title. */
interface Caller { kind: "case" | "group"; title: number; factory: boolean; never: boolean }
type Callers = Map<string, Caller>;
interface Span { start: number; end: number }
interface Call extends Span { caller: Caller; args: Span[]; never: boolean; table: Span | null }
interface NamedFunction extends Span { name: string; body: number; parameters: string[]; declared: boolean }
/** What a module gives its importers, and the cases it declares outside any named function. */
interface Module { callers: Callers; suites: Map<string, Cases>; own: Cases }

const RUNNER: Callers = new Map([
  ["test", { kind: "case", title: 0, factory: false, never: false }],
  ["it", { kind: "case", title: 0, factory: false, never: false }],
  ["describe", { kind: "group", title: 0, factory: false, never: false }],
]);
const NEVER = new Set(["skip", "todo"]);
/** Modifiers that take arguments, and the literal argument that turns the case off everywhere. */
const OFF_WHEN: Record<string, string | null> = { skipIf: "true", todoIf: "true", if: "false", runIf: "false", each: null };

const escaped = (name: string): string => name.replace(/\$/g, "\\$");
const oneOf = (names: Iterable<string>): string => [...names].map(escaped).join("|");
const add = (cases: Cases, title: string, count: number): void => { if (count > 0) cases.set(title, (cases.get(title) ?? 0) + count); };
const inside = (inner: Span, outer: Span): boolean => inner.start >= outer.start && inner.end <= outer.end;

function skipSpace(code: string, at: number): number {
  while (at < code.length && /\s/.test(code[at]!)) at += 1;
  return at;
}

/** Skips `<A, B>` between `each` and its table. */
function skipTypeArguments(code: string, at: number): number {
  if (code[at] !== "<") return at;
  let depth = 0;
  for (let i = at; i < code.length; i += 1) {
    if (code[i] === "<") depth += 1;
    else if (code[i] === ">" && code[i - 1] !== "=" && (depth -= 1) === 0) return skipSpace(code, i + 1);
  }
  return at;
}

/** End of the expression that starts at `from`: its semicolon, or the line break that ends it. */
function expressionEnd(code: string, from: number): number {
  const stop = /[()[\]{};\n]/g;
  stop.lastIndex = from;
  for (let hit = stop.exec(code); hit; hit = stop.exec(code)) {
    if ("([{".includes(hit[0])) { stop.lastIndex = closingBracket(code, hit.index) + 1; continue; }
    if (hit[0] !== "\n") return hit.index;
    const before = code.slice(from, hit.index).trimEnd();
    if (before === "" || /(?:=>|[?:=|&+,(])$/.test(before)) continue;
    if (/^\s*[?:|&+.]/.test(code.slice(hit.index, hit.index + 80))) continue;
    return hit.index;
  }
  return code.length;
}

/** Words after which a type goes on, so a brace that follows opens an object type and not a body. */
const TYPE_WORDS = new Set(["readonly", "keyof", "typeof", "is", "asserts", "infer", "extends"]);

/**
 * Skips a type written after a colon. Stops at the `=` or `{` that follows it. An arrow belongs to a
 * function type, unless the type is what an arrow function returns: then `=>` ends it.
 */
function skipType(code: string, colon: number, arrowEnds: boolean): number {
  let at = skipSpace(code, colon + 1);
  let operand = true;
  while (at < code.length) {
    const char = code[at]!;
    if (char === "{" && !operand) return at;
    if ("([{".includes(char)) { at = closingBracket(code, at) + 1; operand = false; }
    else if (char === "<") { const next = skipTypeArguments(code, at); at = next === at ? at + 1 : next; operand = false; }
    else if (code.startsWith("=>", at) && !arrowEnds) { at += 2; operand = true; }
    else if ("=;),".includes(char)) return at;
    else if (/[\w$]/.test(char)) {
      const word = /^[\w$]+/.exec(code.slice(at, at + 100))![0];
      at += word.length;
      operand = TYPE_WORDS.has(word);
    } else { operand = "|&".includes(char); at += 1; }
    at = skipSpace(code, at);
  }
  return at;
}

/** End of the statement a loop repeats. A loop directly inside a loop needs no braces. */
function statementEnd(code: string, at: number): number {
  if (code[at] === "{") return closingBracket(code, at) + 1;
  const header = /^(?:for(?:\s+await)?|if)\s*(?=\()/.exec(code.slice(at, at + 20));
  return header ? statementEnd(code, skipSpace(code, closingBracket(code, at + header[0].length) + 1)) : expressionEnd(code, at);
}

/** Of several declarations of one name, the one that a use at `at` refers to. */
function visible<T extends { start: number }>(code: string, declarations: readonly T[], at: number): T | undefined {
  if (declarations.length < 2) return declarations[0];
  const inScope = declarations.filter(({ start }) => {
    let depth = 0;
    for (let i = start - 1; i >= 0; i -= 1) {
      if (code[i] === "}") depth += 1;
      else if (code[i] === "{" && (depth -= 1) < 0) return i < at && closingBracket(code, i) >= at;
    }
    return true;
  });
  return inScope.filter(({ start }) => start <= at).at(-1) ?? inScope[0];
}

const DEFAULT_CALLER_NAMES = oneOf(RUNNER.keys());
const DEFAULT_CALLER_MENTIONS = new RegExp(`(?<![\\w$.])(?:${DEFAULT_CALLER_NAMES})(?![\\w$])`);
const DEFAULT_DECLARATIONS_RE = new RegExp(`(?<![\\w$.])(${DEFAULT_CALLER_NAMES})(?![\\w$])`, "g");
const DEFAULT_ALIAS_DIRECT_RE = new RegExp(`(?:^|\\?\\s*)(${DEFAULT_CALLER_NAMES})((?:\\s*\\.\\s*(?:skip|todo|serial|concurrent|failing|only))*)\\s*(?::\\s*(${DEFAULT_CALLER_NAMES})((?:\\s*\\.\\s*(?:skip|todo|serial|concurrent|failing|only))*))?$`);
const DEFAULT_ALIAS_CALLED_RE = new RegExp(`^(${DEFAULT_CALLER_NAMES})\\s*(?:\\.\\s*(skipIf|if|runIf|todoIf)\\s*)?(?=\\()`);

const isDefaultRunner = (callers: Callers): boolean =>
  callers.size === RUNNER.size && callers.get("test") === RUNNER.get("test")
  && callers.get("it") === RUNNER.get("it") && callers.get("describe") === RUNNER.get("describe");

/** The caller an initializer such as `isWindows ? test.skip : test` or `test.skipIf(x)` stands for. */
function aliasOf(code: string, span: Span, callers: Callers): Caller | null {
  const defaultOnly = isDefaultRunner(callers);
  const text = code.slice(span.start, span.end).trim();
  const names = defaultOnly ? DEFAULT_CALLER_NAMES : oneOf(callers.keys());
  const plain = String.raw`(${names})((?:\s*\.\s*(?:skip|todo|serial|concurrent|failing|only))*)`;
  const direct = (defaultOnly ? DEFAULT_ALIAS_DIRECT_RE : new RegExp(`(?:^|\\?\\s*)${plain}\\s*(?::\\s*${plain})?$`)).exec(text);
  if (direct) {
    const off = (name: string, members: string): boolean => callers.get(name)!.never || /\b(?:skip|todo)\b/.test(members);
    const never = off(direct[1]!, direct[2]!) && (direct[3] === undefined || off(direct[3], direct[4]!));
    return { ...callers.get(direct[1]!)!, never };
  }
  const called = (defaultOnly ? DEFAULT_ALIAS_CALLED_RE : new RegExp(`^(${names})\\s*(?:\\.\\s*(skipIf|if|runIf|todoIf)\\s*)?(?=\\()`)).exec(text);
  if (!called || closingBracket(text, called[0].length) !== text.length - 1) return null;
  const caller = callers.get(called[1]!)!;
  // `test.skipIf(x)` is a tester, and so is the result of a factory. `test("title", run)` is a case.
  if (!called[2]) return caller.factory ? { ...caller, factory: false } : null;
  return { ...caller, never: caller.never || text.slice(called[0].length + 1, -1).trim() === OFF_WHEN[called[2]] };
}

function aliases(code: string, callers: Callers): [string, Caller][] {
  const found: [string, Caller][] = [];
  const mentions = isDefaultRunner(callers) ? DEFAULT_CALLER_MENTIONS : new RegExp(`(?<![\\w$.])(?:${oneOf(callers.keys())})(?![\\w$])`);
  for (const match of code.matchAll(/\b(?:const|let)\s+([\w$]+)\s*(?::[^=;\n]+)?=(?![=>])\s*/g)) {
    const start = match.index + match[0].length;
    if (!mentions.test(code.slice(start, start + 400))) continue;
    const caller = aliasOf(code, { start, end: expressionEnd(code, start) }, callers);
    if (caller) found.push([match[1]!, caller]);
  }
  return found;
}

/** Every call that declares a case or a group, such as `test.each(rows)("title", run)`. */
function declarations(code: string, callers: Callers): Call[] {
  const pattern = isDefaultRunner(callers)
    ? new RegExp(DEFAULT_DECLARATIONS_RE.source, "g")
    : new RegExp(`(?<![\\w$.])(${oneOf(callers.keys())})(?![\\w$])`, "g");
  const calls: Call[] = [];
  for (const match of code.matchAll(pattern)) {
    if (/\bfunction\s*$/.test(code.slice(Math.max(0, match.index - 20), match.index))) continue;
    const caller = callers.get(match[1]!)!;
    let at = skipSpace(code, match.index + match[0].length);
    let never = caller.never;
    let table: Span | null = null;
    const members = (): void => {
      while (code[at] === ".") {
        const member = /^\.\s*([\w$]+)\s*/.exec(code.slice(at, at + 40));
        if (!member) break;
        const name = member[1]!;
        never ||= NEVER.has(name);
        at = skipTypeArguments(code, at + member[0].length);
        if (!Object.hasOwn(OFF_WHEN, name) || code[at] !== "(") continue;
        const [argument] = bracketItems(code, at);
        if (name === "each") table = argument ?? null;
        else never ||= argument !== undefined && code.slice(argument.start, argument.end).trim() === OFF_WHEN[name];
        at = skipSpace(code, closingBracket(code, at) + 1);
      }
    };
    members();
    // `(isWindows ? test.skip : test)("title", run)`: the call follows the parenthesis.
    if (code[at] === ")" && /^\)\s*[.(]/.test(code.slice(at, at + 20))) {
      const alias = aliasOf(code, { start: openingBracket(code, at) + 1, end: at }, callers);
      if (alias) {
        at = skipSpace(code, at + 1);
        never = alias.never;
        members();
      }
    }
    if (caller.factory && code[at] === "(") at = skipSpace(code, closingBracket(code, at) + 1);
    if (code[at] !== "(") continue;
    const args = bracketItems(code, at);
    if (args.length <= caller.title) continue;
    calls.push({ caller, args, never, table, start: match.index, end: closingBracket(code, at) + 1 });
  }
  return calls;
}

function namedFunctions(code: string): NamedFunction[] {
  const found: NamedFunction[] = [];
  const pattern = /\bfunction\s*\*?\s*([\w$]+)\s*(?:<[^>(]*>\s*)?(?=\()|\b(?:const|let)\s+([\w$]+)\s*(?::[^=;\n]+)?=\s*(?:async\s*)?(?:function\s*)?(?:<[^>(]*>\s*)?(?=\()/g;
  for (const match of code.matchAll(pattern)) {
    const open = match.index + match[0].length;
    const close = closingBracket(code, open);
    const keyword = /\bfunction\b/.test(match[0]);
    let body = skipSpace(code, close + 1);
    if (code[body] === ":") body = skipType(code, body, !keyword);
    if (!keyword) {
      if (!code.startsWith("=>", body)) continue;
      body = skipSpace(code, body + 2);
    } else if (code[body] !== "{") continue;
    const parameters = bracketItems(code, open).map(item => /^\s*([\w$]+)/.exec(code.slice(item.start, item.end))?.[1] ?? "");
    const end = code[body] === "{" ? closingBracket(code, body) + 1 : expressionEnd(code, body);
    found.push({ name: (match[1] ?? match[2])!, start: match.index, end, body, parameters, declared: match[1] !== undefined });
  }
  return found;
}

/** The caller a function stands for when it passes one of its own parameters to `test` as the title. */
function wrapperOf(source: string, code: string, fn: NamedFunction, callers: Callers, calls: readonly Call[]): Caller | null {
  const inner = calls.filter(call => call.caller.kind === "case" && call.start >= fn.body && call.end <= fn.end);
  if (inner.length === 0) {
    const made = fn.declared ? null : aliasOf(code, { start: fn.body, end: fn.end }, callers);
    return made && { ...made, factory: true };
  }
  const titles = inner.map(call => call.args[call.caller.title]!).map(title => source.slice(title.start, title.end));
  const position = fn.parameters.findIndex(parameter => {
    if (parameter === "") return false;
    const name = escaped(parameter);
    const passedOn = new RegExp(`^\\s*(?:${name}\\s*(?:$|\\+)|\`.*\\$\\{\\s*${name}\\s*\\})`, "s");
    return titles.every(title => passedOn.test(title));
  });
  return position === -1 ? null : { kind: "case", title: position, factory: false, never: inner.every(call => call.never) };
}

/**
 * Rows of a table: an array written in place, or an array the same file declares by that name. An
 * empty one has none, so its cases do not run. A table whose size is not written here counts as one.
 */
function rows(code: string, span: Span | null, depth = 0): number {
  if (!span || depth > 5) return 1;
  const start = skipSpace(code, span.start);
  if (code[start] === "[") {
    return bracketItems(code, start).reduce((total, item) => {
      const at = skipSpace(code, item.start);
      return total + (code.startsWith("...", at) ? rows(code, { start: at + 3, end: item.end }, depth + 1) : 1);
    }, 0);
  }
  // What may follow a table without changing its rows: a cast, or a call that lists its entries.
  const sameRows = (from: number): boolean =>
    /^\s*(?:(?:as|satisfies)\b[\s\S]*|\.\s*(?:entries|keys|values)\s*\(\s*\)\s*)?$/.test(code.slice(from, span.end));
  if (code[start] === "(") {
    const close = closingBracket(code, start);
    return sameRows(close + 1) ? rows(code, { start: start + 1, end: close }, depth + 1) : 1;
  }
  const listed = /^Object\s*\.\s*(?:entries|keys|values)\s*(?=\()/.exec(code.slice(start, span.end));
  if (listed) {
    const open = start + listed[0].length;
    const close = closingBracket(code, open);
    const value = sameRows(close + 1) ? initializer(code, skipSpace(code, open + 1), close) : null;
    return value !== null && code[value] === "{" ? bracketItems(code, value).length : 1;
  }
  const name = /^[\w$]+/.exec(code.slice(start, span.end))?.[0];
  const value = name && sameRows(start + name.length) ? initializer(code, start, start + name.length) : null;
  return value !== null && code[value] === "[" ? rows(code, { start: value, end: code.length }, depth + 1) : 1;
}

/** Where the value between two offsets is written: in place, or in the declaration its name refers to. */
function initializer(code: string, start: number, end: number): number | null {
  if ("[{".includes(code[start]!)) return start;
  const name = /^([\w$]+)\s*(?:(?:as|satisfies)\b[\s\S]*)?$/.exec(code.slice(start, end).trim())?.[1];
  if (!name) return null;
  const pattern = new RegExp(`\\b(?:const|let|var)\\s+${escaped(name)}\\s*(?=[:=])`, "g");
  const declared = visible(code, [...code.matchAll(pattern)].map(match => {
    const after = match.index + match[0].length;
    return { start: match.index, equals: code[after] === ":" ? skipType(code, after, false) : after };
  }), start);
  if (!declared || code[declared.equals] !== "=") return null;
  const value = skipSpace(code, declared.equals + 1);
  // A table that starts empty and is filled later has a size only at run time.
  const filled = new RegExp(`(?<![\\w$.])${escaped(name)}\\s*(?:\\.\\s*(?:push|unshift|splice)\\s*\\(|(?:\\.\\s*[\\w$]+|\\[[^\\]\\n]*\\])\\s*=[^=>])`);
  return "[{".includes(code[value]!) && bracketItems(code, value).length === 0 && filled.test(code) ? null : value;
}

/** Loops around cases: `for (const row of rows) {}` and `rows.forEach(row => {})`. */
function loops(code: string): (Span & { rows: number })[] {
  const found: (Span & { rows: number })[] = [];
  for (const match of code.matchAll(/\bfor\s*(?=\()/g)) {
    const open = match.index + match[0].length;
    const close = closingBracket(code, open);
    const of = /\sof\s/.exec(code.slice(open, close));
    if (!of) continue;
    const body = skipSpace(code, close + 1);
    found.push({ start: body, end: statementEnd(code, body), rows: rows(code, { start: open + of.index + of[0].length, end: close }) });
  }
  for (const match of code.matchAll(/([\w$]+|\])\s*\.\s*forEach\s*(?=\()/g)) {
    const open = match.index + match[0].length;
    const start = match[1] === "]" ? openingBracket(code, match.index) : match.index;
    found.push({ start: open, end: closingBracket(code, open), rows: rows(code, { start, end: match.index + match[1]!.length }) });
  }
  return found;
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };
const unescape = (text: string): string => text.replace(
  /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r?\n)|([\s\S]))/g,
  (_all, point, unit, byte, line, char: string) =>
    point || unit || byte ? String.fromCodePoint(Number.parseInt(point ?? unit ?? byte, 16)) : line ? "" : ESCAPES[char] ?? char,
);

/** The value of a literal title, or the source text of one that is built at run time. */
function titleOf(source: string, code: string): string {
  const parts: string[] = [];
  let at = skipSpace(code, 0);
  while (at < code.length) {
    const quote = code[at]!;
    const end = /["'`]/.test(quote) ? code.indexOf(quote, at + 1) : -1;
    if (end === -1 || (quote === "`" && code.slice(at, end).includes("${"))) break;
    parts.push(unescape(source.slice(at + 1, end)));
    at = skipSpace(code, end + 1);
    if (at === code.length) return parts.join("");
    if (code[at] !== "+") break;
    at = skipSpace(code, at + 1);
  }
  return source.trim().replace(/\s+/g, " ");
}

/** Names taken from other files: `import { a as b } from`, `export { a } from` and `{ a: b } = await import()`. */
function importedNames(source: string, code: string): { from: string; name: string; local: string; exported: boolean }[] {
  const found: { from: string; name: string; local: string; exported: boolean }[] = [];
  const pattern = /\b(import|export)\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*(["'])|\b(?:const|let)\s*\{([^}]*)\}\s*=\s*await\s+import\(\s*(["'])/g;
  for (const match of code.matchAll(pattern)) {
    const start = match.index + match[0].length;
    const from = source.slice(start, code.indexOf((match[3] ?? match[5])!, start));
    if (!from.startsWith(".")) continue;
    for (const item of (match[2] ?? match[4])!.split(",")) {
      const [name, local = name] = item.trim().split(/\s+as\s+|\s*:\s*/);
      if (name) found.push({ from, name, local: local!, exported: match[1] === "export" });
    }
  }
  return found;
}

function readModule(file: TestSource, moduleAt: (from: string, reference: string) => Module | null): Module {
  const { source } = file;
  const code = maskSource(source);
  // Bun gives a test file its globals. A helper has them only when it imports them.
  const callers: Callers = new Map(file.path.endsWith(".test.ts") || /\bbun:test\b/.test(source) ? RUNNER : []);
  const suites = new Map<string, Cases>();
  /** Exported name to local name. */
  const exportedNames = new Map<string, string>();
  for (const { from, name, local, exported } of importedNames(source, code)) {
    const other = moduleAt(file.path, from);
    if (other?.callers.has(name)) callers.set(local, other.callers.get(name)!);
    if (other?.suites.has(name)) suites.set(local, other.suites.get(name)!);
    if (exported) exportedNames.set(local, local);
  }
  const module: Module = { callers: new Map(), suites: new Map(), own: new Map() };
  // Importing a helper in any form runs what it declares at module level.
  const loaded = new Set([...code.matchAll(/\b(?:from\s*|import\s*\(?\s*)(["'])/g)].map(match => {
    const start = match.index + match[0].length;
    return source.slice(start, code.indexOf(match[1]!, start));
  }).filter(reference => reference.startsWith(".")).map(reference => moduleAt(file.path, reference)));
  for (const other of loaded) for (const [title, count] of other?.own ?? []) add(module.own, title, count);
  if (callers.size === 0 && suites.size === 0) return module;

  // An alias may build on an earlier one, such as `const lint = lintTest(api)`.
  if (callers.size > 0) for (const [name, caller] of [...aliases(code, callers)]) callers.set(name, caller);
  let calls = callers.size > 0 ? declarations(code, callers) : [];
  const functions = namedFunctions(code);
  const wrappers = functions.filter(fn => {
    const caller = callers.size > 0 ? wrapperOf(source, code, fn, callers, calls) : null;
    if (caller) callers.set(fn.name, caller);
    return caller !== null;
  });
  if (wrappers.length > 0) {
    for (const [name, caller] of aliases(code, callers)) callers.set(name, caller);
    // The call inside a wrapper runs once per use of the wrapper, and those uses are counted instead.
    calls = declarations(code, callers).filter(call => !wrappers.some(fn => inside(call, fn)));
  }
  const cases = calls.filter(call => call.caller.kind === "case" && !call.never);

  // Functions that declare cases, directly or through another such function.
  const holders = new Set(functions.filter(fn => !wrappers.includes(fn) && cases.some(call => inside(call, fn))));
  type Use = Span & { imported: Cases | null; local: NamedFunction | null };
  const usesOf = (names: Iterable<string>): Use[] => {
    const pattern = new RegExp(`(?<![\\w$.])(${oneOf(names)})(?![\\w$])(?!\\s*:)`, "g");
    return [...code.matchAll(pattern)].flatMap((match): Use[] => {
      const before = code.slice(Math.max(0, match.index - 40), match.index);
      if (/\b(?:function\s*\*?|const|let)\s*$/.test(before)) return [];
      // Import and export lists name a function without using it.
      const brace = code.lastIndexOf("{", match.index);
      if (brace > code.lastIndexOf("}", match.index) && /\b(?:import|export|const|let)\b[^;={}]*$/.test(code.slice(Math.max(0, brace - 40), brace))) return [];
      const candidates = functions.filter(fn => fn.name === match[1]);
      const local = visible(code, candidates, match.index) ?? null;
      return [{ start: match.index, end: match.index + match[1]!.length, local, imported: local ? null : suites.get(match[1]!) ?? null }];
    });
  };
  let uses: Use[] = [];
  for (let known = -1; holders.size + suites.size > 0 && known !== holders.size;) {
    known = holders.size;
    uses = usesOf(new Set([...suites.keys(), ...[...holders].map(fn => fn.name)]))
      .filter(use => use.imported || (use.local && holders.has(use.local)));
    for (const fn of functions) if (!wrappers.includes(fn) && uses.some(use => use.local !== fn && inside(use, fn))) holders.add(fn);
  }

  const nameOf = (call: Call): string => {
    const title = call.args[call.caller.title]!;
    return titleOf(source.slice(title.start, title.end), code.slice(title.start, title.end));
  };
  const around: (Span & { rows: number; group?: string })[] = cases.length + uses.length === 0 ? [] : [
    ...loops(code),
    ...calls.filter(call => call.caller.kind === "group").map(call => ({
      start: call.start, end: call.end, group: nameOf(call), rows: call.never ? 0 : call.table ? rows(code, call.table) : 1,
    })),
  ].sort((left, right) => left.start - right.start);
  const holderOf = (span: Span): NamedFunction | null =>
    [...holders].filter(fn => inside(span, fn)).sort((left, right) => right.start - left.start)[0] ?? null;
  const placedCases = cases.map(call => ({ call, holder: holderOf(call) }));
  const placedUses = uses.map(use => ({ use, holder: holderOf(use) }));
  const counted = new Map<NamedFunction | null, Cases>();
  const casesIn = (scope: NamedFunction | null): Cases => {
    const known = counted.get(scope);
    if (known) return known;
    const found: Cases = new Map();
    counted.set(scope, found); // A function that calls itself adds nothing.
    /** Adds cases declared at `span`, under the groups and as often as the loops around it say. */
    const place = (span: Span, title: string, count: number): void => {
      const ranges = around.filter(range => inside(span, range) && (!scope || inside(range, scope)));
      const path = [...ranges.flatMap(range => range.group ?? []), title].join(PATH_SEPARATOR);
      add(found, path, ranges.reduce((total, range) => total * range.rows, count));
    };
    for (const { call, holder } of placedCases) {
      if (holder !== scope) continue;
      place(call, nameOf(call), call.table ? rows(code, call.table) : 1);
    }
    for (const { use, holder } of placedUses) {
      if (holder !== scope) continue;
      for (const [title, count] of use.imported ?? casesIn(use.local)) place(use, title, count);
    }
    return found;
  };
  for (const [title, count] of casesIn(null)) add(module.own, title, count);
  if (file.path.endsWith(".test.ts")) return module;

  for (const match of code.matchAll(/\bexport\s+(?:(?:const|let|(?:async\s+)?function)\s+([\w$]+)|\{([^}]*)\})/g)) {
    for (const item of (match[1] ?? match[2])!.split(",")) {
      const [local, name = local] = item.trim().split(/\s+as\s+/);
      if (local && !exportedNames.has(name!)) exportedNames.set(name!, local);
    }
  }
  for (const [name, local] of exportedNames) {
    if (callers.has(local) && !RUNNER.has(local)) module.callers.set(name, callers.get(local)!);
    const holder = [...holders].find(fn => fn.name === local);
    const suite = holder ? casesIn(holder) : suites.get(local);
    if (suite) module.suites.set(name, suite);
  }
  return module;
}

/** Case paths, and how often each is declared across the given files. Helpers count through their importers. */
export function collectCases(files: readonly TestSource[]): Cases {
  const helpers = new Map(files.filter(file => !file.path.endsWith(".test.ts")).map(file => [file.path, file]));
  const modules = new Map<string, Module | null>();
  const moduleAt = (from: string, reference: string): Module | null => {
    const target = posix.join(posix.dirname(from), reference).replace(/\.[jt]s$/, "");
    const file = helpers.get(`${target}.ts`) ?? helpers.get(`${target}/index.ts`);
    if (!file) return null;
    const known = modules.get(file.path);
    if (known !== undefined) return known;
    modules.set(file.path, null); // An import cycle ends here.
    const module = readModule(file, moduleAt);
    modules.set(file.path, module);
    return module;
  };
  const cases: Cases = new Map();
  for (const file of files) {
    if (!file.path.endsWith(".test.ts")) continue;
    for (const [title, count] of readModule(file, moduleAt).own) add(cases, title, count);
  }
  return cases;
}

/** The cases one test file declares by itself. */
export const casesOf = (source: string): Cases => collectCases([{ path: "tests/one.test.ts", source }]);
