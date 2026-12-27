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

type Site = { fields: string[]; dynamic: string[]; problems: string[] };

const STRING_KINDS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.StringLiteral, SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead, SyntaxKind.TemplateMiddle, SyntaxKind.TemplateTail,
]);

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts", deadCodeElimination: false }),
  tsx: new Bun.Transpiler({ loader: "tsx", deadCodeElimination: false }),
};

function tokensOf(source: string, label: string, problems: string[]): readonly Token[] {
  const { tokens, unreadable } = tokenize(source);
  for (const reason of unreadable) problems.push(`${label}: ${reason}`);
  return unreadable.length ? [] : tokens;
}

/** Index of the delimiter that closes the one at `open`. */
function closing(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (OPENERS.has(tokens[i].kind)) depth++;
    else if (CLOSERS.has(tokens[i].kind) && --depth === 0) return i;
  }
  return tokens.length - 1;
}

const textOf = (tokens: readonly Token[], start: number, end: number): string =>
  tokens.slice(start, end).map(token => token.text).join("");

/** Property names of the object literal opening at `open`, including literals inside its spreads. */
function literalFields(tokens: readonly Token[], open: number, site: Site): void {
  const end = closing(tokens, open);
  for (let i = open + 1; i < end;) {
    const token = tokens[i];
    if (token.kind === SyntaxKind.CommaToken) { i++; continue; }
    const memberEnd = Math.min(argumentEnd(tokens, i), end);
    if (token.kind === SyntaxKind.DotDotDotToken) {
      spreadFields(tokens, i + 1, memberEnd, site);
    } else if (token.kind === SyntaxKind.OpenBracketToken) {
      const close = closing(tokens, i);
      site.dynamic.push(textOf(tokens, i, close + 1));
    } else {
      site.fields.push(token.kind === SyntaxKind.StringLiteral ? token.value : token.text);
    }
    i = memberEnd + 1;
  }
}

/** A spread is readable only when every value it can produce is an object literal or nothing. */
function spreadFields(tokens: readonly Token[], start: number, end: number, site: Site): void {
  let found = false;
  for (let i = start; i < end; i++) {
    if (tokens[i].kind !== SyntaxKind.OpenBraceToken) continue;
    const previous = tokens[i - 1].kind;
    const isValue = i === start || previous === SyntaxKind.QuestionToken || previous === SyntaxKind.ColonToken
      || previous === SyntaxKind.AmpersandAmpersandToken || previous === SyntaxKind.OpenParenToken;
    if (isValue) { literalFields(tokens, i, site); found = true; }
    i = closing(tokens, i);
  }
  if (!found) site.dynamic.push(`...${textOf(tokens, start, end)}`);
}

/** The enclosing call of the token at `at`: its open parenthesis, or -1 outside a call's first argument. */
function enclosingFirstArgument(tokens: readonly Token[], at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const kind = tokens[i].kind;
    if (CLOSERS.has(kind)) depth++;
    else if (OPENERS.has(kind)) {
      if (depth === 0) return kind === SyntaxKind.OpenParenToken ? i : -1;
      depth--;
    }
  }
  return -1;
}

/** Value range of property `name` anywhere inside [start, end). */
function propertyValue(tokens: readonly Token[], start: number, end: number, name: string): [number, number] | null {
  for (let i = start; i < end; i++) {
    if (tokens[i].text === name && tokens[i + 1]?.kind === SyntaxKind.ColonToken
      && tokens[i - 1]?.kind !== SyntaxKind.DotToken) return [i + 2, Math.min(argumentEnd(tokens, i + 2), end)];
  }
  return null;
}

/** Fields assigned to a local object between its declaration and the request. */
function localObject(tokens: readonly Token[], name: string, before: number, site: Site): boolean {
  let declaration = -1;
  for (let i = before; i > 0; i--) {
    if (tokens[i].text === name && tokens[i + 1]?.kind === SyntaxKind.EqualsToken
      && [SyntaxKind.ConstKeyword, SyntaxKind.LetKeyword].includes(tokens[i - 1].kind)) { declaration = i; break; }
  }
  if (declaration < 0 || tokens[declaration + 2]?.kind !== SyntaxKind.OpenBraceToken) return false;
  // The declaration must still be in scope at the request: no block may close around it.
  let depth = 0;
  for (let i = declaration; i < before; i++) {
    if (OPENERS.has(tokens[i].kind)) depth++;
    else if (CLOSERS.has(tokens[i].kind) && --depth < 0) return false;
  }
  literalFields(tokens, declaration + 2, site);
  for (let i = closing(tokens, declaration + 2); i < before; i++) {
    if (tokens[i].text !== name || tokens[i - 1]?.kind === SyntaxKind.DotToken) continue;
    if (tokens[i + 1]?.kind === SyntaxKind.DotToken && tokens[i + 3]?.kind === SyntaxKind.EqualsToken) site.fields.push(tokens[i + 2].text);
    else if (tokens[i + 1]?.kind === SyntaxKind.OpenBracketToken) site.dynamic.push(textOf(tokens, i, closing(tokens, i + 1) + 1));
    else if (tokens[i + 1]?.kind !== SyntaxKind.DotToken) site.dynamic.push(`${name} passed on`);
  }
  return true;
}

