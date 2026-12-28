import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { loadTypeScript, normalizeRel, type TsNode } from "./i18n-layout";

/**
 * A catalog can spread a wrapper such as shellV2Copy. Follow only its named tables,
 * without executing helpers. The runtime catalog decides which keys exist. Keep
 * the wrapper for keys whose definitions cannot be inferred from the source.
 */
export function copySourceLookup(root: string) {
  const ts = loadTypeScript(root);
  const cache = new Map<string, Map<string, string>>();
  const base = realpathSync(join(root, "gui/src/i18n"));

  function sources(path: string, name: string): Map<string, string> {
    const id = path + "#" + name;
    const known = cache.get(id);
    if (known) return known;
    const owners = new Map<string, string>();
    cache.set(id, owners);
    const file = normalizeRel(root, path);
    const text = readFileSync(path, "utf8");
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const imports = new Map<string, { path: string; name: string }>();
    const declarations = new Map<string, TsNode>();
    ts.forEachChild(source, statement => {
      const line = text.slice(statement.getStart(), statement.end);
      const match = /^import\s*\{([^}]*)\}\s*from\s*["']((?:\.\.?\/)+[\w/-]+-copy)["']/.exec(line);
      if (match) {
        const target = join(dirname(path), match[2]! + ".ts");
        if (!existsSync(target)) return;
        const rel = relative(base, realpathSync(target));
        if (isAbsolute(rel) || rel.startsWith("..")) return;
        for (const binding of match[1]!.split(",")) {
          const [original, local = original] = binding.trim().split(/\s+as\s+/);
          if (original && local) imports.set(local, { path: target, name: original });
        }
      }
      const declared = /^(?:export\s+)?(?:const|function)\s+(\w+)/.exec(line)?.[1];
      if (declared) declarations.set(declared, statement);
    });

    // A later property overrides earlier spreads, including another spread of the same table.
    const active = new Set<string>();
    function follow(binding: string, prefix = ""): void {
      if (active.has(binding)) return;
      const target = imports.get(binding);
      if (target) {
        for (const [key, owner] of sources(target.path, target.name)) owners.set(key, owner);
        return;
      }
      const declaration = declarations.get(binding);
      if (!declaration) return;
      active.add(binding);
      const locals = new Map<string, TsNode>();
      const visit = (node: TsNode): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
          && node.name.text !== binding && node.initializer) {
          locals.set(node.name.text, node.initializer);
          return;
        }
        if (ts.isPropertyAssignment(node)) {
          if (ts.isStringLiteral(node.name) || ts.isIdentifier(node.name)) owners.set(prefix + node.name.text, file);
          return;
        }
        if (ts.isSpreadAssignment(node)) {
          const value = ts.isIdentifier(node.expression)
            ? locals.get(node.expression.text) ?? node.expression
            : node.expression;
          if (ts.isIdentifier(value)) return follow(value.text);
          if (ts.isCallExpression(value) && ts.isIdentifier(value.expression)) return follow(value.expression.text);
        }
        if (ts.isCallExpression(node)) {
          const [first, second] = node.arguments;
          if (ts.isIdentifier(node.expression) && node.expression.text === "copyTable"
            && first && ts.isStringLiteral(first) && second && ts.isIdentifier(second)) {
            return follow(second.text, first.text + ".");
          }
          if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "entries"
            && first && ts.isIdentifier(first)) follow(first.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(declaration);
      active.delete(binding);
    }
    follow(name);
    return owners;
  }
  return sources;
}
