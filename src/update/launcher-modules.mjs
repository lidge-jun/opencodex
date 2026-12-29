/**
 * The files that Node must load before the launcher can run at all, including its update recovery. A package
 * that lacks one of them cannot repair itself, so no swap may make it the live one.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// Comments, strings, templates and regular expressions, whichever starts first.
const TOKENS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|(?<=(?:^|[(,=:[!&|?{};+*%~^<>\n-]|\breturn|=>)[ \t]*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])*\/[a-z]*/g;
// Whole import and export statements, at the start of a line or after another statement on it.
const STATIC_IMPORT = /(?:^|(?<=[;}]))[ \t]*(?:(?:import|export)(?=[\s{*])[^"';]*?\bfrom\s*|import\s*)["'](\.{1,2}\/[^"'\n]+)["']/gm;
/** The code without comments, templates and regular expressions. A string keeps its text only as the name of a module. */
function bare(source) {
  let code = "", end = 0;
  for (const { 0: token, index } of source.matchAll(TOKENS)) {
    code += source.slice(end, index);
    const name = /^["']/.test(token) && /\b(?:from|import)\s*$/.test(code.slice(-1_000));
    code += name ? token : /^["']/.test(token) ? token[0] + token[0] : token.replace(/[^\n]/g, " ");
    end = index + token.length;
  }
  return code + source.slice(end);
}
const importsOf = source => [...bare(source).matchAll(STATIC_IMPORT)].map(match => match[1]);

/** Follow the relative static imports from bin/ocx.mjs. */
export function launcherModules(packageDir) {
  const files = new Set([join(packageDir, "bin", "ocx.mjs")]), missing = [];
  for (const file of files) {
    let source = "";
    try { source = readFileSync(file, "utf8"); } catch { /* reported below */ }
    if (!source.trim()) { missing.push(relative(packageDir, file)); continue; }
    if (/\.m?js$/.test(file)) for (const path of importsOf(source)) files.add(resolve(dirname(file), path));
  }
  return { files: [...files], missing };
}
