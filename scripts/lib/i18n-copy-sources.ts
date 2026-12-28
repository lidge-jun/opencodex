import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadTypeScript, normalizeRel, type TsNode } from "./i18n-layout";

/**
 * A catalog can spread a wrapper such as shellV2Copy. Follow the named tables spread
 * by that export, without calling them again or evaluating other exports. The catalog
 * still decides which keys exist. Keep the wrapper when the source cannot be inferred.
 */
export function copySourceLookup(root: string) {
  const ts = loadTypeScript(root);
  const cache = new Map<string, Map<string, string>>();

  function sources(path: string, name: string, childTable = false): Map<string, string> {
    const id = path + "#" + name + (childTable ? ":child" : "");
    const known = cache.get(id);
    if (known) return known;
    const owners = new Map<string, string>();
    cache.set(id, owners);
    const text = readFileSync(path, "utf8");
    if (!childTable && !text.includes("...")) return owners;
    const file = normalizeRel(root, path);
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const imports = new Map<string, { path: string; name: string }>();
    const rows = new Set<string>();
    const children: string[] = [];
    let prefix = "";
    const visit = (node: TsNode): void => {
      if (ts.isPropertyAssignment(node) && (ts.isStringLiteral(node.name) || ts.isIdentifier(node.name))) {
        rows.add(node.name.text);
      }
      if (ts.isSpreadAssignment(node) && ts.isCallExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)) children.push(node.expression.expression.text);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "copyTable") {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) prefix = arg.text + ".";
      }
      ts.forEachChild(node, visit);
    };

    ts.forEachChild(source, statement => {
      const line = text.slice(statement.getStart(), statement.end);
      const match = /^import\s*\{([^}]*)\}\s*from\s*["'](\.\/[\w/-]+-copy)["']/.exec(line);
      if (match) {
        for (const binding of match[1]!.split(",")) {
          const [original, local = original] = binding.trim().split(/\s+as\s+/);
          if (original && local) imports.set(local, { path: join(dirname(path), match[2]! + ".ts"), name: original });
        }
      }
      const declared = /^(?:export\s+)?(?:const|function)\s+(\w+)/.exec(line)?.[1];
      if (declared === name || declared === "rows") visit(statement);
    });
    if (childTable) for (const key of rows) owners.set(prefix + key, file);
    for (const child of children) {
      const target = imports.get(child);
      if (!target || !existsSync(target.path)) continue;
      for (const [key, owner] of sources(target.path, target.name, true)) owners.set(key, owner);
    }
    return owners;
  }
  return sources;
}