/** Members of `type Name = { ... }`, or the strings of `type Name = "a" | "b"`. */
function typeFields(tokens: readonly Token[], name: string): string[] | null {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== SyntaxKind.TypeKeyword || tokens[i + 1]?.text !== name || tokens[i + 2]?.kind !== SyntaxKind.EqualsToken) continue;
    let cursor = i + 3;
    if (tokens[cursor].kind === SyntaxKind.OpenBraceToken) {
      const end = closing(tokens, cursor);
      // An intersection or union would add members this reader does not follow.
      if (tokens[end + 1]?.kind === SyntaxKind.AmpersandToken || tokens[end + 1]?.kind === SyntaxKind.BarToken) return null;
      const names: string[] = [];
      let depth = 0;
      for (let k = cursor + 1; k < end; k++) {
        const kind = tokens[k].kind;
        if (OPENERS.has(kind) || kind === SyntaxKind.LessThanToken) { if (depth === 0 && kind === SyntaxKind.OpenBracketToken && isMemberStart(tokens, k, cursor)) return null; depth++; }
        else if (CLOSERS.has(kind) || kind === SyntaxKind.GreaterThanToken) depth--;
        else if (depth === 0 && isMemberStart(tokens, k, cursor)) names.push(tokens[k].text);
      }
      return names;
    }
    const names: string[] = [];
    for (; cursor < tokens.length && tokens[cursor].kind !== SyntaxKind.SemicolonToken; cursor++) {
      if (tokens[cursor].kind === SyntaxKind.StringLiteral) names.push(tokens[cursor].value);
      else if (tokens[cursor].kind !== SyntaxKind.BarToken) return null;
    }
    return names;
  }
  return null;
}

const isMemberStart = (tokens: readonly Token[], at: number, open: number): boolean =>
  at === open + 1 || tokens[at - 1].kind === SyntaxKind.SemicolonToken || tokens[at - 1].kind === SyntaxKind.CommaToken;

