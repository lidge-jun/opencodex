/**
 * Token-level export, re-export, and import extractor for `scripts/check-unused-exports.ts`.
 * Backed by `scripts/lib/ts-lexer.ts` to handle generics, destructuring, dynamic imports, and JSDoc.
 */
import {
  matchingClose,
  tokenizeSource,
  unquoteToken,
  type CommentToken,
  type Token,
} from "./ts-lexer";

export interface ReexportEdge {
  /** Exported name exposed by the re-exporting module (`*` for `export * from`). */
  exported: string;
  /** Imported name requested from the target module (`*` for `export *` / `export * as ns`). */
  sourceName: string;
  /** Raw relative specifier written in the source. */
  specifier: string;
}

export interface ImportUse {
  specifier: string;
  /** Specific symbol names consumed, or `all = true` for `import * as ns` / opaque `import()`. */
  names: Set<string>;
  all: boolean;
}

export interface ModuleExportsAndImports {
  /** Exported symbol names declared locally (or exposed via explicit re-export). */
  exports: Set<string>;
  reexports: ReexportEdge[];
  imports: ImportUse[];
}

const PROMISE_METHODS = new Set(["then", "catch", "finally"]);
const OPEN_BRACKETS = new Set(["(", "[", "{"]);
const CLOSE_BRACKETS = new Set([")", "]", "}"]);
const STMT_START_KEYWORDS = new Set([
  "export",
  "import",
  "const",
  "let",
  "var",
  "function",
  "class",
  "type",
  "interface",
  "return",
  "if",
  "for",
  "while",
]);
const NAMED_DECL_KEYWORDS = new Set(["class", "interface", "type", "enum", "namespace", "module"]);

function isIdent(token: Token | undefined, value?: string): boolean {
  return token !== undefined && token.kind === "ident" && (value === undefined || token.value === value);
}

function isPunct(token: Token | undefined, value: string): boolean {
  return token !== undefined && token.kind === "punct" && token.value === value;
}

function adjustAngleClose(angle: number, punct: string): number {
  if (angle <= 0) return 0;
  if (punct === ">") return angle - 1;
  if (punct === ">>") return Math.max(0, angle - 2);
  if (punct === ">>>") return Math.max(0, angle - 3);
  return angle;
}

function addImportUse(map: Map<string, ImportUse>, specifier: string, names: readonly string[], all: boolean): void {
  if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return;
  let entry = map.get(specifier);
  if (!entry) {
    entry = { specifier, names: new Set(), all: false };
    map.set(specifier, entry);
  }
  if (all) entry.all = true;
  for (const name of names) entry.names.add(name);
}

function skipDefaultInitializer(tokens: readonly Token[], start: number, closeIndex: number): number {
  if (!isPunct(tokens[start], "=")) return start;
  let i = start + 1;
  let depth = 0;
  while (i < closeIndex) {
    const cur = tokens[i]!;
    if (cur.kind === "punct") {
      if (OPEN_BRACKETS.has(cur.value)) depth += 1;
      else if (CLOSE_BRACKETS.has(cur.value)) depth -= 1;
      else if (cur.value === "," && depth === 0) break;
    }
    i += 1;
  }
  return i;
}

function extractObjectPatternBindings(
  tokens: readonly Token[],
  openIndex: number,
  closeIndex: number,
  out: Set<string>,
): void {
  let i = openIndex + 1;
  while (i < closeIndex) {
    const tok = tokens[i]!;
    if (isPunct(tok, ",")) {
      i += 1;
      continue;
    }
    if (isPunct(tok, "...")) {
      if (isIdent(tokens[i + 1])) out.add(tokens[i + 1]!.value);
      i += 2;
      continue;
    }
    if (tok.kind !== "ident" && tok.kind !== "string" && tok.kind !== "number") {
      i += 1;
      continue;
    }
    if (isPunct(tokens[i + 1], ":")) {
      const bound = tokens[i + 2];
      if (isIdent(bound)) {
        out.add(bound!.value);
        i += 3;
      } else if (isPunct(bound, "{") || isPunct(bound, "[")) {
        const innerClose = matchingClose(tokens, i + 2);
        extractPatternBindings(tokens, i + 2, innerClose, out);
        i = innerClose + 1;
      } else {
        i += 2;
      }
    } else {
      if (tok.kind === "ident") out.add(tok.value);
      i += 1;
    }
    i = skipDefaultInitializer(tokens, i, closeIndex);
  }
}

