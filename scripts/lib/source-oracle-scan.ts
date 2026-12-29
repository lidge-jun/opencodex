/**
 * Lexical + local-binding detector for test files reading `src/` or `gui/src/` as text.
 *
 * Scans comment-stripped and string-masked views produced by `source-scan.ts` so
 * commented-out calls and string-literal test fixtures never false-positive, while
 * catching direct reads, local path bindings, array/object/test.each tables,
 * directory/glob walks, local read wrappers, and legacy source-reading helper calls.
 */
import { posix } from "node:path";
import { scanSource } from "./source-scan";

export interface SourceOracleHit {
  line: number;
  snippet: string;
}

export interface FileOracleScan {
  path: string;
  reads: number;
  hits: SourceOracleHit[];
}

const LEGACY_ORACLE_HELPER_CALLS = new Set([
  "readResponsesCoreModule",
  "readResponsesCoreSource",
  "launcherServiceSource",
]);

const QUICK_PREFILTER_RE =
  /\b(?:readFileSync|readFile|Bun\.file|readResponsesCoreModule|readResponsesCoreSource|launcherServiceSource)\b/;

type PathAnchor = "repo" | "fileDir" | "guiDir" | "src";

interface WrapperMeta {
  anchor: PathAnchor;
  paramIndex: number;
  bodyRange: [number, number];
  exported: boolean;
}

interface BindingContext {
  relFilePath: string;
  repoRootVars: Set<string>;
  guiRootVars: Set<string>;
  srcPathVars: Map<string, number>;
  srcCollectionVars: Set<string>;
  srcLoopVars: Map<string, Array<[number, number]>>;
  wrappers: Map<string, WrapperMeta>;
}

function recordSrcPathVar(ctx: BindingContext, name: string, offset: number): void {
  const prev = ctx.srcPathVars.get(name);
  if (prev === undefined || offset < prev) ctx.srcPathVars.set(name, offset);
}

function recordResolvedBinding(ctx: BindingContext, name: string, resolved: string | null, offset: number): void {
  if (resolved === "." || resolved === "") ctx.repoRootVars.add(name);
  else if (resolved === "gui") ctx.guiRootVars.add(name);
  else if (resolved && isRepoSourceNormalized(resolved)) recordSrcPathVar(ctx, name, offset);
}

function lineAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function closingBracket(masked: string, openIndex: number, openCode: number, closeCode: number, maxLen = 16000): number {
  let depth = 0;
  const limit = Math.min(masked.length, openIndex + maxLen);
  for (let i = openIndex; i < limit; i += 1) {
    const ch = masked.charCodeAt(i);
    if (ch === openCode) depth += 1;
    else if (ch === closeCode && (depth -= 1) === 0) return i;
  }
  return -1;
}

function splitTopLevelArgs(argsText: string): string[] {
  const parts: string[] = [];
  let depth = 0, quote = 0, start = 0;
  for (let i = 0; i < argsText.length; i += 1) {
    const ch = argsText.charCodeAt(i);
    if (quote !== 0) { if (ch === 92) i += 1; else if (ch === quote) quote = 0; continue; }
    if (ch === 34 || ch === 39 || ch === 96) { quote = ch; continue; }
    if (ch === 40 || ch === 91 || ch === 123) depth += 1;
    else if (ch === 41 || ch === 93 || ch === 125) depth -= 1;
    else if (ch === 44 && depth === 0) { parts.push(argsText.slice(start, i).trim()); start = i + 1; }
  }
  const tail = argsText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function callArgsSlice(masked: string, stripped: string, openParenIndex: number): { args: string[]; closeIndex: number } | null {
  const closeIndex = closingBracket(masked, openParenIndex, 40, 41);
  if (closeIndex === -1) return null;
  return { args: splitTopLevelArgs(stripped.slice(openParenIndex + 1, closeIndex)), closeIndex };
}

function unquoteSimple(expr: string): string | null {
  const trimmed = expr.trim();
  if (trimmed.length < 2) return null;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    const inner = trimmed.slice(1, -1);
    if (inner.includes(first) && !inner.includes(`\\${first}`)) return null;
    return inner;
  }
  if (first === "`" && last === "`") {
    return trimmed.slice(1, -1).replace(/\$\{[^}]*\}/g, "*");
  }
  return null;
}

