import { SyntaxKind } from "typescript/unstable/ast";
import { argumentEnd, CLOSERS, OPENERS, tokenize, type Token } from "./warmup-tokens";

/** One management write whose body fields the parity gate tracks. */
export type TrackedEndpoint = Readonly<{ method: "PUT" | "PATCH"; path: string }>;

/** Where the fields of a body that arrives as a parameter are declared. */
export type ParameterBody = Readonly<{
  file: string;
  endpoint: string;
  /** The expression inside JSON.stringify, or the computed key, exactly as the scanner reports it. */
  expression: string;
  /** A type (its members or string members) or the calls of a local function that receive the literal. */
  source: Readonly<{ kind: "type"; file: string; name: string } | { kind: "calls"; name: string }>;
}>;

export type WriteScan = Readonly<{
  /** Field name to the files that send it, per endpoint key such as "PUT /api/settings". */
  fields: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  problems: readonly string[];
}>;

/** The only callees whose request this scanner understands. Any other call around a tracked URL is refused. */
const REQUEST_FUNCTIONS: ReadonlySet<string> = new Set(["fetch", "targetFetch", "fetchImpl"]);

type Range = readonly [start: number, end: number];
/** `value` is null for a shorthand property or a method. */
type Member = Readonly<{ name: string; value: Range | null }>;
type Reading = { members: Member[]; dynamic: string[] };

const STRING_KINDS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.StringLiteral, SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead, SyntaxKind.TemplateMiddle, SyntaxKind.TemplateTail,
]);

// Dead-code elimination would drop an unused write before the scanner sees it.
const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts", deadCodeElimination: false }),
  tsx: new Bun.Transpiler({ loader: "tsx", deadCodeElimination: false }),
};

function tokensOf(source: string, label: string, problems: string[]): readonly Token[] {
  const { tokens, unreadable } = tokenize(source);
  for (const reason of unreadable) problems.push(`${label}: ${reason}`);
  return unreadable.length ? [] : tokens;
}

const transpiledTokens = (source: string, file: string, problems: string[]): readonly Token[] =>
  tokensOf(transpilers[file.endsWith("x") ? "tsx" : "ts"].transformSync(source), file, problems);

/** Index of the delimiter that closes the one at `open`. */
function closing(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (OPENERS.has(tokens[i].kind)) depth++;
    else if (CLOSERS.has(tokens[i].kind) && --depth === 0) return i;
  }
  return tokens.length - 1;
}

const textOf = (tokens: readonly Token[], [start, end]: Range): string =>
  tokens.slice(start, end).map(token => token.text).join("");

const isAssignment = (token: Token | undefined): boolean =>
  token !== undefined && token.kind >= SyntaxKind.FirstAssignment && token.kind <= SyntaxKind.LastAssignment;

/** First token in the range, outside any delimiter, that `match` accepts. */
function topLevel(tokens: readonly Token[], [start, end]: Range, match: (kind: SyntaxKind) => boolean): number {
  for (let i = start; i < end; i++) {
    if (match(tokens[i].kind)) return i;
    if (OPENERS.has(tokens[i].kind)) i = closing(tokens, i);
  }
  return -1;
}

/** Every value an expression can produce through `?:`, `||`, `??` and `&&`. */
function branches(tokens: readonly Token[], range: Range): Range[] {
  const [start, end] = range;
  if (tokens[start]?.kind === SyntaxKind.OpenParenToken && closing(tokens, start) === end - 1) return branches(tokens, [start + 1, end - 1]);
  const question = topLevel(tokens, range, kind => kind === SyntaxKind.QuestionToken);
  if (question >= 0) {
    let nested = 0;
    for (let i = question + 1; i < end; i++) {
      const kind = tokens[i].kind;
      if (OPENERS.has(kind)) i = closing(tokens, i);
      else if (kind === SyntaxKind.QuestionToken) nested++;
      else if (kind === SyntaxKind.ColonToken && nested-- === 0) {
        return [...branches(tokens, [question + 1, i]), ...branches(tokens, [i + 1, end])];
      }
    }
  }
  const either = topLevel(tokens, range, kind => kind === SyntaxKind.BarBarToken || kind === SyntaxKind.QuestionQuestionToken);
  if (either >= 0) return [...branches(tokens, [start, either]), ...branches(tokens, [either + 1, end])];
  // The left side of && is only ever used when falsy, and a falsy value has no fields.
  const and = topLevel(tokens, range, kind => kind === SyntaxKind.AmpersandAmpersandToken);
  if (and >= 0) return branches(tokens, [and + 1, end]);
  return [range];
}

/** Values that add nothing when spread. */
const EMPTY_VALUES: ReadonlySet<string> = new Set(["undefined", "null", "false", "void0"]);