function extractArrayPatternBindings(
  tokens: readonly Token[],
  openIndex: number,
  closeIndex: number,
  out: Set<string>,
): void {
  let i = openIndex + 1;
  while (i < closeIndex) {
    const tok = tokens[i]!;
    if (isPunct(tok, ",")) {
      i += 1;
      continue;
    }
    if (isPunct(tok, "...")) {
      if (isIdent(tokens[i + 1])) out.add(tokens[i + 1]!.value);
      i += 2;
      continue;
    }
    if (tok.kind === "ident") {
      out.add(tok.value);
      i += 1;
    } else if (isPunct(tok, "{") || isPunct(tok, "[")) {
      const innerClose = matchingClose(tokens, i);
      extractPatternBindings(tokens, i, innerClose, out);
      i = innerClose + 1;
    } else {
      i += 1;
    }
    i = skipDefaultInitializer(tokens, i, closeIndex);
  }
}

/** Extracts bound variable names from a destructuring pattern (`{ a, b: c = 1, ...rest }` or `[x, y]`). */
function extractPatternBindings(tokens: readonly Token[], openIndex: number, closeIndex: number, out: Set<string>): void {
  const openVal = tokens[openIndex]!.value;
  if (openVal === "{") extractObjectPatternBindings(tokens, openIndex, closeIndex, out);
  else if (openVal === "[") extractArrayPatternBindings(tokens, openIndex, closeIndex, out);
}

/** Parses `{ a, b as c, type D as E }` inside an import or export list. */
function parseNamedList(
  tokens: readonly Token[],
  openIndex: number,
  closeIndex: number,
): Array<{ imported: string; local: string }> {
  const items: Array<{ imported: string; local: string }> = [];
  let i = openIndex + 1;
  while (i < closeIndex) {
    if (tokens[i]!.kind === "punct" && tokens[i]!.value === ",") {
      i += 1;
      continue;
    }
    if (
      tokens[i]!.kind === "ident" &&
      tokens[i]!.value === "type" &&
      tokens[i + 1] &&
      (tokens[i + 1]!.kind === "ident" || tokens[i + 1]!.kind === "string") &&
      !(tokens[i + 1]!.kind === "ident" && tokens[i + 1]!.value === "as")
    ) {
      i += 1;
    }
    const first = tokens[i];
    if (!first) break;
    const imported = first.kind === "ident" ? first.value : first.kind === "string" ? unquoteToken(first) : null;
    if (!imported) {
      i += 1;
      continue;
    }
    i += 1;
    let local = imported;
    if (tokens[i]?.kind === "ident" && tokens[i]!.value === "as") {
      const aliasTok = tokens[i + 1];
      if (aliasTok) {
        const aliasName = aliasTok.kind === "ident" ? aliasTok.value : aliasTok.kind === "string" ? unquoteToken(aliasTok) : null;
        if (aliasName) local = aliasName;
      }
      i += 2;
    }
    items.push({ imported, local });
  }
  return items;
}

/** Parses destructured keys from `const { a, b: localB } = await import("./mod")`. */
function extractDestructuredObjectKeys(tokens: readonly Token[], openBrace: number, closeBrace: number): string[] {
  const keys: string[] = [];
  let i = openBrace + 1;
  let depth = 0;
  while (i < closeBrace) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === "(" || tok.value === "[" || tok.value === "{") {
        depth += 1;
        i += 1;
        continue;
      }
      if (tok.value === ")" || tok.value === "]" || tok.value === "}") {
        depth -= 1;
        i += 1;
        continue;
      }
      if (tok.value === "..." && depth === 0) return [];
      if (tok.value === "," && depth === 0) {
        i += 1;
        continue;
      }
    }
    if (depth === 0 && (tok.kind === "ident" || tok.kind === "string")) {
      const name = tok.kind === "ident" ? tok.value : unquoteToken(tok);
      if (name) keys.push(name);
      i += 1;
      while (i < closeBrace) {
        const cur = tokens[i]!;
        if (cur.kind === "punct") {
          if (cur.value === "(" || cur.value === "[" || cur.value === "{") depth += 1;
          else if (cur.value === ")" || cur.value === "]" || cur.value === "}") depth -= 1;
          else if (cur.value === "," && depth === 0) break;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return keys;
}

function scanJsdocTypeImports(comments: readonly CommentToken[], importMap: Map<string, ImportUse>): void {
  if (comments.length === 0) return;
  const jsdocImportRe = /\bimport\(\s*["']([^"']+)["']\s*\)\.([\w$]+)/g;
  for (const comment of comments) {
    if (!comment.text.includes("import(")) continue;
    for (const match of comment.text.matchAll(jsdocImportRe)) {
      addImportUse(importMap, match[1]!, [match[2]!], false);
    }
  }
}

/**
 * Returns true when `<` at `ltIndex` starts a generic type-parameter list for a
 * generic arrow function (`<T, U>(...) => ...`), i.e., balances cleanly to `>`
 * followed by `(` without crossing a `;`.
 */
function isGenericArrowOpen(tokens: readonly Token[], ltIndex: number): boolean {
  let depth = 0;
  let braceDepth = 0;
  for (let i = ltIndex; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === ";") return false;
      if (tok.value === "(" || tok.value === "[" || tok.value === "{") braceDepth += 1;
      else if (tok.value === ")" || tok.value === "]" || tok.value === "}") {
        if (braceDepth === 0) return false;
        braceDepth -= 1;
      } else if (braceDepth === 0 && tok.value === "<") {
        depth += 1;
      } else if (braceDepth === 0 && (tok.value === ">" || tok.value === ">>" || tok.value === ">>>")) {
        depth -= tok.value.length;
        if (depth <= 0) {
          return tokens[i + 1]?.kind === "punct" && tokens[i + 1]!.value === "(";
        }
      }
    }
  }
  return false;
}