export function isRepoSourceNormalized(normalized: string): boolean {
  const clean = normalized.replace(/^\.\//, "");
  return clean === "src" || clean.startsWith("src/") || clean === "gui/src" || clean.startsWith("gui/src/");
}

function isSrcLiteral(raw: string, relFilePath: string): boolean {
  const norm = raw.trim().replace(/\\/g, "/");
  if (!norm) return false;
  if (isRepoSourceNormalized(posix.normalize(norm))) return true;
  return isRepoSourceNormalized(posix.normalize(posix.join(posix.dirname(relFilePath), norm)));
}

function resolveAnchored(relFilePath: string, rawPath: string, anchor: PathAnchor): string | null {
  const cleaned = rawPath.trim().replace(/\\/g, "/");
  if (!cleaned) return null;
  if (anchor === "src") return `src/${cleaned}`;
  if (anchor === "repo") return posix.normalize(cleaned);
  if (anchor === "guiDir") return posix.normalize(posix.join("gui", cleaned));
  return posix.normalize(posix.join(posix.dirname(relFilePath), cleaned));
}

function isActiveLoopVar(name: string, offset: number, ctx: BindingContext): boolean {
  const ranges = ctx.srcLoopVars.get(name);
  return ranges ? ranges.some(([start, end]) => offset >= start && offset <= end) : false;
}

function isSrcIdent(expr: string, offset: number, ctx: BindingContext): boolean {
  const declAt = ctx.srcPathVars.get(expr);
  if ((declAt !== undefined && offset >= declAt) || isActiveLoopVar(expr, offset, ctx)) return true;
  const member = /^([A-Za-z_$][\w$]*)\.[A-Za-z_$][\w$]*$/.exec(expr);
  return member !== null && isActiveLoopVar(member[1]!, offset, ctx);
}

function isRepoRootExpr(expr: string, ctx: BindingContext): boolean {
  return expr === "repoRoot()" || expr === "process.cwd()" || ctx.repoRootVars.has(expr);
}

function templateResolvesToSource(
  tpl: string,
  anchor: PathAnchor | null,
  offset: number,
  ctx: BindingContext,
): boolean {
  if (!tpl.startsWith("`") || !tpl.endsWith("`")) return false;
  const body = tpl.slice(1, -1);
  const firstInterp = body.indexOf("${");
  if (firstInterp === -1) return false;
  const prefix = body.slice(0, firstInterp);
  const closeBrace = body.indexOf("}", firstInterp + 2);
  if (closeBrace === -1) return false;
  const inner = body.slice(firstInterp + 2, closeBrace).trim();

  if (anchor) {
    const resolvedPrefix = (
      prefix ? resolveAnchored(ctx.relFilePath, prefix, anchor) : anchor === "repo" ? "." : null
    )?.replace(/\/+$/, "") ?? null;
    if (resolvedPrefix && isRepoSourceNormalized(resolvedPrefix)) return true;
    if (
      (resolvedPrefix === "." || resolvedPrefix === "gui" || resolvedPrefix === "")
      && (isSrcIdent(inner, offset, ctx) || exprResolvesToRepoSource(inner, offset, ctx))
    ) {
      return true;
    }
    return false;
  }

  // Standalone template `${rootVar}/src/...` or `${srcDir}/...`
  if (prefix === "" && body[closeBrace + 1] === "/") {
    const restRaw = body.slice(closeBrace + 2);
    const rest = restRaw.replace(/\$\{[^}]*\}/g, "*");
    if (isSrcIdent(inner, offset, ctx)) return true;
    if (isRepoRootExpr(inner, ctx)) {
      if (isRepoSourceNormalized(rest)) return true;
      const innerVar = /^\$\{([^}]+)\}$/.exec(restRaw);
      if (innerVar && isSrcIdent(innerVar[1]!.trim(), offset, ctx)) return true;
    }
    if (ctx.guiRootVars.has(inner) && isRepoSourceNormalized(posix.join("gui", rest))) return true;
  }
  return false;
}