/** Members of the object an expression can be. Each branch is a literal, empty, or reported in `dynamic`. */
function readObject(tokens: readonly Token[], range: Range, out: Reading, prefix = ""): void {
  for (const branch of branches(tokens, range)) {
    const [start, end] = branch;
    if (tokens[start]?.kind !== SyntaxKind.OpenBraceToken || closing(tokens, start) !== end - 1) {
      const text = textOf(tokens, branch);
      if (!EMPTY_VALUES.has(text)) out.dynamic.push(`${prefix}${text}`);
      continue;
    }
    for (let i = start + 1; i < end - 1;) {
      const token = tokens[i];
      if (token.kind === SyntaxKind.CommaToken) { i++; continue; }
      const stop = Math.min(argumentEnd(tokens, i), end - 1);
      if (token.kind === SyntaxKind.DotDotDotToken) readObject(tokens, [i + 1, stop], out, "...");
      else if (token.kind === SyntaxKind.OpenBracketToken) out.dynamic.push(textOf(tokens, [i, closing(tokens, i) + 1]));
      else {
        out.members.push({
          name: token.kind === SyntaxKind.StringLiteral ? token.value : token.text,
          value: tokens[i + 1]?.kind === SyntaxKind.ColonToken ? [i + 2, stop] : null,
        });
      }
      i = stop + 1;
    }
  }
}

/** The delimiter around the token at `at`, or -1 at the top of the file. */
function enclosing(tokens: readonly Token[], at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (CLOSERS.has(tokens[i].kind)) depth++;
    else if (OPENERS.has(tokens[i].kind) && depth-- === 0) return i;
  }
  return -1;
}

/**
 * Read a local object from its declaration and every assignment in its scope. The scope is read to its
 * end, because a request inside a callback runs after code that is written below it.
 */
function localObject(tokens: readonly Token[], name: string, before: number, argument: number, out: Reading): boolean {
  let declaration = -1;
  for (let i = before; i > 0; i--) {
    if (tokens[i].text === name && tokens[i + 1]?.kind === SyntaxKind.EqualsToken
      && (tokens[i - 1].kind === SyntaxKind.ConstKeyword || tokens[i - 1].kind === SyntaxKind.LetKeyword)) { declaration = i; break; }
  }
  if (declaration < 0) return false;
  // The declaration must still be in scope at the request: no block may close around it.
  let depth = 0;
  for (let i = declaration; i < before; i++) {
    if (OPENERS.has(tokens[i].kind)) depth++;
    else if (CLOSERS.has(tokens[i].kind) && --depth < 0) return false;
  }
  const initial: Range = [declaration + 2, argumentEnd(tokens, declaration + 2)];
  readObject(tokens, initial, out);
  let scopeEnd = initial[1];
  for (let open = 0; scopeEnd < tokens.length; scopeEnd++) {
    if (OPENERS.has(tokens[scopeEnd].kind)) open++;
    else if (CLOSERS.has(tokens[scopeEnd].kind) && --open < 0) break;
  }
  for (let i = initial[1]; i < scopeEnd; i++) {
    if (i === argument || tokens[i].text !== name || tokens[i - 1]?.kind === SyntaxKind.DotToken) continue;
    const next = tokens[i + 1]?.kind;
    const previous = tokens[i - 1]?.kind;
    // An object key such as `body:` only shares the name.
    if (next === SyntaxKind.ColonToken && (previous === SyntaxKind.OpenBraceToken || previous === SyntaxKind.CommaToken)) continue;
    if (next === SyntaxKind.DotToken) {
      if (isAssignment(tokens[i + 3])) out.members.push({ name: tokens[i + 2].text, value: null });
    } else if (next === SyntaxKind.OpenBracketToken) out.dynamic.push(textOf(tokens, [i, closing(tokens, i + 1) + 1]));
    else out.dynamic.push(`${name} passed on or replaced`);
  }
  return true;
}