function tryRecordMemberOrThenImport(
  tokens: readonly Token[],
  callIndex: number,
  close: number,
  spec: string,
  importMap: Map<string, ImportUse>,
): boolean {
  const tok = tokens[callIndex]!;
  // Case A1: `import("./mod").TypeName`, `require("./mod").prop`, or `import("./mod").then(({ a }) => ...)`.
  if (isPunct(tokens[close + 1], ".") && isIdent(tokens[close + 2])) {
    const prop = tokens[close + 2]!.value;
    if (!(tok.value === "import" && PROMISE_METHODS.has(prop))) {
      addImportUse(importMap, spec, [prop], false);
      return true;
    }
    if (prop === "then" && isPunct(tokens[close + 3], "(") && isPunct(tokens[close + 4], "(") && isPunct(tokens[close + 5], "{")) {
      const keys = extractDestructuredObjectKeys(tokens, close + 5, matchingClose(tokens, close + 5));
      if (keys.length > 0) {
        addImportUse(importMap, spec, keys, false);
        return true;
      }
    }
    addImportUse(importMap, spec, [], true);
    return true;
  }

  // Case A2: `(await import("./mod")).Foo`
  if (
    isPunct(tokens[close + 1], ")") &&
    isPunct(tokens[close + 2], ".") &&
    isIdent(tokens[close + 3]) &&
    !PROMISE_METHODS.has(tokens[close + 3]!.value)
  ) {
    addImportUse(importMap, spec, [tokens[close + 3]!.value], false);
    return true;
  }
  return false;
}

function findMatchingOpenBrace(tokens: readonly Token[], closeBrace: number): number {
  let depth = 0;
  for (let j = closeBrace; j >= 0; j -= 1) {
    if (isPunct(tokens[j], "}")) depth += 1;
    else if (isPunct(tokens[j], "{")) {
      depth -= 1;
      if (depth === 0) return j;
    }
  }
  return -1;
}

function tryRecordDestructuredImport(
  tokens: readonly Token[],
  callIndex: number,
  spec: string,
  importMap: Map<string, ImportUse>,
): boolean {
  // Case B: `const { a, b } = [await] import("./mod")` (exclude TS `: { a: T } =`).
  let eqIdx = callIndex - 1;
  if (isIdent(tokens[eqIdx], "await")) eqIdx -= 1;
  if (!isPunct(tokens[eqIdx], "=") || !isPunct(tokens[eqIdx - 1], "}")) return false;
  const openObj = findMatchingOpenBrace(tokens, eqIdx - 1);
  if (openObj === -1 || isPunct(tokens[openObj - 1], ":")) return false;
  const keys = extractDestructuredObjectKeys(tokens, openObj, eqIdx - 1);
  if (keys.length === 0) return false;
  addImportUse(importMap, spec, keys, false);
  return true;
}

function recordDynamicImport(
  tokens: readonly Token[],
  callIndex: number,
  importMap: Map<string, ImportUse>,
): void {
  const open = callIndex + 1;
  const close = matchingClose(tokens, open);
  const specTok = tokens[open + 1];
  const spec = specTok ? unquoteToken(specTok) : null;
  if (!spec || close >= tokens.length) return;
  if (tryRecordMemberOrThenImport(tokens, callIndex, close, spec, importMap)) return;
  if (tryRecordDestructuredImport(tokens, callIndex, spec, importMap)) return;
  addImportUse(importMap, spec, [], true);
}