function exprResolvesToRepoSource(expr: string, offset: number, ctx: BindingContext): boolean {
  const trimmed = expr.trim();
  if (!trimmed) return false;
  if (isSrcIdent(trimmed, offset, ctx)) return true;

  if (trimmed.startsWith("`") && trimmed.endsWith("`") && templateResolvesToSource(trimmed, null, offset, ctx)) {
    return true;
  }

  const literal = unquoteSimple(trimmed);
  if (literal !== null) return isSrcLiteral(literal, ctx.relFilePath);

  const repoPathMatch = /^repoPath\s*\(([\s\S]*)\)$/.exec(trimmed);
  if (repoPathMatch) {
    const args = splitTopLevelArgs(repoPathMatch[1]!);
    const segments: string[] = [];
    for (const arg of args) {
      const lit = unquoteSimple(arg);
      if (lit !== null) segments.push(lit);
      else if (isSrcIdent(arg, offset, ctx)) return true;
      else {
        const spreadSplit = /^\.\.\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\.split\(/.exec(arg);
        if (spreadSplit && isSrcIdent(spreadSplit[1]!, offset, ctx)) return true;
        break;
      }
    }
    return segments.length > 0 && isRepoSourceNormalized(posix.normalize(segments.join("/")));
  }

  const urlMatch = /^new\s+URL\s*\(([\s\S]*)\)$/.exec(trimmed);
  if (urlMatch) {
    const args = splitTopLevelArgs(urlMatch[1]!);
    if (args.length < 2) return false;
    const baseExpr = args[1]!.trim();
    const firstArg = args[0]!.trim();
    let anchor: PathAnchor | null = null;
    if (baseExpr === "import.meta.url") anchor = "fileDir";
    else if (isRepoRootExpr(baseExpr, ctx) || /pathToFileURL\s*\(\s*(?:repoRoot|process\.cwd)/.test(baseExpr)) anchor = "repo";
    else if (ctx.guiRootVars.has(baseExpr)) anchor = "guiDir";
    else if (isSrcIdent(baseExpr, offset, ctx)) return true;
    if (!anchor) return false;
    if (firstArg.startsWith("`") && templateResolvesToSource(firstArg, anchor, offset, ctx)) return true;
    const firstLit = unquoteSimple(firstArg);
    if (firstLit !== null) {
      const resolved = resolveAnchored(ctx.relFilePath, firstLit, anchor);
      return resolved !== null && isRepoSourceNormalized(resolved);
    }
    const concatLit = /^["'`]([^"'`]+)["'`]\s*\+\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)/.exec(firstArg);
    if (concatLit) {
      const resolved = resolveAnchored(ctx.relFilePath, concatLit[1]!, anchor);
      if (resolved && isRepoSourceNormalized(resolved)) return true;
      if ((resolved === "." || resolved === "gui") && isSrcIdent(concatLit[2]!, offset, ctx)) return true;
    }
    return isSrcIdent(firstArg, offset, ctx);
  }

  const futpMatch = /^fileURLToPath\s*\(([\s\S]*)\)$/.exec(trimmed);
  if (futpMatch) return exprResolvesToRepoSource(futpMatch[1]!, offset, ctx);

  const joinMatch = /^(?:(?:path|posix)\.)?(?:join|resolve)\s*\(([\s\S]*)\)$/.exec(trimmed);
  if (joinMatch) {
    const args = splitTopLevelArgs(joinMatch[1]!);
    if (args.length < 2) return false;
    const base = args[0]!.trim();
    if (isSrcIdent(base, offset, ctx)) return true;
    let anchor: PathAnchor | null = null;
    if (isRepoRootExpr(base, ctx)) anchor = "repo";
    else if (base === "import.meta.dir" || base === "__dirname") anchor = "fileDir";
    else if (ctx.guiRootVars.has(base)) anchor = "guiDir";
    else if (/^repoPath\s*\(/.test(base) && exprResolvesToRepoSource(base, offset, ctx)) return true;
    if (!anchor) return false;
    const segments: string[] = [];
    for (const arg of args.slice(1)) {
      const lit = unquoteSimple(arg);
      if (lit !== null) segments.push(lit);
      else if (isSrcIdent(arg, offset, ctx)) return true;
      else break;
    }
    if (segments.length === 0) return false;
    const resolved = resolveAnchored(ctx.relFilePath, segments.join("/"), anchor);
    return resolved !== null && isRepoSourceNormalized(resolved);
  }

  const concatRepo = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?(?:\(\))?)\s*\+\s*["'`]\/?([^"'`]*)["'`](?:\s*\+\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?))?/.exec(trimmed);
  if (concatRepo) {
    const lhs = concatRepo[1]!;
    if (isSrcIdent(lhs, offset, ctx)) return true;
    if (isRepoRootExpr(lhs, ctx)) {
      if (isRepoSourceNormalized(concatRepo[2]!)) return true;
      if (concatRepo[3] && isSrcIdent(concatRepo[3], offset, ctx)) return true;
    }
  }

  if (trimmed.endsWith(".pathname")) {
    return exprResolvesToRepoSource(trimmed.slice(0, -".pathname".length), offset, ctx);
  }
  return false;
}

function detectWrapperAnchor(body: string, param: string, ctx: BindingContext): PathAnchor | null {
  const readRe = /(?:\bBun\.file|\b(?:fs|fsPromises|promises)?\.?readFileSync|\b(?:fs|fsPromises|promises)?\.?readFile)\s*\(/g;
  const p = escapeRe(param);
  const paramTokenRe = new RegExp(`(?:^|\\.\\.\\.|[^.\\w$])${p}(?![\\w$])`);
  let rm: RegExpExecArray | null;
  while ((rm = readRe.exec(body)) !== null) {
    const open = rm.index + rm[0].length - 1;
    const close = closingBracket(body, open, 40, 41, 1000);
    if (close === -1) continue;
    const arg0 = splitTopLevelArgs(body.slice(open + 1, close))[0]?.trim() ?? "";
    if (!arg0) continue;
    // Check that the read call's path argument actually uses `param` (or a local variable derived from it).
    const usesParam = paramTokenRe.test(arg0)
      || (/^[A-Za-z_$][\w$]*$/.test(arg0) && new RegExp(`\\b(?:const|let)\\s+${escapeRe(arg0)}\\b[^;\n]*${p}`).test(body));
    if (!usesParam) continue;
    const expr = paramTokenRe.test(arg0) ? arg0 : body;
    if (/\brepoPath\s*\(\s*["'`](?:gui\/)?src["'`]\s*,/.test(expr)) return "src";
    if (/\b(?:join|resolve)\s*\(\s*(?:repoRoot(?:\(\))?|process\.cwd\(\)|import\.meta\.dir|__dirname)\s*,\s*(?:["'`]\.\.["'`]\s*,\s*)?["'`](?:gui\/)?src["'`]/.test(expr)) {
      return "src";
    }
    for (const srcVar of ctx.srcPathVars.keys()) {
      if (new RegExp(`\\b(?:join|resolve)\\s*\\(\\s*${escapeRe(srcVar)}\\s*,\\s*${p}\\b`).test(expr)) return "src";
    }
    if (new RegExp(`\\brepoPath\\s*\\(\\s*(?:\\.\\.\\.)?${p}\\b`).test(expr)) return "repo";
    if (new RegExp(`\\b(?:join|resolve)\\s*\\(\\s*(?:repoRoot|process\\.cwd)\\s*\\(\\s*\\)\\s*,\\s*${p}\\b`).test(expr)) return "repo";
    for (const rv of ctx.repoRootVars) {
      const r = escapeRe(rv);
      if (new RegExp(`\\b(?:join|resolve)\\s*\\(\\s*${r}\\s*,\\s*${p}\\b`).test(expr)) return "repo";
      if (new RegExp(`\\bnew\\s+URL\\s*\\(\\s*${p}\\s*,\\s*${r}\\b`).test(expr)) return "repo";
    }
    if (new RegExp(`\\bnew\\s+URL\\s*\\(\\s*${p}\\s*,\\s*import\\.meta\\.url\\b`).test(expr)) return "fileDir";
    if (new RegExp(`\\b(?:join|resolve)\\s*\\(\\s*(?:import\\.meta\\.dir|__dirname)\\s*,\\s*${p}\\b`).test(expr)) return "fileDir";
    if (arg0 === param) return "repo";
  }
  return null;
}

function findWrapperParam(body: string, paramsText: string, ctx: BindingContext): { anchor: PathAnchor; paramIndex: number } | null {
  const params = splitTopLevelArgs(paramsText);
  for (let idx = 0; idx < params.length; idx += 1) {
    const m = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(params[idx]!.trim());
    if (!m) continue;
    const anchor = detectWrapperAnchor(body, m[1]!, ctx);
    if (anchor) return { anchor, paramIndex: idx };
  }
  return null;
}

function containerHasSrcStrings(body: string, relFilePath: string): boolean {
  const strRe = /["'`]([^"'`\n]+)["'`]/g;
  let m: RegExpExecArray | null;
  while ((m = strRe.exec(body)) !== null) {
    if (isSrcLiteral(m[1]!, relFilePath)) return true;
  }
  return false;
}

function isSrcIteratorExpr(iterExpr: string, offset: number, ctx: BindingContext): boolean {
  const trimmed = iterExpr.trim().replace(/\s+as\s+const\s*$/, "").trim();
  if (ctx.srcCollectionVars.has(trimmed)) return true;
  const entriesMatch = /^Object\.(?:entries|keys|values)\s*\(\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(trimmed);
  if (entriesMatch && ctx.srcCollectionVars.has(entriesMatch[1]!)) return true;
  if (/\b(?:new\s+(?:Bun\.)?Glob)\s*\(\s*["'`](?:(?:\.\.\/)*)(?:gui\/)?src(?:\/|\b)/.test(trimmed)) return true;
  const globScan = /\bscan(?:Sync)?\s*\(\s*(?:\{\s*cwd\s*:\s*)?([^,)}]+)/.exec(trimmed);
  if (globScan && exprResolvesToRepoSource(globScan[1]!, offset, ctx)) return true;
  const readdirMatch = /\breaddir(?:Sync)?\s*\(\s*([^,)]+)/.exec(trimmed);
  if (readdirMatch) {
    const target = readdirMatch[1]!.trim();
    if (exprResolvesToRepoSource(target, offset, ctx)) return true;
    const rp = /^repoPath\s*\(\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(target);
    if (rp && (ctx.srcCollectionVars.has(rp[1]!) || isActiveLoopVar(rp[1]!, offset, ctx))) return true;
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.startsWith("...")) return isSrcIteratorExpr(inner.slice(3), offset, ctx);
    return containerHasSrcStrings(inner, ctx.relFilePath);
  }
  const walkCall = /^[A-Za-z_$][\w$]*\s*\(([^)]+)\)$/.exec(trimmed);
  if (walkCall) {
    return splitTopLevelArgs(walkCall[1]!).some((a) => exprResolvesToRepoSource(a, offset, ctx));
  }
  return false;
}

function recordLoopVar(ctx: BindingContext, name: string, range: [number, number]): void {
  const list = ctx.srcLoopVars.get(name);
  if (list) list.push(range);
  else ctx.srcLoopVars.set(name, [range]);
}

function scopeAfterHeader(masked: string, afterParen: number): [number, number] {
  let j = afterParen;
  while (j < masked.length && /\s/.test(masked[j]!)) j += 1;
  if (masked.charCodeAt(j) === 123) {
    const close = closingBracket(masked, j, 123, 125, 40000);
    if (close !== -1) return [j, close + 1];
  }
  const semi = masked.indexOf(";", j);
  const nl = masked.indexOf("\n", j);
  const end = semi !== -1 && (nl === -1 || semi < nl) ? semi + 1 : nl !== -1 ? nl : masked.length;
  return [j, end];
}

function extractBindingNames(lhs: string): string[] {
  const names: string[] = [];
  for (const m of lhs.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const id = m[0];
    if (id !== "const" && id !== "let" && id !== "var" && id !== "async") names.push(id);
  }
  return names;
}

function collectBindings(masked: string, stripped: string, relFilePath: string): BindingContext {
  const ctx: BindingContext = {
    relFilePath,
    repoRootVars: new Set(["repoRoot"]),
    guiRootVars: new Set(),
    srcPathVars: new Map(),
    srcCollectionVars: new Set(),
    srcLoopVars: new Map(),
    wrappers: new Map(),
  };

  const declRe = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*([^;\n]+)/g;
  const containerRe = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*([\[{])/g;
  const forOfRe = /\bfor\s*(?:await\s*)?\(\s*(?:const|let)\s+([^)]+?)\s+of\s+/g;

  for (let pass = 0; pass < 3; pass += 1) {
    const beforeSize = ctx.repoRootVars.size + ctx.guiRootVars.size + ctx.srcPathVars.size + ctx.srcCollectionVars.size + ctx.srcLoopVars.size;
    declRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = declRe.exec(masked)) !== null) {
      const name = match[1]!;
      const rhsStart = match.index + match[0].indexOf("=") + 1;
      const rhs = stripped.slice(rhsStart, match.index + match[0].length).trim();

      if (/^(?:repoRoot|process\.cwd)\s*\(\s*\)$/.test(rhs) || /^pathToFileURL\s*\(\s*(?:repoRoot|process\.cwd)\s*\(\s*\)/.test(rhs)) {
        ctx.repoRootVars.add(name);
        continue;
      }

      const dirResolve = /^(?:(?:path|posix)\.)?(?:join|resolve)\s*\(\s*(?:import\.meta\.dir|__dirname)\s*,\s*([^)]+)\)$/.exec(rhs);
      if (dirResolve) {
        const segs = splitTopLevelArgs(dirResolve[1]!).map(unquoteSimple);
        if (segs.every((s): s is string => s !== null)) {
          recordResolvedBinding(ctx, name, resolveAnchored(relFilePath, segs.join("/"), "fileDir"), match.index);
        }
        continue;
      }

      const urlRoot = /^(?:fileURLToPath\s*\(\s*)?new\s+URL\s*\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)\s*\)?$/.exec(rhs);
      if (urlRoot) {
        recordResolvedBinding(ctx, name, resolveAnchored(relFilePath, urlRoot[1]!, "fileDir"), match.index);
        continue;
      }

      if (exprResolvesToRepoSource(rhs, match.index, ctx)) { recordSrcPathVar(ctx, name, match.index); continue; }
      if (isSrcIteratorExpr(rhs, match.index, ctx)) { ctx.srcCollectionVars.add(name); continue; }
      if (/\bgit.*ls-files/.test(rhs)) {
        for (const col of ctx.srcCollectionVars) {
          if (new RegExp(`(?<![-\\w$])${escapeRe(col)}(?![-\\w$])`).test(rhs)) ctx.srcCollectionVars.add(name);
        }
      }
      if (/matchAll\s*\(\s*\/[^/]*src\\\//.test(rhs)) ctx.srcCollectionVars.add(name);
    }

    containerRe.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = containerRe.exec(masked)) !== null) {
      const openIdx = cm.index + cm[0].length - 1;
      const isArr = cm[2] === "[";
      const closeIdx = closingBracket(masked, openIdx, isArr ? 91 : 123, isArr ? 93 : 125, 16000);
      if (closeIdx !== -1 && containerHasSrcStrings(stripped.slice(openIdx + 1, closeIdx), relFilePath)) {
        ctx.srcCollectionVars.add(cm[1]!);
      }
    }

    forOfRe.lastIndex = 0;
    let fm: RegExpExecArray | null;
    while ((fm = forOfRe.exec(masked)) !== null) {
      const openParen = masked.indexOf("(", fm.index);
      const closeParen = closingBracket(masked, openParen, 40, 41);
      if (closeParen === -1) continue;
      const iterExpr = stripped.slice(fm.index + fm[0].length, closeParen).trim();
      if (isSrcIteratorExpr(iterExpr, fm.index, ctx)) {
        const scope = scopeAfterHeader(masked, closeParen + 1);
        for (const v of extractBindingNames(fm[1]!)) recordLoopVar(ctx, v, scope);
      }
    }
    const afterSize = ctx.repoRootVars.size + ctx.guiRootVars.size + ctx.srcPathVars.size + ctx.srcCollectionVars.size + ctx.srcLoopVars.size;
    if (afterSize === beforeSize) break;
  }

  // `test.each([...])("...", (file, ...) => { ... })` / `it.each(...)`
  const eachRe = /\b(?:test|it)(?:\.(?:only|skip))?\.each\s*(?:<[^>]+>)?\s*\(/g;
  let em: RegExpExecArray | null;
  while ((em = eachRe.exec(masked)) !== null) {
    const tableOpen = em.index + em[0].length - 1;
    const tableClose = closingBracket(masked, tableOpen, 40, 41, 16000);
    if (tableClose === -1) continue;
    const tableExpr = stripped.slice(tableOpen + 1, tableClose).trim();
    if (!isSrcIteratorExpr(tableExpr, em.index, ctx) && !containerHasSrcStrings(tableExpr, relFilePath)) continue;
    let j = tableClose + 1;
    while (j < masked.length && /\s/.test(masked[j]!)) j += 1;
    if (masked.charCodeAt(j) !== 40) continue;
    const invokeClose = closingBracket(masked, j, 40, 41, 20000);
    if (invokeClose === -1) continue;
    const invokeSlice = masked.slice(j + 1, invokeClose);
    const arrow = /(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/.exec(invokeSlice);
    if (arrow) {
      for (const v of extractBindingNames(arrow[1] ?? arrow[2] ?? "")) recordLoopVar(ctx, v, [j, invokeClose + 1]);
    }
  }

  // `.filter((file) => ...)` / `.map(...)` / `.forEach(...)` chained directly on a src iterator
  const chainRe = /\.(?:filter|map|forEach|flatMap)\s*\(\s*(?:async\s*)?\(?\s*([A-Za-z_$][\w$]*)\s*(?::[^)=]+)?\)?\s*=>/g;
  let chm: RegExpExecArray | null;
  while ((chm = chainRe.exec(masked)) !== null) {
    const before = stripped.slice(Math.max(0, chm.index - 220), chm.index);
    const iterCandidate = before.split(/[;=]/).at(-1)?.trim() ?? "";
    if (isSrcIteratorExpr(iterCandidate, chm.index, ctx)) {
      const openParen = masked.indexOf("(", chm.index);
      const closeParen = closingBracket(masked, openParen, 40, 41);
      if (closeParen !== -1) recordLoopVar(ctx, chm[1]!, [chm.index, closeParen + 1]);
    }
  }

  // Local read wrapper functions: single- or multi-param, expression-body or block-body arrows, and functions
  const arrowRe = /\b(export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(([^)]+)\)|([A-Za-z_$][\w$]*))\s*(?::[^={\n]+)?=>\s*/g;
  let wm: RegExpExecArray | null;
  while ((wm = arrowRe.exec(masked)) !== null) {
    const afterArrow = wm.index + wm[0].length;
    let bodyStart = afterArrow;
    let bodyEnd = -1;
    if (masked.charCodeAt(afterArrow) === 123) {
      const close = closingBracket(masked, afterArrow, 123, 125, 1600);
      if (close === -1) continue;
      bodyStart = afterArrow;
      bodyEnd = close + 1;
    } else {
      const nl = masked.indexOf("\n", afterArrow);
      const semi = masked.indexOf(";", afterArrow);
      bodyEnd = semi !== -1 && (nl === -1 || semi < nl) ? semi : nl !== -1 ? nl : masked.length;
    }
    const found = findWrapperParam(stripped.slice(bodyStart, bodyEnd), wm[3] ?? wm[4] ?? "", ctx);
    if (found) {
      ctx.wrappers.set(wm[2]!, { ...found, bodyRange: [bodyStart, bodyEnd], exported: Boolean(wm[1]) });
    }
  }

  const fnRe = /\b(export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]+)\)[^{]*\{/g;
  while ((wm = fnRe.exec(masked)) !== null) {
    const openBrace = wm.index + wm[0].length - 1;
    const closeBrace = closingBracket(masked, openBrace, 123, 125, 1600);
    if (closeBrace === -1) continue;
    const found = findWrapperParam(stripped.slice(openBrace + 1, closeBrace), wm[3]!, ctx);
    if (found) {
      ctx.wrappers.set(wm[2]!, { ...found, bodyRange: [openBrace, closeBrace + 1], exported: Boolean(wm[1]) });
    }
  }

  return ctx;
}

export function scanTestFileForSourceOracles(relFilePath: string, source: string): FileOracleScan {
  if (!QUICK_PREFILTER_RE.test(source)) return { path: relFilePath, reads: 0, hits: [] };
  if (!source.includes("src") && !source.includes("CoreModule") && !source.includes("CoreSource") && !source.includes("launcherServiceSource")) {
    return { path: relFilePath, reads: 0, hits: [] };
  }

  const scan = scanSource(source, "ts", {
    isTsx: relFilePath.endsWith(".tsx") || relFilePath.endsWith(".jsx"),
    includeMasked: true,
    includeStripped: true,
  });
  const masked = scan.masked ?? source;
  const stripped = scan.stripped ?? source;
  const ctx = collectBindings(masked, stripped, relFilePath);
  const hits: SourceOracleHit[] = [];

  const localWrapperRanges = [...ctx.wrappers.values()].filter((w) => !w.exported).map((w) => w.bodyRange);
  const insideLocalWrapper = (offset: number): boolean =>
    localWrapperRanges.some(([start, end]) => offset >= start && offset <= end);

  const readCallRe = /(?:\bBun\.file|\b(?:fs|fsPromises|promises)?\.?readFileSync|\b(?:fs|fsPromises|promises)?\.?readFile)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = readCallRe.exec(masked)) !== null) {
    if (insideLocalWrapper(match.index)) continue;
    const before = masked.slice(Math.max(0, match.index - 24), match.index);
    if (/\b(?:function|async|method|get|set)\s+$/.test(before) || /:\s*$/.test(before)) continue;
    const parsed = callArgsSlice(masked, stripped, match.index + match[0].length - 1);
    if (!parsed || parsed.args.length === 0) continue;
    if (exprResolvesToRepoSource(parsed.args[0]!, match.index, ctx)) {
      hits.push({
        line: lineAtOffset(stripped, match.index),
        snippet: stripped.slice(match.index, Math.min(parsed.closeIndex + 1, match.index + 96)).replace(/\s+/g, " "),
      });
    }
  }

  for (const [fnName, meta] of ctx.wrappers) {
    if (meta.exported) continue;
    const callRe = new RegExp(`(?<![.\\w$])${escapeRe(fnName)}\\s*\\(`, "g");
    let cm: RegExpExecArray | null;
    while ((cm = callRe.exec(masked)) !== null) {
      if (insideLocalWrapper(cm.index)) continue;
      const before = masked.slice(Math.max(0, cm.index - 24), cm.index);
      if (/\b(?:function|const|let)\s+$/.test(before)) continue;
      const parsed = callArgsSlice(masked, stripped, cm.index + cm[0].length - 1);
      if (!parsed || parsed.args.length <= meta.paramIndex) continue;
      const targetArg = parsed.args[meta.paramIndex]!;
      let matched = meta.anchor === "src";
      if (!matched) {
        if (targetArg.startsWith("`") && templateResolvesToSource(targetArg, meta.anchor, cm.index, ctx)) {
          matched = true;
        } else {
          const lit = unquoteSimple(targetArg);
          if (lit !== null) {
            const resolved = resolveAnchored(relFilePath, lit, meta.anchor);
            if (resolved && isRepoSourceNormalized(resolved)) matched = true;
          } else if (exprResolvesToRepoSource(targetArg, cm.index, ctx)) {
            matched = true;
          }
        }
      }
      if (matched) {
        hits.push({
          line: lineAtOffset(stripped, cm.index),
          snippet: stripped.slice(cm.index, Math.min(parsed.closeIndex + 1, cm.index + 96)).replace(/\s+/g, " "),
        });
      }
    }
  }

  if (!relFilePath.startsWith("tests/helpers/")) {
    for (const helper of LEGACY_ORACLE_HELPER_CALLS) {
      if (!masked.includes(helper)) continue;
      const callRe = new RegExp(`(?<![.\\w$])${escapeRe(helper)}\\s*\\(`, "g");
      let cm: RegExpExecArray | null;
      while ((cm = callRe.exec(masked)) !== null) {
        const before = masked.slice(Math.max(0, cm.index - 24), cm.index);
        if (/\b(?:function|import|export)\b/.test(before)) continue;
        hits.push({
          line: lineAtOffset(stripped, cm.index),
          snippet: stripped.slice(cm.index, Math.min(stripped.length, cm.index + 80)).replace(/\s+/g, " "),
        });
      }
    }
  }

  hits.sort((a, b) => a.line - b.line);
  return { path: relFilePath, reads: hits.length, hits };
}
