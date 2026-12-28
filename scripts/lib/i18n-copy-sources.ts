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
    type Scope = Map<string, TsNode>;
    const declarations: Scope = new Map();
    function declare(statement: TsNode, scope: Scope): void {
      if (statement.kind === ts.SyntaxKind.FunctionDeclaration) {
        const fn = statement as TsNode & { name?: TsNode };
        if (fn.name && ts.isIdentifier(fn.name)) scope.set(fn.name.text, fn);
      }
      if (statement.kind !== ts.SyntaxKind.VariableStatement) return;
      ts.forEachChild(statement, list => {
        if (list.kind !== ts.SyntaxKind.VariableDeclarationList) return;
        ts.forEachChild(list, decl => {
          if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer) {
            scope.set(decl.name.text, decl.initializer);
          }
        });
      });
    }
    ts.forEachChild(source, statement => {
      declare(statement, declarations);
      if (!ts.isImportDeclaration(statement)) return;
      const spec = statement as TsNode & {
        moduleSpecifier: TsNode;
        importClause?: { isTypeOnly: boolean; namedBindings?: {
          elements?: readonly { isTypeOnly: boolean; name: { text: string }; propertyName?: { text: string } }[];
        } };
      };
      if (!ts.isStringLiteral(spec.moduleSpecifier) || spec.importClause?.isTypeOnly) return;
      const module = spec.moduleSpecifier.text;
      if (!/^\.\.?\//.test(module) || !module.endsWith("-copy")) return;
      const target = join(dirname(path), module + ".ts");
      if (!existsSync(target)) return;
      const rel = relative(base, realpathSync(target));
      if (isAbsolute(rel) || rel.startsWith("..")) return;
      for (const item of spec.importClause?.namedBindings?.elements ?? []) {
        if (!item.isTypeOnly) imports.set(item.name.text, { path: target, name: item.propertyName?.text ?? item.name.text });
      }
    });

    // Evaluate only the shape of returned objects. Local declarations stay inert until
    // a return value uses them. Revisit a spread in its new position, but stop cycles.
    const active = new Set<TsNode>();
    function visit(node: TsNode | undefined, scope: Scope, prefix = ""): void {
      if (!node || active.has(node)) return;
      active.add(node);
      try {
        if (ts.isIdentifier(node)) {
          const local = scope.get(node.text);
          if (local) return visit(local, scope, prefix);
          const target = imports.get(node.text);
          if (target) for (const [key, owner] of sources(target.path, target.name)) owners.set(prefix + key, owner);
        } else if (ts.isObjectLiteralExpression(node)) {
          for (const property of node.properties) {
            if (ts.isSpreadAssignment(property)) {
              visit(property.expression, scope, prefix);
            } else if (ts.isPropertyAssignment(property)) {
              const key = property.name;
              if (key.kind === ts.SyntaxKind.ComputedPropertyName) {
                const { expression } = key as TsNode & { expression: TsNode };
                if (ts.isStringLiteralLike(expression)) owners.set(prefix + expression.text, file);
              } else if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) {
                owners.set(prefix + key.text, file);
              }
            }
          }
        } else if (node.kind === ts.SyntaxKind.FunctionDeclaration || node.kind === ts.SyntaxKind.FunctionExpression
          || node.kind === ts.SyntaxKind.ArrowFunction) {
          const { body } = node as TsNode & { body?: TsNode };
          if (!body || body.kind !== ts.SyntaxKind.Block) return visit(body, scope, prefix);
          const locals = new Map(scope);
          for (const statement of (body as TsNode & { statements: TsNode[] }).statements) {
            if (statement.kind === ts.SyntaxKind.ReturnStatement) {
              return visit((statement as TsNode & { expression?: TsNode }).expression, locals, prefix);
            }
            declare(statement, locals);
          }
        } else if (ts.isConditionalExpression(node)) {
          visit(node.whenTrue, scope, prefix);
          visit(node.whenFalse, scope, prefix);
        } else if (ts.isCallExpression(node)) {
          const fn = node.expression;
          const [first, second] = node.arguments;
          if (ts.isIdentifier(fn)) {
            if (fn.text === "copyTable" && first && ts.isStringLiteralLike(first)) {
              visit(second, scope, prefix + first.text + ".");
            } else visit(fn, scope, prefix);
          } else if (ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression)
            && fn.expression.text === "Object" && fn.name.text === "fromEntries" && first && ts.isCallExpression(first)) {
            // The original tables build a dictionary with Object.entries(rows).map(...).
            const map = first.expression;
            if (!ts.isPropertyAccessExpression(map) || map.name.text !== "map" || !ts.isCallExpression(map.expression)) return;
            const entries = map.expression.expression;
            if (ts.isPropertyAccessExpression(entries) && entries.name.text === "entries"
              && ts.isIdentifier(entries.expression) && entries.expression.text === "Object") {
              visit(map.expression.arguments[0], scope, prefix);
            }
          }
        } else if (ts.isParenthesizedExpression(node) || node.kind === ts.SyntaxKind.AsExpression
          || node.kind === ts.SyntaxKind.SatisfiesExpression || node.kind === ts.SyntaxKind.NonNullExpression) {
          visit((node as TsNode & { expression: TsNode }).expression, scope, prefix);
        }
      } finally {
        active.delete(node);
      }
    }
    visit(declarations.get(name), declarations);
    return owners;
  }
  return sources;
}