/** Literals passed as the first argument of every call to `name`. */
function callFields(tokens: readonly Token[], name: string, site: Site): boolean {
  let calls = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text !== name || tokens[i + 1]?.kind !== SyntaxKind.OpenParenToken || tokens[i - 1]?.kind === SyntaxKind.DotToken) continue;
    calls++;
    if (tokens[i + 2]?.kind === SyntaxKind.OpenBraceToken) literalFields(tokens, i + 2, site);
    else site.problems.push(`${name}(${textOf(tokens, i + 2, argumentEnd(tokens, i + 2))}) does not pass an object literal`);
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
  for (const [file, source] of files) {
    if (!endpoints.some(endpoint => source.includes(endpoint.path))) continue;
    const code = transpilers[file.endsWith("x") ? "tsx" : "ts"].transformSync(source);
    const tokens = tokensOf(code, file, problems);
    for (let at = 0; at < tokens.length; at++) {
      if (!STRING_KINDS.has(tokens[at].kind)) continue;
      for (const endpoint of endpoints) {
        if (!new RegExp(`${endpoint.path}(?=[?"'\`]|\\$\\{|$)`).test(tokens[at].text)) continue;
        const key = `${endpoint.method} ${endpoint.path}`;
        // A template URL is one argument: step back to its head before looking for the call.
        const open = enclosingFirstArgument(tokens, at);
        const urlEnd = argumentEnd(tokens, at);
        if (open < 0) { detached.set(file, (detached.get(file) ?? 0) + 1); continue; }
        const callEnd = closing(tokens, open);
        const method = propertyValue(tokens, urlEnd, callEnd, "method");
        if (method === null) {
          // Without a method this is a GET unless the options come from somewhere else.
          const options = textOf(tokens, urlEnd + 1, callEnd);
          if (options && !options.startsWith("{")) problems.push(`${file}: ${key} request options are not an object literal: ${options.slice(0, 60)}`);
          else if (options) {
            const site: Site = { fields: [], dynamic: [], problems: [] };
            literalFields(tokens, urlEnd + 1, site);
            if (site.fields.includes("method")) problems.push(`${file}: ${key} method is not a literal`);
            if (site.dynamic.length) problems.push(`${file}: ${key} request options spread a variable: ${site.dynamic.join(", ")}`);
          }
          continue;
        }
        const methods = tokens.slice(...method).filter(token => token.kind === SyntaxKind.StringLiteral).map(token => token.value);
        if (methods.length === 0) { problems.push(`${file}: ${key} method is not a literal`); continue; }
        if (!methods.includes(endpoint.method)) continue;
        const site: Site = { fields: [], dynamic: [], problems: [] };
        const body = propertyValue(tokens, urlEnd, callEnd, "body");
        const value = body ? body[0] : -1;
        if (body === null || textOf(tokens, value, value + 4) !== "JSON.stringify(") {
          problems.push(`${file}: ${key} body is not JSON.stringify(...)`);
          continue;
        }
        const argument = value + 4;
        const argumentStop = argumentEnd(tokens, argument);
        if (tokens[argument].kind === SyntaxKind.OpenBraceToken && closing(tokens, argument) + 1 === argumentStop) literalFields(tokens, argument, site);
        else {
          const expression = textOf(tokens, argument, argumentStop);
          if (!(argumentStop === argument + 1 && localObject(tokens, expression, open, site))) site.dynamic.push(expression);
        }
        for (const expression of site.dynamic) {
          const entry = parameters.find(row => row.file === file && row.endpoint === key && row.expression === expression);
          if (!entry) { site.problems.push(`cannot list the fields of ${expression}`); continue; }
          used.add(entry);
          if (entry.source.kind === "calls") {
            if (!callFields(tokens, entry.source.name, site)) site.problems.push(`no call of ${entry.source.name}`);
          } else {
            const declared = files.get(entry.source.file);
            const members = declared === undefined ? null : typeFields(typeTokens(declared, entry.source.file, problems), entry.source.name);
            if (!members?.length) site.problems.push(`cannot read type ${entry.source.name} in ${entry.source.file}`);
            else site.fields.push(...members);
          }
        }
        for (const problem of site.problems) problems.push(`${file}: ${key} ${problem}`);
        const perField = found.get(key) ?? new Map<string, Set<string>>();
        found.set(key, perField);
        for (const field of site.fields) perField.set(field, (perField.get(field) ?? new Set()).add(file));
      }
    }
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

/** The scanner reads plain TypeScript; JSX text would unbalance it, so cut the file to its declarations. */
function typeTokens(source: string, file: string, problems: string[]): readonly Token[] {
  if (file.endsWith("x")) {
    problems.push(`${file}: a body type must live in a .ts file`);
    return [];
  }
  return tokensOf(source, file, problems);
}

/**
 * Which of `names` each module uses as data: an object key, a shorthand property, an assigned member or
 * a whole string literal. Prose, comments and longer strings do not count.
 */
export function scanNameUses(files: ReadonlyMap<string, string>, names: ReadonlySet<string>): {
  uses: ReadonlyMap<string, readonly string[]>;
  problems: readonly string[];
} {
  const problems: string[] = [];
  const uses = new Map<string, string[]>();
  for (const [file, source] of files) {
    const tokens = tokensOf(transpilers[file.endsWith("x") ? "tsx" : "ts"].transformSync(source), file, problems);
    const hits = new Set<string>();
    tokens.forEach((token, i) => {
      const isString = token.kind === SyntaxKind.StringLiteral;
      const name = isString ? token.value : token.text;
      if (!names.has(name)) return;
      const before = tokens[i - 1]?.kind;
      const after = tokens[i + 1]?.kind;
      const isKey = after === SyntaxKind.ColonToken && before !== SyntaxKind.QuestionToken;
      const isAssigned = before === SyntaxKind.DotToken && after === SyntaxKind.EqualsToken;
      const isShorthand = (before === SyntaxKind.OpenBraceToken || before === SyntaxKind.CommaToken)
        && (after === SyntaxKind.CommaToken || after === SyntaxKind.CloseBraceToken);
      if (isString || isKey || isAssigned || isShorthand) hits.add(name);
    });
    for (const name of hits) uses.set(name, [...(uses.get(name) ?? []), file].sort());
  }
  return { uses, problems };
}