/** Members of `type Name = { ... }`, or the strings of `type Name = "a" | "b"`. Null when it cannot tell. */
function typeFields(tokens: readonly Token[], name: string): string[] | null {
  const at = tokens.findIndex((token, i) => token.kind === SyntaxKind.TypeKeyword
    && tokens[i + 1]?.text === name && tokens[i + 2]?.kind === SyntaxKind.EqualsToken);
  if (at < 0) return null;
  const names: string[] = [];
  let cursor = at + 3;
  if (tokens[cursor].kind !== SyntaxKind.OpenBraceToken) {
    for (; cursor < tokens.length && tokens[cursor].kind !== SyntaxKind.SemicolonToken; cursor++) {
      if (tokens[cursor].kind === SyntaxKind.StringLiteral) names.push(tokens[cursor].value);
      else if (tokens[cursor].kind !== SyntaxKind.BarToken) return null;
    }
    return names;
  }
  const end = closing(tokens, cursor);
  // An intersection or union would add members this reader does not follow.
  if (tokens[end + 1]?.kind === SyntaxKind.AmpersandToken || tokens[end + 1]?.kind === SyntaxKind.BarToken) return null;
  let isStart = true;
  let angles = 0;
  for (let i = cursor + 1; i < end; i++) {
    const { kind, text } = tokens[i];
    if (isStart) {
      const named = tokens[i + 1]?.kind === SyntaxKind.ColonToken
        || (tokens[i + 1]?.kind === SyntaxKind.QuestionToken && tokens[i + 2]?.kind === SyntaxKind.ColonToken);
      // Modifiers, index signatures and methods are not needed by a request body type.
      if (!named) return null;
      names.push(kind === SyntaxKind.StringLiteral ? tokens[i].value : text);
      isStart = false;
      if (tokens[i + 1].kind === SyntaxKind.QuestionToken) i++;
      i++;
    } else if (kind === SyntaxKind.LessThanToken) angles++;
    else if (kind === SyntaxKind.GreaterThanToken) angles--;
    else if (OPENERS.has(kind)) i = closing(tokens, i);
    else if (angles === 0 && (kind === SyntaxKind.SemicolonToken || kind === SyntaxKind.CommaToken)) isStart = true;
    // A second colon in one member means the separator between two members is missing.
    else if (kind === SyntaxKind.ColonToken) return null;
  }
  return names;
}

/** Read the first argument of every call to `name`. Any other mention could be an alias, so it is reported. */
function callArguments(tokens: readonly Token[], name: string, out: Reading): boolean {
  let calls = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== SyntaxKind.Identifier || tokens[i].text !== name || tokens[i - 1]?.kind === SyntaxKind.DotToken) continue;
    const before = tokens[i - 1]?.kind;
    if (before === SyntaxKind.ConstKeyword || before === SyntaxKind.FunctionKeyword) continue;
    if (tokens[i + 1]?.kind !== SyntaxKind.OpenParenToken) { out.dynamic.push(`${name}, which is used without a direct call`); continue; }
    calls++;
    readObject(tokens, [i + 2, argumentEnd(tokens, i + 2)], out, `argument of ${name}: `);
  }
  return calls > 0;
}

/**
 * List the body fields of every tracked write in `files` (path to source).
 *
 * A reference to a tracked path is a read, a write whose fields are known, or a problem. Bodies that
 * arrive as parameters are resolved through `parameters`; an entry nothing used is a problem too.
 */
