import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type * as TS from "../../gui/node_modules/typescript";
import { repoPath, repoRoot } from "./repo-root";

const ts = createRequire(repoPath("gui/package.json"))("typescript") as typeof TS;
const ROOTS = ["src", "bin", "gui/src", "desktop", "scripts"];
/** What tells PowerShell text from other text: a command, a variable, a type, an operator or the call sign. */
const LOOKS_LIKE_POWERSHELL = new RegExp(["\\$(?:env:|_\\.|[A-Za-z]\\w*\\s*=[^=>])", "\\b(?:Get|Set|New|Start|Stop|Remove|Add|Import|Invoke|Write|Test|Register|Unregister|Where|ForEach|Select|ConvertTo|ConvertFrom|Out|Join|Split|Resolve|Copy|Move|Expand|Wait|Restart|Enable|Disable|Receive|Lock|Read)-[A-Z][A-Za-z]+",
  "\\[(?:Console|Convert|Environment|IO\\.|Text\\.|System\\.|Security\\.|Runtime|Diagnostics|Management|Array|Math|int|long|string|void|ref)[^\\]\\n]*\\](?:::|\\$|\\()", "-LiteralPath\\b", "\\s-(?:eq|ne|like|match|notmatch|ieq|ceq|cne)\\s", "\\bexit \\$", "^& "].join("|"), "m");
/** The shared function, values that travel encoded, and constants of a module. */
const SAFE = /^(?:(?:quotePowerShell|psString|psLiteral|dataLine|encodedPathExpression)\(|[A-Z][A-Z0-9_]*$)/;

export interface PowerShellValue { readonly file: string; readonly line: number; readonly value: string }

/**
 * Every value that is put into a text that looks like PowerShell, other than through the shared function.
 * It reads one expression at a time: a text that grows over several statements is seen only in its parts.
 */
export function unquotedPowerShellValues(file: string, text: string): PowerShellValue[] {
  if (!LOOKS_LIKE_POWERSHELL.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /x$/.test(file) ? ts.ScriptKind.TSX : /js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const found: PowerShellValue[] = [];
  /** The array that is joined, also after filter or flat, and what stands between its items. */
  const joined = (node: TS.Node): { items: TS.ArrayLiteralExpression; between: TS.Expression | undefined } | null => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "join") return null;
    let from: TS.Expression = node.expression.expression;
    for (;;) {
      if (ts.isParenthesizedExpression(from)) from = from.expression;
      else if (ts.isCallExpression(from) && ts.isPropertyAccessExpression(from.expression) && /^(?:filter|flat)$/.test(from.expression.name.text)) from = from.expression.expression;
      else return ts.isArrayLiteralExpression(from) ? { items: from, between: node.arguments[0] } : null;
    }
  };
  const concatenated = (node: TS.Node): TS.Expression[] | null =>
    ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "concat" && isText(node.expression.expression)
      ? [node.expression.expression, ...node.arguments] : null;
  const isText = (node: TS.Node): boolean => ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)
    || (ts.isTaggedTemplateExpression(node) && node.tag.getText() === "String.raw")
    || (ts.isParenthesizedExpression(node) && isText(node.expression))
    || joined(node)?.items.elements.some(isText) === true || concatenated(node) !== null
    || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && (isText(node.left) || isText(node.right)));
  /** Splits a text into what is written and what is put in. */
  const parts = (node: TS.Node, written: string[], values: TS.Expression[]): void => {
    if (ts.isParenthesizedExpression(node)) return parts(node.expression, written, values);
    if (ts.isStringLiteralLike(node)) { written.push(node.text); return; }
    if (ts.isTaggedTemplateExpression(node) && isText(node)) return parts(node.template, written, values);
    if (ts.isTemplateExpression(node)) {
      written.push(node.head.text);
      for (const span of node.templateSpans) { parts(span.expression, written, values); written.push(span.literal.text); }
      return;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) { parts(node.left, written, values); parts(node.right, written, values); return; }
    const join = joined(node), list = join?.items ?? (ts.isArrayLiteralExpression(node) ? node : null);
    if (list) {
      list.elements.forEach((item, i) => {
        if (i > 0 && join) { if (join.between) parts(join.between, written, values); else written.push(","); }
        parts(ts.isSpreadElement(item) ? item.expression : item, written, values);
      });
      return;
    }
    const pieces = concatenated(node);
    if (pieces) { for (const piece of pieces) parts(piece, written, values); return; }
    if (ts.isConditionalExpression(node)) { parts(node.whenTrue, written, values); parts(node.whenFalse, written, values); return; }
    written.push("\u0000"); values.push(node as TS.Expression);
  };
  const visit = (node: TS.Node): void => {
    if (isText(node) && !ts.isStringLiteralLike(node)) {
      const written: string[] = [], values: TS.Expression[] = [];
      parts(node, written, values);
      if (LOOKS_LIKE_POWERSHELL.test(written.join(""))) for (const value of values) {
        const shown = value.getText().replace(/\s+/g, " ");
        if (!SAFE.test(shown) && !ts.isNumericLiteral(value)) found.push({ file, line: source.getLineAndCharacterOfPosition(value.getStart()).line + 1, value: shown });
      }
      for (const value of values) ts.forEachChild(value, visit);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

export function repoPowerShellValues(): { files: number; values: PowerShellValue[] } {
  const values: PowerShellValue[] = [];
  let files = 0;
  for (const root of ROOTS) for (const item of readdirSync(repoPath(root), { recursive: true, withFileTypes: true })) {
    const path = join(item.parentPath, item.name), name = relative(repoRoot(), path).replaceAll("\\", "/");
    if (!item.isFile() || !/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(item.name) || /(?:^|\/)(?:node_modules|dist|target)\//.test(name) || name.endsWith(".d.ts") || name.endsWith(".d.mts")) continue;
    files++;
    values.push(...unquotedPowerShellValues(name, readFileSync(path, "utf8")));
  }
  return { files, values };
}