function skipTypeAnnotation(tokens: readonly Token[], colonIndex: number): number {
  let cur = colonIndex + 1;
  let td = 0;
  let tAngle = 0;
  while (cur < tokens.length) {
    const t = tokens[cur]!;
    if (t.kind === "punct") {
      if (OPEN_BRACKETS.has(t.value)) td += 1;
      else if (CLOSE_BRACKETS.has(t.value)) {
        if (td === 0) break;
        td -= 1;
      } else if (td === 0 && t.value === "<") tAngle += 1;
      else if (td === 0 && tAngle > 0 && (t.value === ">" || t.value === ">>" || t.value === ">>>")) {
        tAngle = adjustAngleClose(tAngle, t.value);
      } else if (td === 0 && tAngle === 0 && (t.value === "=" || t.value === ";" || t.value === ",")) {
        break;
      }
    }
    cur += 1;
  }
  return cur;
}

function canOpenGenericAngle(tokens: readonly Token[], cur: number): boolean {
  const before = tokens[cur - 1];
  return (
    isIdent(before) ||
    isPunct(before, ">") ||
    isPunct(before, ")") ||
    isGenericArrowOpen(tokens, cur)
  );
}

function skipInitializerToNextDeclarator(
  tokens: readonly Token[],
  start: number,
  targetLine: number,
): { next: number; hasComma: boolean } {
  let cur = start;
  let depth = 0;
  let angle = 0;
  while (cur < tokens.length) {
    const t = tokens[cur]!;
    if (t.kind === "punct") {
      if (OPEN_BRACKETS.has(t.value)) depth += 1;
      else if (CLOSE_BRACKETS.has(t.value)) {
        if (depth === 0) break;
        depth -= 1;
      } else if (depth === 0 && t.value === "<" && canOpenGenericAngle(tokens, cur)) {
        angle += 1;
      } else if (depth === 0 && angle > 0 && (t.value === ">" || t.value === ">>" || t.value === ">>>")) {
        angle = adjustAngleClose(angle, t.value);
      } else if (depth === 0 && t.value === ";") break;
      else if (depth === 0 && angle === 0 && t.value === ",") return { next: cur + 1, hasComma: true };
    } else if (depth === 0 && angle === 0 && t.kind === "ident" && t.line > targetLine && STMT_START_KEYWORDS.has(t.value)) {
      break;
    }
    cur += 1;
  }
  return { next: cur, hasComma: false };
}

function collectExportedVariables(tokens: readonly Token[], startIndex: number, exports: Set<string>): void {
  let cur = startIndex;
  while (cur < tokens.length) {
    const target = tokens[cur];
    if (!target) break;
    if (target.kind === "ident") {
      exports.add(target.value);
      cur += 1;
    } else if (isPunct(target, "{") || isPunct(target, "[")) {
      const close = matchingClose(tokens, cur);
      extractPatternBindings(tokens, cur, close, exports);
      cur = close + 1;
    } else {
      break;
    }
    if (isPunct(tokens[cur], ":")) cur = skipTypeAnnotation(tokens, cur);
    const after = skipInitializerToNextDeclarator(tokens, cur, target.line);
    if (!after.hasComma) break;
    cur = after.next;
  }
}

function parseStaticImport(tokens: readonly Token[], startIndex: number, importMap: Map<string, ImportUse>): number {
  let c = startIndex + 1;
  if (isIdent(tokens[c], "type")) c += 1;
  if (tokens[c]?.kind === "string") return startIndex;

  const names: string[] = [];
  let all = false;
  if (isIdent(tokens[c]) && tokens[c]!.value !== "from") {
    names.push("default");
    c += 1;
    if (isPunct(tokens[c], ",")) c += 1;
  }
  if (isPunct(tokens[c], "*")) {
    all = true;
    c += 1;
    if (isIdent(tokens[c], "as")) c += 2;
  } else if (isPunct(tokens[c], "{")) {
    const close = matchingClose(tokens, c);
    for (const item of parseNamedList(tokens, c, close)) names.push(item.imported);
    c = close + 1;
  }
  if (isIdent(tokens[c], "from") && tokens[c + 1]?.kind === "string") {
    const spec = unquoteToken(tokens[c + 1]!);
    if (spec) addImportUse(importMap, spec, names, all);
    return c + 1;
  }
  return startIndex;
}