export function scanWriteFields(
  files: ReadonlyMap<string, string>,
  endpoints: readonly TrackedEndpoint[],
  parameters: readonly ParameterBody[],
  readOnlyReferences: ReadonlyMap<string, number> = new Map(),
): WriteScan {
  const problems: string[] = [];
  const found = new Map<string, Map<string, Set<string>>>();
  const used = new Set<ParameterBody>();
  const detached = new Map<string, number>();

  const scanReference = (file: string, tokens: readonly Token[], at: number, endpoint: TrackedEndpoint): void => {
    const key = `${endpoint.method} ${endpoint.path}`;
    const report = (message: string): void => { problems.push(`${file}: ${key} ${message}`); };
    const open = enclosing(tokens, at);
    const callee = tokens[open - 1];
    if (open < 0 || tokens[open].kind !== SyntaxKind.OpenParenToken || callee?.kind !== SyntaxKind.Identifier) {
      detached.set(file, (detached.get(file) ?? 0) + 1);
      return;
    }
    if (!REQUEST_FUNCTIONS.has(callee.text)) { report(`goes through ${callee.text}, which is not a known request function`); return; }
    const urlEnd = argumentEnd(tokens, at);
    const callEnd = closing(tokens, open);
    if (urlEnd >= callEnd) return;
    const options: Reading = { members: [], dynamic: [] };
    readObject(tokens, [urlEnd + 1, argumentEnd(tokens, urlEnd + 1)], options);
    if (options.dynamic.length) { report(`request options are not readable: ${options.dynamic.join(", ").slice(0, 80)}`); return; }
    const methods = options.members.filter(member => member.name === "method");
    if (methods.length === 0) return;
    if (methods.length > 1) { report("has more than one method"); return; }
    const verbs = methods[0].value === null ? [] : branches(tokens, methods[0].value).map(([start, end]) =>
      end === start + 1 && tokens[start].kind === SyntaxKind.StringLiteral ? tokens[start].value.toUpperCase() : null);
    if (verbs.length === 0 || verbs.includes(null)) { report("method is not a literal"); return; }
    if (!verbs.includes(endpoint.method)) return;
    const bodies = options.members.filter(member => member.name === "body");
    const value = bodies[0]?.value;
    if (bodies.length !== 1 || !value || textOf(tokens, [value[0], value[0] + 4]) !== "JSON.stringify("
      || closing(tokens, value[0] + 3) !== value[1] - 1) { report("body is not one JSON.stringify(...)"); return; }

    const argument: Range = [value[0] + 4, argumentEnd(tokens, value[0] + 4)];
    const body: Reading = { members: [], dynamic: [] };
    const name = argument[1] === argument[0] + 1 ? tokens[argument[0]].text : null;
    if (name === null || !localObject(tokens, name, open, argument[0], body)) readObject(tokens, argument, body);
    const fields = body.members.map(member => member.name);
    for (const expression of body.dynamic) {
      const entry = parameters.find(row => row.file === file && row.endpoint === key && row.expression === expression);
      if (!entry) { report(`cannot list the fields of ${expression}`); continue; }
      used.add(entry);
      if (entry.source.kind === "calls") {
        const calls: Reading = { members: [], dynamic: [] };
        if (!callArguments(tokens, entry.source.name, calls)) report(`no call of ${entry.source.name}`);
        for (const text of calls.dynamic) report(`cannot list the fields of ${text}`);
        fields.push(...calls.members.map(member => member.name));
        continue;
      }
      const declared = files.get(entry.source.file);
      // Types are read from the original source, and JSX text would unbalance the scanner there.
      const members = declared === undefined || entry.source.file.endsWith("x") ? null
        : typeFields(tokensOf(declared, entry.source.file, problems), entry.source.name);
      if (!members?.length) report(`cannot read type ${entry.source.name} in ${entry.source.file}`);
      else fields.push(...members);
    }
    const perField = found.get(key) ?? new Map<string, Set<string>>();
    found.set(key, perField);
    for (const field of fields) perField.set(field, (perField.get(field) ?? new Set()).add(file));
  };

  for (const [file, source] of files) {
    if (!endpoints.some(endpoint => source.includes(endpoint.path))) continue;
    const tokens = transpiledTokens(source, file, problems);
    tokens.forEach((token, at) => {
      if (!STRING_KINDS.has(token.kind)) return;
      for (const endpoint of endpoints) {
        if (new RegExp(`${endpoint.path}(?=[?"'\`]|\\$\\{|$)`).test(token.text)) scanReference(file, tokens, at, endpoint);
      }
    });
  }
  for (const [file, count] of detached) {
    if (readOnlyReferences.get(file) !== count) problems.push(`${file}: ${count} tracked URL(s) outside a request call`);
  }
  for (const file of readOnlyReferences.keys()) if (!detached.has(file)) problems.push(`${file}: unused read-only reference entry`);
  for (const entry of parameters) if (!used.has(entry)) problems.push(`${entry.file}: unused parameter entry ${entry.expression}`);
  return {
    problems,
    fields: new Map([...found].map(([key, rows]) => [key, new Map([...rows].map(([field, owners]) => [field, [...owners].sort()]))])),
  };
}

/**
 * How often each module uses each of `names` as data: an object key, a shorthand property, an assigned
 * member or a whole string literal. Prose, comments and longer strings do not count.
 */
export function scanNameUses(files: ReadonlyMap<string, string>, names: ReadonlySet<string>): {
  uses: ReadonlyMap<string, ReadonlyMap<string, number>>;
  problems: readonly string[];
} {
  const problems: string[] = [];
  const uses = new Map<string, Map<string, number>>();
  for (const [file, source] of files) {
    const tokens = transpiledTokens(source, file, problems);
    tokens.forEach((token, i) => {
      const isString = token.kind === SyntaxKind.StringLiteral;
      const name = isString ? token.value : token.text;
      if (!names.has(name)) return;
      const before = tokens[i - 1]?.kind;
      const after = tokens[i + 1]?.kind;
      const isKey = after === SyntaxKind.ColonToken && before !== SyntaxKind.QuestionToken;
      const isAssigned = before === SyntaxKind.DotToken && isAssignment(tokens[i + 1]);
      const isShorthand = (before === SyntaxKind.OpenBraceToken || before === SyntaxKind.CommaToken)
        && (after === SyntaxKind.CommaToken || after === SyntaxKind.CloseBraceToken);
      if (!isString && !isKey && !isAssigned && !isShorthand) return;
      const perFile = uses.get(name) ?? new Map<string, number>();
      uses.set(name, perFile);
      perFile.set(file, (perFile.get(file) ?? 0) + 1);
    });
  }
  return { uses, problems };
}