function parseExportStar(
  tokens: readonly Token[],
  starIndex: number,
  exports: Set<string>,
  reexports: ReexportEdge[],
): number {
  let c = starIndex + 1;
  let ns: string | null = null;
  if (isIdent(tokens[c], "as") && isIdent(tokens[c + 1])) {
    ns = tokens[c + 1]!.value;
    c += 2;
  }
  if (!isIdent(tokens[c], "from") || tokens[c + 1]?.kind !== "string") return starIndex;
  const spec = unquoteToken(tokens[c + 1]!);
  if (spec) {
    if (ns) {
      exports.add(ns);
      reexports.push({ exported: ns, sourceName: "*", specifier: spec });
    } else {
      reexports.push({ exported: "*", sourceName: "*", specifier: spec });
    }
  }
  return c + 1;
}

function parseExportBraces(
  tokens: readonly Token[],
  openBrace: number,
  exports: Set<string>,
  reexports: ReexportEdge[],
): number {
  const close = matchingClose(tokens, openBrace);
  const items = parseNamedList(tokens, openBrace, close);
  const afterClose = close + 1;
  if (isIdent(tokens[afterClose], "from") && tokens[afterClose + 1]?.kind === "string") {
    const spec = unquoteToken(tokens[afterClose + 1]!);
    if (spec) {
      for (const item of items) {
        exports.add(item.local);
        reexports.push({ exported: item.local, sourceName: item.imported, specifier: spec });
      }
    }
    return afterClose + 1;
  }
  for (const item of items) exports.add(item.local);
  return close;
}

function parseExportDeclaration(tokens: readonly Token[], declIndex: number, exports: Set<string>): void {
  const decl = tokens[declIndex];
  if (!isIdent(decl)) return;
  if (decl!.value === "function") {
    const nameIdx = isPunct(tokens[declIndex + 1], "*") ? declIndex + 2 : declIndex + 1;
    if (isIdent(tokens[nameIdx])) exports.add(tokens[nameIdx]!.value);
  } else if (NAMED_DECL_KEYWORDS.has(decl!.value)) {
    if (isIdent(tokens[declIndex + 1])) exports.add(tokens[declIndex + 1]!.value);
  } else if (decl!.value === "const" && isIdent(tokens[declIndex + 1], "enum")) {
    if (isIdent(tokens[declIndex + 2])) exports.add(tokens[declIndex + 2]!.value);
  } else if (decl!.value === "const" || decl!.value === "let" || decl!.value === "var") {
    collectExportedVariables(tokens, declIndex + 1, exports);
  }
}

function parseTopLevelExport(
  tokens: readonly Token[],
  startIndex: number,
  exports: Set<string>,
  reexports: ReexportEdge[],
): number {
  let c = startIndex + 1;
  if (isIdent(tokens[c], "declare")) c += 1;
  const next = tokens[c];
  if (!next) return startIndex;
  if (isIdent(next, "default")) {
    exports.add("default");
    return startIndex;
  }
  if (isIdent(next, "type") && (isPunct(tokens[c + 1], "*") || isPunct(tokens[c + 1], "{"))) c += 1;
  if (isPunct(tokens[c], "*")) return parseExportStar(tokens, c, exports, reexports);
  if (isPunct(tokens[c], "{")) return parseExportBraces(tokens, c, exports, reexports);
  if (isIdent(next, "async") || isIdent(next, "abstract")) c += 1;
  parseExportDeclaration(tokens, c, exports);
  return startIndex;
}

/** Parses exports, re-exports, and imports from one TypeScript/JavaScript source file. */
export function analyzeModule(path: string, source: string): ModuleExportsAndImports {
  const lex = tokenizeSource(source, { jsx: path.endsWith(".tsx") || path.endsWith(".jsx") });
  const { tokens, comments } = lex;
  const exports = new Set<string>();
  const reexports: ReexportEdge[] = [];
  const importMap = new Map<string, ImportUse>();

  scanJsdocTypeImports(comments, importMap);

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === "{") braceDepth += 1;
      else if (tok.value === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === "(") parenDepth += 1;
      else if (tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === "[") bracketDepth += 1;
      else if (tok.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }

    const isProp = isPunct(tokens[i - 1], ".") || isPunct(tokens[i - 1], "?.");
    if (!isProp && (tok.value === "import" || tok.value === "require") && isPunct(tokens[i + 1], "(")) {
      recordDynamicImport(tokens, i, importMap);
      continue;
    }

    const atTopLevel = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
    if (!atTopLevel || isProp || tok.kind !== "ident") continue;

    if (tok.value === "import") i = parseStaticImport(tokens, i, importMap);
    else if (tok.value === "export") i = parseTopLevelExport(tokens, i, exports, reexports);
  }

  return { exports, reexports, imports: [...importMap.values()] };
}
